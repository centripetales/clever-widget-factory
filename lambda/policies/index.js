const { Pool } = require('pg');
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const { getAuthorizerContext, hasPermission } = require('/opt/nodejs/authorizerContext');
const { successResponse, errorResponse, headers: responseHeaders } = require('/opt/nodejs/response');
const { composePolicyEmbeddingSource, composeStateEmbeddingSource } = require('/opt/nodejs/embedding-composition');

const sqs = new SQSClient({ region: 'us-west-2' });
const EMBEDDINGS_QUEUE_URL = 'https://sqs.us-west-2.amazonaws.com/131745734428/cwf-embeddings-queue';

const success = (data) => successResponse(data);
const error = (message, statusCode = 500) => errorResponse(statusCode, message);

const pool = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: { rejectUnauthorized: false }
});

const STATUSES = ['active', 'deprecated'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The organization named "Public": a policy shared with it can be read by anyone
// with its link, signed in or not. (src/lib/publicPolicies.ts has the same id.)
const PUBLIC_ORG_ID = 'fbc831ea-f0cc-4289-be6b-596f3c7f237f';

// SQL for "this policy is shared with one of these organizations": a share its own
// organization made and has not ended (lambda/core/shares.js writes them).
const SHARED_WITH = (orgs) => `EXISTS (
    SELECT 1 FROM state_links pl
      JOIN states sh ON sh.id = pl.state_id AND sh.organization_id = policy.organization_id
      JOIN state_links ol ON ol.state_id = pl.state_id AND ol.entity_type = 'organization'
     WHERE pl.entity_type = 'policy' AND pl.entity_id = policy.id AND ol.entity_id IN (${orgs})
       AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = pl.state_id))`;
// What is shared with an organization reaches it and the organizations that are its members.
const REACHING = (org) => `SELECT ${org}::uuid UNION SELECT mo.organization_id FROM member_organizations mo WHERE mo.member_organization_id = ${org}::uuid`;

// With the state it applies in, and the observations and experiences it rests
// on (its sources), oldest link first
const POLICY_COLUMNS = `id, title, description_text, reasoning, status, effective_from, effective_to, created_at, updated_at,
  state_id, (SELECT ds.state_text FROM states ds WHERE ds.id = policy.state_id) AS state,
  ARRAY(SELECT ps.state_id FROM policy_sources ps WHERE ps.policy_id = policy.id AND ps.state_id IS NOT NULL ORDER BY ps.created_at, ps.id) AS observation_ids,
  ARRAY(SELECT ps.experience_id FROM policy_sources ps WHERE ps.policy_id = policy.id AND ps.experience_id IS NOT NULL ORDER BY ps.created_at, ps.id) AS experience_ids,
  (SELECT COALESCE(json_agg(json_build_object('asset_id', al.entity_id, 'type', al.entity_type, 'name', COALESCE(at.name, ap.name)) ORDER BY COALESCE(at.name, ap.name)), '[]')
     FROM state_links al
     LEFT JOIN tools at ON al.entity_type = 'tool' AND at.id = al.entity_id
     LEFT JOIN parts ap ON al.entity_type = 'part' AND ap.id = al.entity_id
     WHERE al.state_id = policy.state_id AND al.entity_type IN ('tool', 'part')) AS assets`;

// For reading policies: what each source says, who and when, and how many
// actions follow the policy. A source outside the caller's orgs (the SQL
// parameter `orgs`) is listed without its content. A policy of another
// organization than the active one (`org`) is there because it is shared with it.
const READ_COLUMNS = (orgs, org) => `${POLICY_COLUMNS},
  (SELECT o.name FROM organizations o WHERE o.id = policy.organization_id) AS organization_name,
  (policy.organization_id <> ${org}::uuid) AS is_shared_inbound,
  (SELECT COUNT(*)::int FROM action_policies ap WHERE ap.policy_id = policy.id) AS action_count,
  (SELECT COALESCE(json_agg(json_build_object(
       'type', CASE WHEN ps.state_id IS NOT NULL THEN 'observation' ELSE 'experience' END,
       'id', COALESCE(ps.state_id, ps.experience_id),
       'text', COALESCE(c.claim, LEFT(s.state_text, 200), first.label),
       'date', COALESCE(s.captured_at, e.created_at),
       'by', COALESCE(NULLIF(om.full_name, ''), writer.full_name)
     ) ORDER BY ps.created_at, ps.id), '[]')
     FROM policy_sources ps
     LEFT JOIN states s ON s.id = ps.state_id AND s.organization_id = ANY(${orgs}::uuid[])
     LEFT JOIN LATERAL (
       SELECT cp.content->>'content' AS claim FROM state_perspectives cp
       WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
     ) c ON true
     LEFT JOIN organization_members om ON om.cognito_user_id::text = s.captured_by::text AND om.organization_id = s.organization_id
     LEFT JOIN experiences e ON e.id = ps.experience_id AND e.organization_id = ANY(${orgs}::uuid[])
     LEFT JOIN organization_members writer ON writer.id = e.created_by
     LEFT JOIN LATERAL (
       SELECT COALESCE(a.title, LEFT(st.state_text, 200)) AS label
       FROM experience_components ec
       LEFT JOIN actions a ON a.id = ec.action_id
       LEFT JOIN states st ON st.id = ec.state_id
       WHERE ec.experience_id = e.id
       ORDER BY (ec.component_type = 'action') DESC, ec.created_at LIMIT 1
     ) first ON true
     WHERE ps.policy_id = policy.id) AS sources`;

// The two kinds of source: the field that lists them, the policy_sources column
// and which ids are really that kind in the caller's orgs. An observation is a
// person's, not a record the app keeps as a state.
const SOURCES = [
  {
    field: 'observation_ids', column: 'state_id', name: 'observation',
    findSql: `SELECT s.id FROM states s
      WHERE s.id = ANY($1::uuid[]) AND s.organization_id = ANY($2::uuid[])
        AND COALESCE(s.state_text, '') NOT LIKE '{"type":"positive_sum.%'
        AND COALESCE(s.state_text, '') NOT LIKE '[%'
        AND NOT EXISTS (SELECT 1 FROM state_links lo WHERE lo.state_id = s.id AND lo.entity_type = 'learning_objective')
        AND NOT EXISTS (SELECT 1 FROM policy sp WHERE sp.state_id = s.id)`,
  },
  {
    field: 'experience_ids', column: 'experience_id', name: 'experience',
    findSql: 'SELECT id FROM experiences WHERE id = ANY($1::uuid[]) AND organization_id = ANY($2::uuid[])',
  },
];

exports.handler = async (event) => {
  const { httpMethod, path, pathParameters } = event;
  if (httpMethod === 'OPTIONS') return successResponse('');

  // The only routes open to people who are not signed in
  const publicRoute = httpMethod === 'GET' && path.match(/\/public\/policies\/([^/]+)(\/text)?$/);
  if (publicRoute) return await getPublicPolicy(publicRoute[1], !!publicRoute[2]);

  let authContext;
  try {
    authContext = getAuthorizerContext(event);
  } catch (err) {
    console.error('Error getting authorizer context:', err);
  }
  const organizationId = authContext?.organization_id;
  if (!organizationId) return error('Organization ID not found', 401);
  // A policy can rest on sources from any of the caller's orgs, so these are
  // read before the X-Organization-Id header narrows them to one
  let memberOrgIds = [];
  try {
    memberOrgIds = JSON.parse(event.requestContext?.authorizer?.accessible_organization_ids || '[]');
  } catch (err) {
    console.error('Could not read the accessible organizations:', err);
  }
  const context = {
    organizationId,
    memberOrgIds: memberOrgIds.length > 0 ? memberOrgIds : [organizationId],
    cognitoUserId: authContext.cognito_user_id,
    role: authContext.user_role,
    permissions: authContext.permissions || [],
  };

  try {
    // GET/PUT /api/actions/:id/policies - the policies an action follows
    if (pathParameters?.id && path.includes('/actions/') && path.endsWith('/policies')) {
      if (httpMethod === 'GET') return await getActionPolicies(pathParameters.id, context);
      if (httpMethod === 'PUT') return await setActionPolicies(event, pathParameters.id, context);
    }
    if (path.includes('/policies')) {
      if (httpMethod === 'GET' && pathParameters?.id) return await getPolicy(pathParameters.id, context);
      if (httpMethod === 'GET') return await listPolicies(event.queryStringParameters, context);
      if (httpMethod === 'POST') return await createPolicy(event, context);
      if (httpMethod === 'PUT' && pathParameters?.id) return await updatePolicy(event, pathParameters.id, context);
    }
    return error('Not found', 404);
  } catch (err) {
    console.error('Policies lambda error:', err);
    return error(err.message || 'Internal server error', 500);
  }
};

// Leadership and admins write policies. The role is checked as well as the
// permissions: switching organization drops an admin's data:write:all.
const canWrite = ({ role, permissions }) => ['admin', 'leadership'].includes(role)
  || hasPermission({ permissions }, 'data:write:all') || hasPermission({ permissions }, 'data:write:org');

// The reasoning behind a policy is optional: text, or nothing (null or blank clears it).
const isReasoning = (value) => value === null || typeof value === 'string';

// The source lists given in a request, each without repeats; a list left out is
// not in the result. A problem is returned for anything but lists of ids.
function sourceLists(body) {
  const lists = {};
  for (const { field } of SOURCES) {
    const ids = body[field];
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && UUID.test(id))) {
      return { problem: `${field} must be a list of ids` };
    }
    lists[field] = [...new Set(ids.map((id) => id.toLowerCase()))];
  }
  return { lists };
}

// Makes each list given the policy's sources of that kind: new ones are added,
// those left out are removed and the rest are untouched. Only new ones are
// checked. Returns a problem, for the caller to undo, when one is not found.
async function saveSources(client, policyId, lists, { memberOrgIds }) {
  for (const { field, column, name, findSql } of SOURCES) {
    const wanted = lists[field];
    if (!wanted) continue;
    const current = (await client.query(
      `SELECT ${column} AS id FROM policy_sources WHERE policy_id = $1 AND ${column} IS NOT NULL`,
      [policyId]
    )).rows.map((row) => row.id);
    const added = wanted.filter((id) => !current.includes(id));
    const removed = current.filter((id) => !wanted.includes(id));
    if (added.length > 0) {
      const found = (await client.query(findSql, [added, memberOrgIds])).rows.map((row) => row.id);
      const missing = added.find((id) => !found.includes(id));
      if (missing) return `No ${name} ${missing} in your organizations`;
    }
    if (removed.length > 0) {
      await client.query(`DELETE FROM policy_sources WHERE policy_id = $1 AND ${column} = ANY($2::uuid[])`, [policyId, removed]);
    }
    if (added.length > 0) {
      await client.query(`INSERT INTO policy_sources (policy_id, ${column}) SELECT $1, UNNEST($2::uuid[])`, [policyId, added]);
    }
  }
  return null;
}

// The tools and parts a request links the policy's state to; left out when not
// given. A problem is returned for anything but a list of ids.
function assetList(body) {
  const ids = body.asset_ids;
  if (ids === undefined) return {};
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && UUID.test(id))) {
    return { problem: 'asset_ids must be a list of ids' };
  }
  return { assetIds: [...new Set(ids.map((id) => id.toLowerCase()))] };
}

// Makes the tools and parts linked to the state those given: new ones are
// added, those left out are removed and the rest are untouched. Only new ones
// are checked. Returns a problem, for the caller to undo, when one is not found.
// The links belong to the state, so policies that share it share them.
async function saveAssets(client, stateId, wanted, { memberOrgIds }) {
  if (!wanted) return null;
  const current = (await client.query(
    `SELECT entity_id::text AS id FROM state_links WHERE state_id = $1 AND entity_type IN ('tool', 'part')`,
    [stateId]
  )).rows.map((row) => row.id);
  const added = wanted.filter((id) => !current.includes(id));
  const removed = current.filter((id) => !wanted.includes(id));
  if (added.length > 0) {
    const found = (await client.query(
      `SELECT id::text AS id, 'tool' AS type FROM tools WHERE id = ANY($1::uuid[]) AND organization_id = ANY($2::uuid[])
       UNION ALL
       SELECT id::text, 'part' FROM parts WHERE id = ANY($1::uuid[]) AND organization_id = ANY($2::uuid[])`,
      [added, memberOrgIds]
    )).rows;
    const missing = added.find((id) => !found.some((row) => row.id === id));
    if (missing) return `No tool or part ${missing} in your organizations`;
    for (const { id, type } of found) {
      await client.query('INSERT INTO state_links (state_id, entity_type, entity_id) VALUES ($1, $2, $3)', [stateId, type, id]);
    }
  }
  if (removed.length > 0) {
    await client.query(
      `DELETE FROM state_links WHERE state_id = $1 AND entity_type IN ('tool', 'part') AND entity_id = ANY($2::uuid[])`,
      [stateId, removed]
    );
  }
  return null;
}

// The state a request names: new words for it, or the id of one a policy of the
// organization already has. Neither is given when it is not being changed.
function stateChoice({ state, state_id: stateId }) {
  if (state !== undefined && stateId !== undefined) return { problem: 'Give state or state_id, not both' };
  if (state !== undefined) {
    if (typeof state !== 'string' || !state.trim()) return { problem: 'state cannot be empty' };
    return { text: state.trim() };
  }
  if (stateId !== undefined) {
    if (typeof stateId !== 'string' || !UUID.test(stateId)) return { problem: 'state_id must be a state id' };
    return { stateId: stateId.toLowerCase() };
  }
  return {};
}

async function isPolicyState(client, stateId, organizationId) {
  const found = await client.query('SELECT 1 FROM policy WHERE state_id = $1 AND organization_id = $2 LIMIT 1', [stateId, organizationId]);
  return found.rows.length > 0;
}

// A policy's state is a states row of its own: it is saved here, not through the
// states service, so it gets no observation analysis.
async function insertState(client, text, { organizationId, cognitoUserId }) {
  return (await client.query(
    'INSERT INTO states (organization_id, state_text, captured_by, captured_at) VALUES ($1, $2, $3, NOW()) RETURNING id',
    [organizationId, text, cognitoUserId]
  )).rows[0].id;
}

const stateSearchData = (id, text) => ({ entity_type: 'state', entity_id: id, embedding_source: composeStateEmbeddingSource({ state_text: text }) });
const policySearchData = (policy) => ({ entity_type: 'policy', entity_id: policy.id, embedding_source: composePolicyEmbeddingSource(policy) });

// Sent once the changes are saved. A failure is logged, not returned: the
// policy is saved either way.
async function queueSearchData(items, organizationId) {
  await Promise.all(items.map(async (item) => {
    try {
      await sqs.send(new SendMessageCommand({
        QueueUrl: EMBEDDINGS_QUEUE_URL,
        MessageBody: JSON.stringify({ ...item, organization_id: organizationId }),
      }));
    } catch (err) {
      console.error(`Failed to queue search data for ${item.entity_type} ${item.entity_id}:`, err);
    }
  }));
}

// Runs the work in one transaction; a response with an error status undoes it.
async function inTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const response = await work(client);
    await client.query(response.statusCode < 300 ? 'COMMIT' : 'ROLLBACK');
    return response;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function parseBody(event) {
  try {
    return typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {});
  } catch (parseErr) {
    return null;
  }
}

// A policy shared with Public, for anyone with its link: only what is selected
// here leaves the organization. Whatever the reason there is nothing to show, the
// answer is the same. Nothing is cached, so ending the share closes it at once.
async function getPublicPolicy(id, asText) {
  const noStore = { 'Cache-Control': 'no-store' };
  const text = (statusCode, body) => ({
    statusCode,
    headers: { ...responseHeaders, ...noStore, 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
    body,
  });
  const failed = (statusCode, message) => (asText ? text(statusCode, `${message}\n`) : errorResponse(statusCode, message, noStore));
  try {
    const policy = UUID.test(id) && (await pool.query(
      `SELECT title, (SELECT ds.state_text FROM states ds WHERE ds.id = policy.state_id) AS state,
              description_text AS text, status,
              (SELECT o.name FROM organizations o WHERE o.id = policy.organization_id) AS organization, updated_at
         FROM policy WHERE id = $1 AND ${SHARED_WITH('$2::uuid')}`,
      [id, PUBLIC_ORG_ID]
    )).rows[0];
    if (!policy) return failed(404, 'Policy not found');
    const { title, state, text: policyText, status, organization, updated_at } = policy;
    if (!asText) return successResponse({ policy: { title, state, text: policyText, status, organization, updated_at } }, noStore);
    return text(200, [
      title,
      `Policy of ${organization}. Last changed ${new Date(updated_at).toISOString().slice(0, 10)}.`,
      status === 'deprecated' && 'RETIRED: this policy is no longer in use.',
      state && `State: ${state}`,
      policyText,
    ].filter(Boolean).join('\n\n') + '\n');
  } catch (err) {
    console.error('Public policy error:', err);
    return failed(500, 'Internal server error');
  }
}

// The active organization's policies and, with include_shared, those other
// organizations share with it.
async function listPolicies(query, { organizationId, memberOrgIds }) {
  const status = query?.status;
  if (status && !STATUSES.includes(status)) return error(`status must be one of ${STATUSES.join(', ')}`, 400);
  const result = await pool.query(
    `SELECT ${READ_COLUMNS('$3', '$1')} FROM policy WHERE ${query?.include_shared === 'true'
      ? `(organization_id = $1 OR ${SHARED_WITH(REACHING('$1'))})` : 'organization_id = $1'} AND ($2::text IS NULL OR status = $2) ORDER BY title`,
    [organizationId, status || null, memberOrgIds]
  );
  return success({ policies: result.rows });
}

async function getPolicy(id, { organizationId, memberOrgIds }) {
  if (!UUID.test(id)) return error('Policy not found', 404);
  const result = await pool.query(
    `SELECT ${READ_COLUMNS('$3', '$2')} FROM policy WHERE id = $1 AND (organization_id = $2 OR ${SHARED_WITH(REACHING('$2'))})`,
    [id, organizationId, memberOrgIds]
  );
  if (result.rows.length === 0) return error('Policy not found', 404);
  return success({ policy: result.rows[0] });
}

async function createPolicy(event, context) {
  if (!canWrite(context)) return error('Not authorized to create policies', 403);
  const body = parseBody(event);
  if (!body) return error('Invalid JSON in request body', 400);
  // The organization asked for (X-Organization-Id) is ignored when it is not one of
  // the caller's; without this the policy would be saved in their main one instead.
  if (body.organization_id !== undefined && body.organization_id !== context.organizationId) {
    return error('Not authorized to create policies in that organization', 403);
  }
  const { title, description_text, reasoning = null, status = 'active', effective_from = null, effective_to = null } = body;
  if (typeof title !== 'string' || !title.trim()) return error('title is required', 400);
  if (typeof description_text !== 'string' || !description_text.trim()) return error('description_text is required', 400);
  if (!isReasoning(reasoning)) return error('reasoning must be text', 400);
  if (!STATUSES.includes(status)) return error(`status must be one of ${STATUSES.join(', ')}`, 400);

  const { lists, problem } = sourceLists(body);
  if (problem) return error(problem, 400);
  const { assetIds, problem: assetProblem } = assetList(body);
  if (assetProblem) return error(assetProblem, 400);
  const chosen = stateChoice(body);
  if (chosen.problem) return error(chosen.problem, 400);
  if (!chosen.text && !chosen.stateId) return error('state or state_id is required', 400);

  const search = [];
  const response = await inTransaction(async (client) => {
    if (chosen.stateId && !(await isPolicyState(client, chosen.stateId, context.organizationId))) {
      return error(`No policy state ${chosen.stateId} in this organization`, 400);
    }
    const stateId = chosen.stateId || await insertState(client, chosen.text, context);
    const { id } = (await client.query(
      `INSERT INTO policy (organization_id, title, description_text, reasoning, status, effective_from, effective_to, created_by_user_id, state_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [context.organizationId, title.trim(), description_text.trim(), reasoning?.trim() || null, status, effective_from, effective_to,
        context.cognitoUserId, stateId]
    )).rows[0];
    const sourceProblem = await saveSources(client, id, lists, context);
    if (sourceProblem) return error(sourceProblem, 400);
    const linkProblem = await saveAssets(client, stateId, assetIds, context);
    if (linkProblem) return error(linkProblem, 400);
    // Read back after the links are saved, so the sources are in it
    const result = await client.query(`SELECT ${POLICY_COLUMNS} FROM policy WHERE id = $1`, [id]);
    if (chosen.text) search.push(stateSearchData(stateId, chosen.text));
    search.push(policySearchData({ id, title: title.trim(), description_text: description_text.trim() }));
    return success({ policy: result.rows[0] });
  });
  if (response.statusCode < 300) await queueSearchData(search, context.organizationId);
  return response;
}

// Only the fields given change. A policy is retired by setting it deprecated,
// not deleted: actions that followed it keep following it.
async function updatePolicy(event, id, context) {
  if (!canWrite(context)) return error('Not authorized to edit policies', 403);
  if (!UUID.test(id)) return error('Policy not found', 404);
  const body = parseBody(event);
  if (!body) return error('Invalid JSON in request body', 400);

  const changes = {};
  if (body.title !== undefined) {
    if (typeof body.title !== 'string' || !body.title.trim()) return error('title cannot be empty', 400);
    changes.title = body.title.trim();
  }
  if (body.description_text !== undefined) {
    if (typeof body.description_text !== 'string' || !body.description_text.trim()) return error('description_text cannot be empty', 400);
    changes.description_text = body.description_text.trim();
  }
  if (body.reasoning !== undefined) {
    if (!isReasoning(body.reasoning)) return error('reasoning must be text', 400);
    changes.reasoning = body.reasoning?.trim() || null;
  }
  if (body.status !== undefined) {
    if (!STATUSES.includes(body.status)) return error(`status must be one of ${STATUSES.join(', ')}`, 400);
    changes.status = body.status;
  }
  if (body.effective_from !== undefined) changes.effective_from = body.effective_from;
  if (body.effective_to !== undefined) changes.effective_to = body.effective_to;
  const { lists, problem } = sourceLists(body);
  if (problem) return error(problem, 400);
  const { assetIds, problem: assetProblem } = assetList(body);
  if (assetProblem) return error(assetProblem, 400);
  const chosen = stateChoice(body);
  if (chosen.problem) return error(chosen.problem, 400);
  const restated = !!(chosen.text || chosen.stateId);
  if (Object.keys(changes).length === 0 && Object.keys(lists).length === 0 && !restated && !assetIds) return error('Nothing to change', 400);

  const search = [];
  const response = await inTransaction(async (client) => {
    let previousStateId;
    if (restated) {
      const current = (await client.query(
        `SELECT p.state_id, (SELECT ds.state_text FROM states ds WHERE ds.id = p.state_id) AS state,
                EXISTS (SELECT 1 FROM policy o WHERE o.state_id = p.state_id AND o.id <> p.id) AS shared
           FROM policy p WHERE p.id = $1 AND p.organization_id = $2 FOR UPDATE OF p`,
        [id, context.organizationId]
      )).rows[0];
      if (!current) return error('Policy not found', 404);
      if (chosen.stateId && chosen.stateId !== current.state_id) {
        if (!(await isPolicyState(client, chosen.stateId, context.organizationId))) {
          return error(`No policy state ${chosen.stateId} in this organization`, 400);
        }
        changes.state_id = chosen.stateId;
      } else if (chosen.text && chosen.text !== current.state) {
        // New words for a state another policy shares make a state of this one's own
        if (!current.state_id || current.shared) {
          changes.state_id = await insertState(client, chosen.text, context);
          search.push(stateSearchData(changes.state_id, chosen.text));
        } else {
          await client.query('UPDATE states SET state_text = $2, updated_at = NOW() WHERE id = $1', [current.state_id, chosen.text]);
          search.push(stateSearchData(current.state_id, chosen.text));
        }
      }
      if (changes.state_id) previousStateId = current.state_id;
    }
    const fields = Object.keys(changes);
    const updated = await client.query(
      `UPDATE policy SET ${[...fields.map((field, i) => `${field} = $${i + 3}`), 'updated_at = NOW()'].join(', ')}
        WHERE id = $1 AND organization_id = $2 RETURNING id`,
      [id, context.organizationId, ...fields.map((field) => changes[field])]
    );
    if (updated.rows.length === 0) return error('Policy not found', 404);
    const sourceProblem = await saveSources(client, id, lists, context);
    if (sourceProblem) return error(sourceProblem, 400);
    if (assetIds) {
      const { state_id: stateId } = (await client.query('SELECT state_id FROM policy WHERE id = $1', [id])).rows[0];
      const linkProblem = await saveAssets(client, stateId, assetIds, context);
      if (linkProblem) return error(linkProblem, 400);
    }
    // A state no policy points to any more would read as an observation
    if (previousStateId) {
      await client.query(
        'DELETE FROM state_links WHERE state_id = $1 AND NOT EXISTS (SELECT 1 FROM policy WHERE state_id = $1)', [previousStateId]
      );
      await client.query('DELETE FROM states WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM policy WHERE state_id = $1)', [previousStateId]);
    }
    const result = await client.query(`SELECT ${POLICY_COLUMNS} FROM policy WHERE id = $1`, [id]);
    if (restated || changes.title !== undefined || changes.description_text !== undefined) {
      search.push(policySearchData(result.rows[0]));
    }
    return success({ policy: result.rows[0] });
  });
  if (response.statusCode < 300) await queueSearchData(search, context.organizationId);
  return response;
}

async function actionInOrg(actionId, organizationId) {
  if (!UUID.test(actionId)) return null;
  const result = await pool.query('SELECT id, created_by FROM actions WHERE id = $1 AND organization_id = $2', [actionId, organizationId]);
  return result.rows[0] || null;
}

async function getActionPolicies(actionId, { organizationId }) {
  if (!(await actionInOrg(actionId, organizationId))) return error('Action not found', 404);
  const result = await pool.query(
    `SELECT p.id, p.title, p.description_text, p.reasoning, p.status,
            p.state_id, (SELECT ds.state_text FROM states ds WHERE ds.id = p.state_id) AS state
       FROM action_policies ap JOIN policy p ON p.id = ap.policy_id
      WHERE ap.action_id = $1 ORDER BY p.title`,
    [actionId]
  );
  return success({ policies: result.rows });
}

// The policies given are the ones the action follows: those it doesn't follow
// yet are added and the rest are removed; the ones already followed are untouched.
async function setActionPolicies(event, actionId, context) {
  const body = parseBody(event);
  if (!body) return error('Invalid JSON in request body', 400);
  const policyIds = body.policy_ids;
  if (!Array.isArray(policyIds) || !policyIds.every((id) => typeof id === 'string' && UUID.test(id))) {
    return error('policy_ids must be a list of policy ids', 400);
  }

  const action = await actionInOrg(actionId, context.organizationId);
  if (!action) return error('Action not found', 404);
  const isOwner = action.created_by && action.created_by.toString() === String(context.cognitoUserId);
  if (!isOwner && !canWrite(context)) return error('Not authorized to edit this action', 403);

  const wanted = [...new Set(policyIds)];
  if (wanted.length > 0) {
    // With whether the action already follows each: a retired policy stays on
    // the actions that follow it, and is not linked to any other.
    const found = await pool.query(
      `SELECT p.id, p.status, EXISTS (SELECT 1 FROM action_policies ap WHERE ap.action_id = $3 AND ap.policy_id = p.id) AS linked
         FROM policy p WHERE p.id = ANY($1::uuid[]) AND p.organization_id = $2`,
      [wanted, context.organizationId, actionId]
    );
    const missing = wanted.find((id) => !found.rows.some((row) => row.id === id));
    if (missing) return error(`Policy ${missing} is not a policy of this organization`, 400);
    const retired = found.rows.find((row) => row.status === 'deprecated' && !row.linked);
    if (retired) return error(`Policy ${retired.id} is retired, so it cannot be newly linked`, 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM action_policies WHERE action_id = $1 AND NOT (policy_id = ANY($2::uuid[]))', [actionId, wanted]);
    await client.query(
      'INSERT INTO action_policies (action_id, policy_id) SELECT $1, UNNEST($2::uuid[]) ON CONFLICT DO NOTHING',
      [actionId, wanted]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return await getActionPolicies(actionId, context);
}
