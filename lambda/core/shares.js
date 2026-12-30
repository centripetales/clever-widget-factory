const { randomUUID } = require('crypto');

const ENTITY_TABLES = { tool: 'tools', part: 'parts', action: 'actions', state: 'states', policy: 'policy' };

// A share (or any observation that starts something) is ended by a later
// observation linked to it as 'ends'; ended ones stay as history but no
// longer count. stateRef is the SQL for the starting observation's id.
const notEndedSql = (stateRef) =>
  `NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = ${stateRef})`;

// Who shared it, for people of the organization that did (their orgs are $3).
const SHARED_BY = `,
                CASE WHEN s.organization_id::text = ANY($3::text[]) THEN (
                  SELECT om.full_name FROM organization_members om
                   WHERE om.cognito_user_id::text = s.captured_by::text AND om.organization_id = s.organization_id LIMIT 1) END as shared_by`;

// An offer (lambda/core/offers.js) is an observation with a row in `offers`; who can see it is a
// share of that observation. SQL for "a live offer of this kind whose observation is shared to one of
// these orgs (or one they are a member of, or to the org named 'Public', which reaches anyone)".
// `s` is the offer's state.
const visibleOfferSql = (kind, orgIds) => {
  const ids = `ARRAY[${orgIds.map(id => `'${String(id).replace(/'/g, "''")}'`).join(',')}]::text[]`;
  return `EXISTS (SELECT 1 FROM offers t WHERE t.state_id = s.id AND t.kind = '${kind}')
    AND ${notEndedSql('s.id')}
    AND EXISTS (
      SELECT 1 FROM state_links sh
        JOIN state_links o ON o.state_id = sh.state_id AND o.entity_type = 'organization'
       WHERE sh.entity_type = 'state' AND sh.entity_id = s.id
         AND ${notEndedSql('sh.state_id')}
         AND (o.entity_id::text IN (SELECT unnest(${ids})
                UNION SELECT mo.organization_id::text FROM member_organizations mo WHERE mo.member_organization_id::text = ANY(${ids}))
              OR EXISTS (SELECT 1 FROM organizations pub WHERE pub.id::text = o.entity_id::text AND pub.name = 'Public')))`;
};

// Shares routes. `auth` comes from the authorizer context, never the request:
// { userId, organizationId, accessibleOrgIds, readAll }.
// `queueReadings(stateIds, orgId)` queues observations for the perspectives worker.
// Returns { statusCode, data }, or null when the route is not a shares route.
async function handleShares({ httpMethod, path, body = {}, query = {}, auth, getDbClient, queueReadings }) {
  const canAccess = orgId => !!orgId && (auth.readAll || auth.accessibleOrgIds.includes(orgId));
  // A policy is shared, and a share of it ended, only by people of its own
  // organization: reading all organizations is not enough.
  const canShare = (entityType, orgId) => (entityType === 'policy' ? auth.accessibleOrgIds.includes(orgId) : canAccess(orgId));
  const error = (statusCode, message) => ({ statusCode, data: { error: message } });

  // POST /shares — create a share (state + two state_links)
  if (httpMethod === 'POST' && path === '/shares') {
    const { entity_type, entity_id, target_org_id, note, entity_name, target_org_name } = body;
    if (!entity_type || !entity_id || !target_org_id) return error(400, 'Missing required sharing parameters');
    const table = ENTITY_TABLES[entity_type];
    if (!table) return error(400, 'Unsupported entity_type');
    if (!auth.userId) return error(401, 'Authenticated user id is required');

    const stateId = randomUUID();
    const stateText = (note && note.trim())
      || `Shared ${entity_type}${entity_name ? ' "' + entity_name + '"' : ''} with ${target_org_name || 'partner organization'}`;
    const client = await getDbClient();
    try {
      const entity = await client.query(`SELECT organization_id::text FROM ${table} WHERE id::text = $1`, [entity_id]);
      if (!entity.rows.length) return error(404, 'Entity not found');
      const sourceOrgId = entity.rows[0].organization_id;
      if (!canShare(entity_type, sourceOrgId)) return error(403, 'Access denied to this entity');
      const target = await client.query('SELECT 1 FROM organizations WHERE id::text = $1', [target_org_id]);
      if (!target.rows.length) return error(400, 'Target organization not found');

      await client.query('BEGIN');
      try {
        await client.query(
          `INSERT INTO states (id, organization_id, state_text, captured_by, captured_at) VALUES ($1, $2, $3, $4, NOW())`,
          [stateId, sourceOrgId, stateText, auth.userId]
        );
        await client.query(
          `INSERT INTO state_links (id, state_id, entity_type, entity_id) VALUES (gen_random_uuid(), $1, $2, $3)`,
          [stateId, entity_type, entity_id]
        );
        await client.query(
          `INSERT INTO state_links (id, state_id, entity_type, entity_id) VALUES (gen_random_uuid(), $1, 'organization', $2)`,
          [stateId, target_org_id]
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
      // Observations already made on what was shared are read against the
      // offers there (lambda/rsp-worker/offers.js), back to when each person
      // agreed to share through Positive Sum. Ones on an action only: those
      // are the ones the reading runs for.
      if (queueReadings) {
        try {
          const { rows } = await client.query(
            `SELECT s.id::text AS id FROM states s
              WHERE s.organization_id::text = $1
                AND (($2 = 'state' AND s.id::text = $3)
                  OR EXISTS (SELECT 1 FROM state_links sl WHERE sl.state_id = s.id AND sl.entity_type = $2 AND sl.entity_id::text = $3))
                AND EXISTS (SELECT 1 FROM state_links sl WHERE sl.state_id = s.id AND sl.entity_type = 'action')
                AND NOT EXISTS (SELECT 1 FROM state_links sl WHERE sl.state_id = s.id AND sl.entity_type = 'organization')
                AND s.state_text NOT LIKE '{"type":"positive_sum.%'
                AND EXISTS (
                  SELECT 1 FROM states ag
                   WHERE ag.captured_by = s.captured_by AND ag.captured_at <= s.captured_at
                     AND ag.state_text LIKE '{"type":"positive_sum.sharing_agreement",%'
                     AND ag.organization_id IN (SELECT $4::uuid UNION
                       SELECT mo.member_organization_id FROM member_organizations mo WHERE mo.organization_id = $4::uuid))`,
            [sourceOrgId, entity_type, entity_id, target_org_id]
          );
          await queueReadings(rows.map(r => r.id), sourceOrgId);
        } catch (e) {
          console.error('Could not queue shared observations for reading:', e);
        }
      }
      return { statusCode: 200, data: { success: true, state_id: stateId } };
    } finally {
      client.release();
    }
  }

  // GET /shares/{entityType}/{entityId} — list orgs this entity is shared with.
  // Visible to the sharing org and to the orgs the share reaches.
  if (httpMethod === 'GET' && path.match(/^\/shares\/[^/]+\/[^/]+$/)) {
    const parts = path.split('/');
    const params = [parts[2], parts[3]];
    const ofPolicy = parts[2] === 'policy';
    let accessCondition = '';
    if (!auth.readAll || ofPolicy) {
      params.push(auth.accessibleOrgIds);
      accessCondition = `AND (s.organization_id::text = ANY($3::text[])
           OR sl_org.entity_id::text = ANY($3::text[])
           OR sl_org.entity_id::text IN (SELECT mo.organization_id::text FROM member_organizations mo WHERE mo.member_organization_id::text = ANY($3::text[])))`;
    }
    const client = await getDbClient();
    try {
      const { rows } = await client.query(
        `SELECT s.id as state_id, sl_org.entity_id::text as target_org_id, o.name as target_org_name,
                s.state_text as note, s.captured_at as shared_at${ofPolicy ? SHARED_BY : ''}
         FROM states s
         JOIN state_links sl_entity ON sl_entity.state_id = s.id
           AND sl_entity.entity_type = $1 AND sl_entity.entity_id = $2
         JOIN state_links sl_org ON sl_org.state_id = s.id AND sl_org.entity_type = 'organization'
         JOIN organizations o ON o.id = sl_org.entity_id::uuid
         WHERE s.organization_id::text != sl_org.entity_id::text
           AND ${notEndedSql('s.id')}
         ${accessCondition}
         ORDER BY s.captured_at DESC`,
        params
      );
      return { statusCode: 200, data: { shares: rows } };
    } finally {
      client.release();
    }
  }

  // DELETE /shares/{stateId} — unshare. Only a share state (one with an
  // 'organization' link) owned by an org the caller can access. The share is
  // kept and ended by an observation on what was shared, so its history shows
  // when sharing stopped.
  if (httpMethod === 'DELETE' && path.match(/^\/shares\/[^/]+$/)) {
    const stateId = path.split('/')[2];
    if (!auth.userId) return error(401, 'Authenticated user id is required');
    const client = await getDbClient();
    try {
      const share = await client.query(
        `SELECT s.organization_id::text, o.id::text AS target_org_id, o.name AS target_org_name,
                sl_entity.entity_type, sl_entity.entity_id::text
         FROM states s
         JOIN state_links sl_org ON sl_org.state_id = s.id AND sl_org.entity_type = 'organization'
         JOIN organizations o ON o.id = sl_org.entity_id::uuid
         LEFT JOIN state_links sl_entity ON sl_entity.state_id = s.id AND sl_entity.entity_type IN ('tool', 'part', 'action', 'state', 'policy')
         WHERE s.id::text = $1 AND ${notEndedSql('s.id')}`,
        [stateId]
      );
      if (!share.rows.length) return error(404, 'Share not found');
      const { organization_id, target_org_id, target_org_name, entity_type, entity_id } = share.rows[0];
      if (!canShare(entity_type, organization_id)) return error(403, 'Access denied to this share');
      const endId = randomUUID();
      await client.query('BEGIN');
      try {
        await client.query(
          `INSERT INTO states (id, organization_id, state_text, captured_by, captured_at) VALUES ($1, $2, $3, $4, NOW())`,
          [endId, organization_id, `Stopped sharing with ${target_org_name}`, auth.userId]
        );
        await client.query(
          `INSERT INTO state_links (id, state_id, entity_type, entity_id) VALUES (gen_random_uuid(), $1, 'ends', $2)`,
          [endId, stateId]
        );
        // Two people can share a policy with the same organization; stopping must close it
        if (entity_type === 'policy') {
          await client.query(
            `INSERT INTO state_links (id, state_id, entity_type, entity_id)
             SELECT gen_random_uuid(), $1::uuid, 'ends', s.id FROM states s
               JOIN state_links sl_policy ON sl_policy.state_id = s.id AND sl_policy.entity_type = 'policy' AND sl_policy.entity_id = $3
               JOIN state_links sl_org ON sl_org.state_id = s.id AND sl_org.entity_type = 'organization' AND sl_org.entity_id = $4
              WHERE s.id <> $2 AND ${notEndedSql('s.id')}`,
            [endId, stateId, entity_id, target_org_id]
          );
        }
        if (entity_type) {
          await client.query(
            `INSERT INTO state_links (id, state_id, entity_type, entity_id) VALUES (gen_random_uuid(), $1, $2, $3)`,
            [endId, entity_type, entity_id]
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
      return { statusCode: 200, data: { success: true, state_id: endId } };
    } finally {
      client.release();
    }
  }

  // GET /shared-with-me?org_id=... — all entities shared with an org
  if (httpMethod === 'GET' && path === '/shared-with-me') {
    const orgId = query.org_id || auth.organizationId;
    if (!orgId) return error(400, 'org_id required');
    if (!canAccess(orgId)) return error(403, 'Access denied to this organization');
    const client = await getDbClient();
    try {
      const { rows } = await client.query(
        `SELECT s.id as state_id, sl_entity.entity_type, sl_entity.entity_id::text,
                s.state_text as note, s.organization_id::text as source_org_id,
                o.name as source_org_name, s.captured_at as shared_at
         FROM states s
         JOIN state_links sl_org ON sl_org.state_id = s.id
           AND sl_org.entity_type = 'organization'
           AND sl_org.entity_id IN (SELECT $1::uuid UNION SELECT mo.organization_id FROM member_organizations mo WHERE mo.member_organization_id = $1::uuid)
         JOIN state_links sl_entity ON sl_entity.state_id = s.id AND sl_entity.entity_type != 'organization'
         JOIN organizations o ON o.id = s.organization_id
         WHERE s.organization_id <> $1::uuid
           AND ${notEndedSql('s.id')}
         ORDER BY s.captured_at DESC`,
        [orgId]
      );
      return { statusCode: 200, data: { shared: rows } };
    } finally {
      client.release();
    }
  }

  return null;
}

module.exports = { handleShares, notEndedSql, visibleOfferSql };
