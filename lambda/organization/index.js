const { Client } = require('pg');
const { getAuthorizerContext } = require('/opt/nodejs/authorizerContext');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { CognitoIdentityProviderClient, AdminCreateUserCommand, AdminSetUserPasswordCommand, AdminUpdateUserAttributesCommand, ListUsersCommand } = require('@aws-sdk/client-cognito-identity-provider');

const cognito = new CognitoIdentityProviderClient({ region: 'us-west-2' });

// Cognito user filters take a quoted string value.
const quoteFilterValue = (value) => `"${String(value).replace(/[\\"]/g, '\\$&')}"`;

// The pool user with this email or sub, found with ListUsers (the role has no AdminGetUser).
// An email can also belong to an unlinked Google user; only the native one counts.
async function findNativeUser(attribute, value) {
  const resp = await cognito.send(new ListUsersCommand({
    UserPoolId: process.env.USER_POOL_ID,
    Filter: `${attribute} = ${quoteFilterValue(value)}`,
  }));
  return resp.Users?.find((u) => u.UserStatus !== 'EXTERNAL_PROVIDER');
}

// An invite link only works while the invited account is still waiting to be activated.
async function isAwaitingActivation(email) {
  return (await findNativeUser('email', email))?.UserStatus === 'FORCE_CHANGE_PASSWORD';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function generateInviteToken(email, organizationId) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is required');
  return jwt.sign({ email, organizationId }, secret, { expiresIn: '24h' });
}

function verifyInviteToken(token) {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET environment variable is required');
  return jwt.verify(token, secret); // throws if invalid/expired
}

function generateRandomPassword() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*';
  return Array.from({ length: 24 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

// Emails an activation link. Best-effort: the link is returned too.
async function sendInvite(email, organizationId, organizationName) {
  // Generate invite token and link
  const token = generateInviteToken(email, organizationId);
  const appUrl = process.env.APP_URL || 'https://stargazer-farm.com';
  const inviteLink = `${appUrl}/accept-invite?token=${token}`;

  // Send the invite email via Resend (best-effort — the link is also returned to the admin)
  let emailSent = false;
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: `Stargazer Farm <${process.env.INVITE_FROM_EMAIL || 'noreply@stargazer-farm.com'}>`,
        to: [email],
        subject: `You've been invited to ${organizationName}`,
        html: `<div style="background:#f4f6f4;padding:24px 12px;font-family:Arial,Helvetica,sans-serif">
  <table role="presentation" align="center" width="100%" style="max-width:480px;background:#ffffff;border-radius:8px;padding:32px 24px;text-align:center">
    <tr><td><img src="${appUrl}/email-logo.png" width="240" alt="Stargazer Farms" style="display:block;margin:0 auto 20px;max-width:100%;height:auto"></td></tr>
    <tr><td style="font-size:20px;font-weight:bold;color:#1a2e1a;padding-bottom:12px">You've been invited to ${escapeHtml(organizationName)}</td></tr>
    <tr><td style="font-size:15px;color:#444444;padding-bottom:24px">Activate your account to get started.</td></tr>
    <tr><td style="padding-bottom:24px"><a href="${inviteLink}" style="background:#3aa655;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:6px;font-weight:bold;display:inline-block">Activate your account</a></td></tr>
    <tr><td style="font-size:12px;color:#888888">This link expires in 24 hours.<br>If you weren't expecting this, you can ignore this email.</td></tr>
  </table>
</div>`,
        text: `You've been invited to join ${organizationName}.\n\nActivate your account: ${inviteLink}\n\nThis link expires in 24 hours.`,
      }),
    });
    if (!resp.ok) throw new Error(`Resend ${resp.status}: ${await resp.text()}`);
    emailSent = true;
  } catch (emailErr) {
    console.warn('Failed to send invite email:', emailErr.message);
  }

  return { emailSent, inviteLink };
}

// Database configuration
// SECURITY: Password must be provided via environment variable
if (!process.env.DB_PASSWORD) {
  throw new Error('DB_PASSWORD environment variable is required');
}

const dbConfig = {
  host: process.env.DB_HOST || 'cwf-dev-postgres.ctmma86ykgeb.us-west-2.rds.amazonaws.com',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'postgres',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  ssl: {
    rejectUnauthorized: false
  }
};

// Helper to execute parameterized SQL
async function queryParams(sql, params) {
  const client = new Client(dbConfig);
  try {
    await client.connect();
    const result = await client.query(sql, params);
    return result.rows;
  } finally {
    await client.end();
  }
}

exports.handler = async (event) => {
  // Not the whole event: its body holds card secrets, activation passwords and invite tokens, and its headers hold login tokens.
  console.log('Request:', JSON.stringify({ httpMethod: event.httpMethod, path: event.path, queryStringParameters: event.queryStringParameters }));
  
  const { httpMethod, path, queryStringParameters } = event;
  const authContext = getAuthorizerContext(event);
  const accessibleOrgIds = authContext.accessible_organization_ids || [];
  
  // Unauthenticated endpoints (invite flow) — skip org access check
  const publicPaths = ['/validate-invite-token', '/activate-user-password', '/activate-user-account', '/card-login'];
  const isPublicEndpoint = publicPaths.some(p => path.endsWith(p));
  
  if (!isPublicEndpoint && accessibleOrgIds.length === 0) {
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      },
      body: JSON.stringify({ error: 'Organization access context not available' })
    };
  }
  
  try {
    // CORS headers
    const headers = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Organization-Id,X-Connection-Id',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
    };
    
    // Handle preflight requests
    if (httpMethod === 'OPTIONS') {
      return {
        statusCode: 200,
        headers,
        body: ''
      };
    }
    
    // Organization members endpoint
    if (httpMethod === 'GET' && path.endsWith('/organization_members')) {
      const filterUserId = queryStringParameters?.cognito_user_id;
      
      let sql;
      let params = [];
      if (filterUserId) {
        // Return all memberships for a specific user across ALL their orgs
        // Don't filter by accessibleOrgIds here — this is needed for org switching
        // Security: user can only query their own memberships (cognito_user_id from authorizer)
        const requestingUserId = authContext.cognito_user_id;
        const targetUserId = filterUserId === requestingUserId ? filterUserId : null;
        
        if (!targetUserId) {
          return {
            statusCode: 403,
            headers,
            body: JSON.stringify({ error: 'Can only query your own memberships' })
          };
        }
        
        sql = `SELECT json_agg(row_to_json(t)) FROM (
          SELECT user_id, cognito_user_id, organization_id, full_name, role, favorite_color, is_active, email
          FROM organization_members
          WHERE cognito_user_id = $1
            AND is_active = true
          ORDER BY created_at ASC
        ) t;`;
        params = [targetUserId];
      } else if (queryStringParameters?.organization_id) {
        // Specific org: return all members for management (includes id for delete)
        sql = `SELECT json_agg(row_to_json(t)) FROM (
          SELECT id, user_id, full_name, role, is_active, cognito_user_id, favorite_color, email, organization_id
          FROM organization_members
          WHERE organization_id = $1
          ORDER BY is_active DESC, full_name NULLS LAST
        ) t;`;
        params = [queryStringParameters.organization_id];
      } else {
        // Default: deduplicated list of all members across accessible orgs
        sql = `SELECT json_agg(row_to_json(t)) FROM (
          SELECT DISTINCT ON (cognito_user_id) cognito_user_id as user_id, full_name, role, cognito_user_id, favorite_color, is_active, email
          FROM organization_members
          WHERE full_name IS NOT NULL 
            AND trim(full_name) != ''
            AND cognito_user_id IS NOT NULL
            AND organization_id = ANY($1::uuid[])
          ORDER BY cognito_user_id, full_name
        ) t;`;
        params = [accessibleOrgIds];
      }
      
      const result = await queryParams(sql, params);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: result?.[0]?.json_agg || [] })
      };
    }
    
    // All organization members endpoint (for management)
    if (httpMethod === 'GET' && path.includes('/organization_members/all')) {
      const { organization_id = '00000000-0000-0000-0000-000000000001' } = queryStringParameters || {};
      
      const sql = `SELECT json_agg(row_to_json(t)) FROM (
        SELECT id, user_id, full_name, role, is_active, created_at, super_admin, organization_id, email, cognito_user_id, favorite_color
        FROM organization_members
        WHERE organization_id = $1
        ORDER BY is_active DESC, full_name NULLS LAST
      ) t;`;
      
      const result = await queryParams(sql, [organization_id]);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: result?.[0]?.json_agg || [] })
      };
    }
    
    // Find organization member by email
    if (httpMethod === 'GET' && path.includes('/organization_members/by-email')) {
      const { email } = queryStringParameters || {};
      if (!email) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: 'Email parameter required' })
        };
      }
      
      const sql = `SELECT json_agg(row_to_json(t)) FROM (
        SELECT user_id, full_name, role, email, cognito_user_id
        FROM organization_members
        WHERE email = $1 AND is_active = true
        LIMIT 1
      ) t;`;
      
      const result = await queryParams(sql, [email]);
      const member = result?.[0]?.json_agg?.[0] || null;
      
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: member })
      };
    }
    
    // Impact preview endpoint
    if (httpMethod === 'GET' && path.match(/^\/organizations\/([^/]+)\/impact$/)) {
      const orgId = path.split('/')[2];
      const impact = {};
      // Active members (organization_members has is_active)
      const memberRows = await queryParams('SELECT COUNT(*) FROM organization_members WHERE organization_id = $1 AND is_active = true', [orgId]);
      impact.members = parseInt(memberRows[0].count, 10);
      // Actions (no is_active column — count all)
      const actionRows = await queryParams('SELECT COUNT(*) FROM actions a WHERE a.organization_id = $1 AND NOT EXISTS (SELECT 1 FROM financial_records fr WHERE fr.action_id = a.id)', [orgId]);
      impact.actions = parseInt(actionRows[0].count, 10);
      // Missions (no is_active column — count all)
      const missionRows = await queryParams('SELECT COUNT(*) FROM missions WHERE organization_id = $1', [orgId]);
      impact.missions = parseInt(missionRows[0].count, 10);
      // Tools (no is_active column — count all)
      const toolRows = await queryParams('SELECT COUNT(*) FROM tools WHERE organization_id = $1', [orgId]);
      impact.tools = parseInt(toolRows[0].count, 10);
      // Issues (no is_active column — count all)
      const issueRows = await queryParams('SELECT COUNT(*) FROM issues WHERE organization_id = $1', [orgId]);
      impact.issues = parseInt(issueRows[0].count, 10);
      
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: impact })
      };
    }
    
    // Soft‑delete endpoint (manual backup expected before calling this)
    if (httpMethod === 'DELETE' && path.match(/^\/organizations\/([^/]+)$/)) {
      const orgId = path.split('/')[2];
      const backupFlag = queryStringParameters?.backup === 'done';
      if (!backupFlag) {
        console.warn('Soft‑delete invoked without backup flag. Ensure a manual RDS snapshot was taken.');
      }
      const client = new Client(dbConfig);
      try {
        await client.connect();
        await client.query('BEGIN');
        // Deactivate the organization row
        await client.query('UPDATE organizations SET is_active = false, updated_at = NOW() WHERE id = $1', [orgId]);
        // Deactivate related rows — only tables that have BOTH organization_id AND is_active
        const deactivatableTables = ['organization_members', 'storage_vicinities', 'suppliers'];
        for (const tbl of deactivatableTables) {
          await client.query(`UPDATE ${tbl} SET is_active = false WHERE organization_id = $1`, [orgId]);
        }
        await client.query('COMMIT');
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ success: true })
        };
      } catch (err) {
        await client.query('ROLLBACK');
        console.error('Soft‑delete error:', err);
        return {
          statusCode: 500,
          headers,
          body: JSON.stringify({ error: err.message })
        };
      } finally {
        await client.end();
      }
    }
    
    // POST /api/invite-user — admin invites a user by email
    if (httpMethod === 'POST' && path.endsWith('/invite-user')) {
      const { email, organizationId, organizationName, role = 'user' } = JSON.parse(event.body || '{}');

      if (!email || !organizationId || !organizationName) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'email, organizationId, and organizationName are required' }) };
      }
      if (!authContext.permissions?.includes('data:write:all') && authContext.user_role !== 'admin') {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'Admin permission required' }) };
      }

      // Create Cognito user (suppress default welcome email — we send our own)
      let cognitoUserId;
      let isExistingUser = false;
      try {
        const createResp = await cognito.send(new AdminCreateUserCommand({
          UserPoolId: process.env.USER_POOL_ID,
          Username: email,
          UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'email_verified', Value: 'true' },
          ],
          DesiredDeliveryMediums: [],
          MessageAction: 'SUPPRESS',
        }));
        cognitoUserId = createResp.User.Username;
      } catch (err) {
        if (err.name === 'UsernameExistsException') {
          // User exists in Cognito — look up their ID and proceed to add membership
          isExistingUser = true;
          const listResp = await cognito.send(new ListUsersCommand({
            UserPoolId: process.env.USER_POOL_ID,
            Filter: `email = "${email}"`,
            Limit: 1,
          }));
          cognitoUserId = listResp.Users?.[0]?.Username;
          if (!cognitoUserId) {
            return { statusCode: 404, headers, body: JSON.stringify({ error: 'Could not find existing user' }) };
          }
        } else {
          throw err;
        }
      }

      // Create organization membership
      await queryParams(
        `INSERT INTO organization_members (user_id, cognito_user_id, email, organization_id, role, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, '', true)
         ON CONFLICT (cognito_user_id, organization_id) DO NOTHING`,
        [cognitoUserId, cognitoUserId, email, organizationId, role]
      );

      const { emailSent, inviteLink } = await sendInvite(email, organizationId, organizationName);

      return { statusCode: 200, headers, body: JSON.stringify({ success: true, cognitoUserId, emailSent, inviteLink }) };
    }

    // POST /api/change-member-email — moves a person's sign-in and every membership to a new
    // email. Their account id stays, so their history stays with them. It hands the account to
    // whoever holds the new inbox, so only a superadmin (admin of more than one org) may.
    if (httpMethod === 'POST' && path.endsWith('/change-member-email')) {
      const body = JSON.parse(event.body || '{}');
      const email = String(body.email || '').trim().toLowerCase();
      const newEmail = String(body.newEmail || '').trim().toLowerCase();
      const reply = (statusCode, data) => ({ statusCode, headers, body: JSON.stringify(data) });

      if (!email || !newEmail) return reply(400, { error: 'email and newEmail are required' });
      if (email === newEmail) return reply(400, { error: 'The new email is the same as the current one' });

      const [admin] = await queryParams(
        `SELECT COUNT(*) AS n FROM organization_members WHERE cognito_user_id::text = $1 AND role = 'admin' AND is_active = true`,
        [authContext.cognito_user_id]
      );
      if (!(Number(admin?.n) > 1)) return reply(403, { error: 'Superadmin permission required' });

      const user = await findNativeUser('email', email);
      if (!user) return reply(404, { error: 'No account signs in with that email' });
      const sub = user.Attributes?.find((a) => a.Name === 'sub')?.Value;

      // Includes unlinked Google users: any account on the new email blocks the change.
      const taken = await cognito.send(new ListUsersCommand({
        UserPoolId: process.env.USER_POOL_ID,
        Filter: `email = ${quoteFilterValue(newEmail)}`,
      }));
      const others = await queryParams(
        'SELECT 1 FROM organization_members WHERE lower(email) = $1 AND cognito_user_id::text <> $2 LIMIT 1',
        [newEmail, sub]
      );
      if (taken.Users?.length || others.length) return reply(409, { error: 'Another account already uses the new email' });

      const setSignInEmail = (value) => cognito.send(new AdminUpdateUserAttributesCommand({
        UserPoolId: process.env.USER_POOL_ID,
        Username: user.Username,
        UserAttributes: [
          { Name: 'email', Value: value },
          { Name: 'email_verified', Value: 'true' },
        ],
      }));
      await setSignInEmail(newEmail);
      let memberships;
      try {
        memberships = await queryParams(
          'UPDATE organization_members SET email = $1 WHERE cognito_user_id::text = $2 RETURNING organization_id, is_active',
          [newEmail, sub]
        );
      } catch (err) {
        await setSignInEmail(email); // sign-in and memberships must not disagree
        throw err;
      }

      // Someone who never activated has no password, and their old link no longer works.
      const awaitingActivation = user.UserStatus === 'FORCE_CHANGE_PASSWORD';
      let activationEmailSent = false;
      const membership = memberships.find((m) => m.is_active);
      if (awaitingActivation && membership) {
        const [org] = await queryParams('SELECT name FROM organizations WHERE id = $1', [membership.organization_id]);
        activationEmailSent = (await sendInvite(newEmail, membership.organization_id, org?.name || 'Stargazer Farm')).emailSent;
      }

      return reply(200, {
        success: true,
        membershipsUpdated: memberships.length,
        awaitingActivation,
        activationEmailSent,
        googleStillLinked: Boolean(user.Attributes?.find((a) => a.Name === 'identities')?.Value?.includes('Google')),
      });
    }

    // Admin card management: assign a card to a member, list cards, revoke. Only a hash of the
    // card's secret is stored. Admins only, and only for organizations the caller can access.
    const isCardAdmin = authContext.permissions?.includes('data:write:all') || authContext.user_role === 'admin';

    // GET /api/member-cards?organization_id=… — cards of the members of an organization
    if (httpMethod === 'GET' && path.endsWith('/member-cards')) {
      const organizationId = queryStringParameters?.organization_id;
      if (!isCardAdmin) return { statusCode: 403, headers, body: JSON.stringify({ error: 'Admin permission required' }) };
      if (!organizationId || !accessibleOrgIds.includes(organizationId)) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'No access to that organization' }) };
      }
      const rows = await queryParams(
        `SELECT c.id, c.cognito_user_id, c.created_at, c.revoked_at, m.full_name, m.email
           FROM member_cards c
           JOIN organization_members m ON m.cognito_user_id = c.cognito_user_id AND m.organization_id = $1
          ORDER BY c.created_at DESC`,
        [organizationId]
      );
      return { statusCode: 200, headers, body: JSON.stringify({ data: rows }) };
    }

    // POST /api/member-cards — assign a card (its secret) to an active member of an organization
    if (httpMethod === 'POST' && path.endsWith('/member-cards')) {
      const { organization_id: organizationId, cognito_user_id: cognitoUserId, secret } = JSON.parse(event.body || '{}');
      if (!isCardAdmin) return { statusCode: 403, headers, body: JSON.stringify({ error: 'Admin permission required' }) };
      if (!organizationId || !accessibleOrgIds.includes(organizationId)) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'No access to that organization' }) };
      }
      if (!cognitoUserId || typeof secret !== 'string' || secret.length < 20 || secret.length > 200) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'cognito_user_id and a card secret (20-200 characters) are required' }) };
      }
      const member = await queryParams(
        'SELECT 1 FROM organization_members WHERE cognito_user_id = $1 AND organization_id = $2 AND is_active = true',
        [cognitoUserId, organizationId]
      );
      if (!member[0]) return { statusCode: 404, headers, body: JSON.stringify({ error: 'Active member not found' }) };

      const secretHash = crypto.createHash('sha256').update(secret).digest('hex');
      try {
        const rows = await queryParams(
          'INSERT INTO member_cards (cognito_user_id, secret_hash) VALUES ($1, $2) RETURNING id',
          [cognitoUserId, secretHash]
        );
        return { statusCode: 200, headers, body: JSON.stringify({ success: true, id: rows[0].id }) };
      } catch (err) {
        if (err.code === '23505') return { statusCode: 409, headers, body: JSON.stringify({ error: 'This card is already assigned.' }) };
        throw err;
      }
    }

    // POST /api/member-cards/revoke — stop a card working
    if (httpMethod === 'POST' && path.endsWith('/member-cards/revoke')) {
      const { id } = JSON.parse(event.body || '{}');
      if (!isCardAdmin) return { statusCode: 403, headers, body: JSON.stringify({ error: 'Admin permission required' }) };
      if (!id) return { statusCode: 400, headers, body: JSON.stringify({ error: 'id is required' }) };
      const rows = await queryParams(
        `UPDATE member_cards SET revoked_at = now()
          WHERE id = $1 AND revoked_at IS NULL
            AND cognito_user_id IN (SELECT cognito_user_id FROM organization_members WHERE organization_id = ANY($2::uuid[]))
        RETURNING id`,
        [id, accessibleOrgIds]
      );
      if (!rows[0]) return { statusCode: 404, headers, body: JSON.stringify({ error: 'Card not found' }) };
      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    // POST /api/card-login — swaps an NFC card's secret for the holder's sign-in name and a
    // short-lived proof that the card-auth-challenge Lambda checks. Only a hash of the secret is stored.
    if (httpMethod === 'POST' && path.endsWith('/card-login')) {
      const { secret } = JSON.parse(event.body || '{}');
      const invalid = { statusCode: 401, headers, body: JSON.stringify({ error: 'This card is not valid.' }) };
      if (typeof secret !== 'string' || secret.length < 20 || secret.length > 200) return invalid;

      const secretHash = crypto.createHash('sha256').update(secret).digest('hex');
      const rows = await queryParams(
        `SELECT c.cognito_user_id FROM member_cards c
          WHERE c.secret_hash = $1 AND c.revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM organization_members m WHERE m.cognito_user_id = c.cognito_user_id AND m.is_active = true)`,
        [secretHash]
      );
      if (!rows[0]) return invalid;

      const user = await findNativeUser('sub', rows[0].cognito_user_id);
      const email = user?.Attributes?.find((a) => a.Name === 'email')?.Value;
      if (!email) return invalid;

      const proof = jwt.sign({ sub: rows[0].cognito_user_id }, process.env.JWT_SECRET, { audience: 'card-login', expiresIn: '60s' });
      return { statusCode: 200, headers, body: JSON.stringify({ email, proof }) };
    }

    // POST /api/validate-invite-token — validates a JWT invite token
    if (httpMethod === 'POST' && path.endsWith('/validate-invite-token')) {
      const { token } = JSON.parse(event.body || '{}');
      if (!token) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'token is required' }) };
      }

      try {
        const decoded = verifyInviteToken(token);
        // Fetch org name for display
        const orgRows = await queryParams('SELECT name FROM organizations WHERE id = $1', [decoded.organizationId]);
        const organizationName = orgRows[0]?.name || '';
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ valid: true, email: decoded.email, organizationId: decoded.organizationId, organizationName })
        };
      } catch (err) {
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ valid: false, error: 'This invitation link is invalid or has expired.' })
        };
      }
    }

    // POST /api/activate-user-account — clears FORCE_CHANGE_PASSWORD after Google sign-in
    if (httpMethod === 'POST' && path.endsWith('/activate-user-account')) {
      const { email, token } = JSON.parse(event.body || '{}');
      if (!email || !token) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'email and token are required' }) };
      }

      let decoded;
      try {
        decoded = verifyInviteToken(token);
      } catch (err) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid or expired invitation token' }) };
      }
      if (decoded.email !== email) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'Email does not match invitation' }) };
      }

      // Already active: nothing to do, and never reset an active account's password.
      if (!(await isAwaitingActivation(email))) {
        return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
      }

      await cognito.send(new AdminSetUserPasswordCommand({
        UserPoolId: process.env.USER_POOL_ID,
        Username: email,
        Password: generateRandomPassword(),
        Permanent: true,
      }));

      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    // POST /api/activate-user-password — sets user password from invite flow
    if (httpMethod === 'POST' && path.endsWith('/activate-user-password')) {
      const { email, password, token } = JSON.parse(event.body || '{}');
      if (!email || !password || !token) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'email, password, and token are required' }) };
      }

      let decoded;
      try {
        decoded = verifyInviteToken(token);
      } catch (err) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid or expired invitation token' }) };
      }

      if (decoded.email !== email) {
        return { statusCode: 403, headers, body: JSON.stringify({ error: 'Email does not match invitation' }) };
      }

      if (!(await isAwaitingActivation(email))) {
        return { statusCode: 409, headers, body: JSON.stringify({ error: 'This account is already active. Please sign in instead.' }) };
      }

      await cognito.send(new AdminSetUserPasswordCommand({
        UserPoolId: process.env.USER_POOL_ID,
        Username: email,
        Password: password,
        Permanent: true,
      }));

      return { statusCode: 200, headers, body: JSON.stringify({ success: true }) };
    }

    // Default 404
    return {
      statusCode: 404,
      headers,
      body: JSON.stringify({ error: 'Not found' })
    };
    
  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      },
      body: JSON.stringify({ error: error.message })
    };
  }
};