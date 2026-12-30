const { test, describe, beforeEach, mock } = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');
const path = require('node:path');

// The shared layer sits at /opt/nodejs in Lambda; here it is read from the repo.
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  const local = request.replace(/^\/opt\/nodejs\//, `${path.join(__dirname, '../layers/cwf-common-nodejs/nodejs')}/`);
  return resolve.call(this, local, ...rest);
};

const pg = require('pg');
const { SQSClient } = require('@aws-sdk/client-sqs');

const ORG = '00000000-0000-0000-0000-000000000001';
const OTHER_ORG = '00000000-0000-0000-0000-000000000002';
const POLICY = '11111111-1111-1111-1111-111111111111';
const OBS_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const OBS_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const EXP = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const STATE = '55555555-5555-5555-5555-555555555555';
const OTHER_STATE = '66666666-6666-6666-6666-666666666666';
const TOOL = '77777777-7777-7777-7777-777777777777';
const PART = '88888888-8888-8888-8888-888888888888';

// Capture every SQL call instead of hitting a database.
let queries;
let rows;
const query = async (sql, params) => {
  queries.push({ sql, params });
  return { rows: rows(sql) };
};
mock.method(pg.Pool.prototype, 'query', query);
mock.method(pg.Pool.prototype, 'connect', async () => ({ query, release() {} }));
// Capture the search data queued instead of sending it.
let queued;
mock.method(SQSClient.prototype, 'send', async (command) => { queued.push(JSON.parse(command.input.MessageBody)); });

const { handler } = require('./index');

const call = async (httpMethod, body, id) => {
  const response = await handler({
    httpMethod,
    path: id ? `/api/policies/${id}` : '/api/policies',
    pathParameters: id ? { id } : undefined,
    body: JSON.stringify(body),
    requestContext: { authorizer: {
      organization_id: ORG, cognito_user_id: 'cognito-1', permissions: '["data:write:all"]',
      accessible_organization_ids: JSON.stringify([ORG, OTHER_ORG]),
    } },
  });
  return { status: response.statusCode, body: JSON.parse(response.body) };
};

const ran = (pattern) => queries.filter((q) => pattern.test(q.sql));
const saved = {
  id: POLICY, title: 'Grease bearings', description_text: 'Grease them monthly.', status: 'active', state_id: STATE,
  state: 'A bearing is dry', observation_ids: [OBS_A], experience_ids: [EXP],
};

// What the database holds: the sources linked now, and the ids that exist
const database = ({ linked = { state_id: [], experience_id: [] }, existing = [OBS_A, OBS_B, EXP], assets = [], found = [TOOL, PART] } = {}) => (sql) => {
  const current = sql.match(/^SELECT (state_id|experience_id) AS id FROM policy_sources/);
  if (current) return linked[current[1]].map((id) => ({ id }));
  if (/^SELECT entity_id::text AS id FROM state_links/.test(sql)) return assets.map((id) => ({ id }));
  if (/FROM tools WHERE id = ANY/.test(sql)) return found.map((id) => ({ id, type: id === PART ? 'part' : 'tool' }));
  if (/FROM states s\s+WHERE|FROM experiences WHERE/.test(sql)) return existing.map((id) => ({ id }));
  if (/^INSERT INTO states/.test(sql)) return [{ id: STATE }];
  if (/^\s*(INSERT INTO policy \(|UPDATE policy)/.test(sql)) return [{ id: POLICY }];
  if (/FROM policy WHERE id = \$1$/.test(sql)) return [saved];
  return [];
};

beforeEach(() => {
  queries = [];
  queued = [];
  rows = database();
});

describe('creating a policy', () => {
  test('is active unless said otherwise, and links its sources in one transaction', async () => {
    const { status, body } = await call('POST', {
      title: 'Grease bearings', description_text: 'Grease them monthly.', state: 'A bearing is dry',
      observation_ids: [OBS_A, OBS_A], experience_ids: [EXP],
    });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(body.policy, saved);
    assert.strictEqual(ran(/INSERT INTO policy \(/)[0].params[4], 'active');
    assert.deepStrictEqual(ran(/INSERT INTO policy_sources \(policy_id, state_id\)/)[0].params, [POLICY, [OBS_A]]);
    assert.deepStrictEqual(ran(/INSERT INTO policy_sources \(policy_id, experience_id\)/)[0].params, [POLICY, [EXP]]);
    assert.deepStrictEqual(queries[0].sql, 'BEGIN');
    assert.deepStrictEqual(queries.at(-1).sql, 'COMMIT');
  });

  test('needs no sources', async () => {
    const { status } = await call('POST', { title: 'Grease bearings', description_text: 'Grease them monthly.', state: 'A bearing is dry' });
    assert.strictEqual(status, 200);
    assert.strictEqual(ran(/policy_sources \(policy_id/).length, 0);
  });

  test('keeps its reasoning apart from its text, and may have none', async () => {
    await call('POST', { title: 't', description_text: 'd', state: 's', reasoning: '  Our water is not clean.  ' });
    await call('POST', { title: 't', description_text: 'd', state: 's', reasoning: '   ' });
    await call('POST', { title: 't', description_text: 'd', state: 's' });
    const inserts = ran(/INSERT INTO policy \(/);
    assert.deepStrictEqual(inserts.map((q) => q.params[3]), ['Our water is not clean.', null, null]);
    assert.deepStrictEqual(inserts.map((q) => q.params[2]), ['d', 'd', 'd']);
    assert.strictEqual((await call('POST', { title: 't', description_text: 'd', state: 's', reasoning: 5 })).status, 400);
  });

  test('looks for sources in all the caller orgs', async () => {
    await call('POST', { title: 't', description_text: 'd', state: 's', observation_ids: [OBS_A] });
    assert.deepStrictEqual(ran(/FROM states s\s+WHERE/)[0].params, [[OBS_A], [ORG, OTHER_ORG]]);
  });

  test('is undone when a source is not an observation of theirs', async () => {
    rows = database({ existing: [] });
    const { status, body } = await call('POST', { title: 't', description_text: 'd', state: 's', observation_ids: [OBS_A] });
    assert.strictEqual(status, 400);
    assert.match(body.error, /No observation aaaaaaaa/);
    assert.deepStrictEqual(queries.at(-1).sql, 'ROLLBACK');
    assert.strictEqual(ran(/INSERT INTO policy_sources/).length, 0);
  });

  test('refuses a draft and anything but lists of ids', async () => {
    assert.strictEqual((await call('POST', { title: 't', description_text: 'd', state: 's', status: 'draft' })).status, 400);
    assert.strictEqual((await call('POST', { title: 't', description_text: 'd', state: 's', experience_ids: ['nope'] })).status, 400);
    assert.strictEqual(queries.length, 0);
  });
});

describe('changing a policy', () => {
  test('adds and removes only the sources that changed, leaving the other kind alone', async () => {
    rows = database({ linked: { state_id: [OBS_A], experience_id: [EXP] } });
    const { status } = await call('PUT', { observation_ids: [OBS_B] }, POLICY);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(ran(/DELETE FROM policy_sources/).map((q) => q.params), [[POLICY, [OBS_A]]]);
    assert.deepStrictEqual(ran(/INSERT INTO policy_sources/).map((q) => q.params), [[POLICY, [OBS_B]]]);
    assert.strictEqual(ran(/experience_id AS id FROM policy_sources/).length, 0);
  });

  test('touches no source already linked, even one that can no longer be read', async () => {
    rows = database({ linked: { state_id: [OBS_A], experience_id: [] }, existing: [] });
    const { status } = await call('PUT', { observation_ids: [OBS_A] }, POLICY);
    assert.strictEqual(status, 200);
    assert.strictEqual(ran(/DELETE FROM policy_sources|INSERT INTO policy_sources/).length, 0);
  });

  test('changes only the fields given', async () => {
    await call('PUT', { status: 'deprecated' }, POLICY);
    const [update] = ran(/UPDATE policy SET/);
    assert.match(update.sql, /UPDATE policy SET status = \$3, updated_at = NOW\(\)/);
    assert.deepStrictEqual(update.params, [POLICY, ORG, 'deprecated']);
    assert.strictEqual(ran(/policy_sources WHERE policy_id = \$1 AND/).length, 0);
  });

  test('changes or clears the reasoning on its own', async () => {
    await call('PUT', { reasoning: 'Large farms do this.' }, POLICY);
    await call('PUT', { reasoning: null }, POLICY);
    const updates = ran(/UPDATE policy SET/);
    assert.match(updates[0].sql, /UPDATE policy SET reasoning = \$3, updated_at = NOW\(\)/);
    assert.deepStrictEqual(updates.map((q) => q.params[2]), ['Large farms do this.', null]);
  });

  test('links nothing to a policy of another organization', async () => {
    rows = () => [];
    const { status } = await call('PUT', { observation_ids: [OBS_A] }, POLICY);
    assert.strictEqual(status, 404);
    assert.strictEqual(ran(/policy_sources \(policy_id/).length, 0);
    assert.deepStrictEqual(queries.at(-1).sql, 'ROLLBACK');
  });
});

describe('the state a policy applies in', () => {
  const create = (state) => call('POST', { title: 't', description_text: 'd', ...state });
  // The policy's state now, and whether a state asked for is one of the organization's
  const holding = ({ state_id = STATE, state = 'A bearing is dry', shared = false, known = true } = {}) => {
    const base = database();
    return (sql) => /AS shared/.test(sql) ? [{ state_id, state, shared }]
      : /^SELECT 1 FROM policy WHERE state_id/.test(sql) ? (known ? [{}] : []) : base(sql);
  };

  test('is required, as words or as the state of another policy', async () => {
    assert.strictEqual((await create({})).status, 400);
    assert.strictEqual((await create({ state: '  ' })).status, 400);
    assert.strictEqual((await create({ state: 's', state_id: STATE })).status, 400);
    assert.strictEqual(queries.length, 0);
  });

  test('is saved as a state of its own, with search data for it and the policy', async () => {
    await create({ state: '  Berries are sorted  ' });
    assert.deepStrictEqual(ran(/^INSERT INTO states/)[0].params, [ORG, 'Berries are sorted', 'cognito-1']);
    assert.strictEqual(ran(/INSERT INTO policy \(/)[0].params[8], STATE);
    assert.deepStrictEqual(queued, [
      { entity_type: 'state', entity_id: STATE, embedding_source: 'Berries are sorted', organization_id: ORG },
      { entity_type: 'policy', entity_id: POLICY, embedding_source: 't. d', organization_id: ORG },
    ]);
  });

  test('can be shared, only with a policy of the same organization', async () => {
    rows = holding();
    await create({ state_id: STATE });
    assert.strictEqual(ran(/^INSERT INTO states/).length, 0);
    assert.deepStrictEqual(queued.map((q) => q.entity_type), ['policy']);
    rows = holding({ known: false });
    queued = [];
    assert.strictEqual((await create({ state_id: OTHER_STATE })).status, 400);
    assert.deepStrictEqual(queued, []);
  });

  test('is reworded in place when no other policy shares it', async () => {
    rows = holding();
    await call('PUT', { state: 'A bearing squeaks' }, POLICY);
    assert.deepStrictEqual(ran(/^UPDATE states/)[0].params, [STATE, 'A bearing squeaks']);
    assert.strictEqual(ran(/^INSERT INTO states|^DELETE FROM states/).length, 0);
    assert.deepStrictEqual(queued.map((q) => q.entity_type), ['state', 'policy']);
  });

  test('becomes a new state when another policy shares it', async () => {
    rows = holding({ state_id: OTHER_STATE, shared: true });
    await call('PUT', { state: 'A bearing squeaks' }, POLICY);
    assert.strictEqual(ran(/^UPDATE states/).length, 0);
    assert.deepStrictEqual(ran(/UPDATE policy SET/)[0].params, [POLICY, ORG, STATE]);
    assert.deepStrictEqual(ran(/^DELETE FROM states/)[0].params, [OTHER_STATE]);
  });

  test('is left alone when the words are the same', async () => {
    rows = holding();
    await call('PUT', { state: 'A bearing is dry', title: 'Grease' }, POLICY);
    assert.strictEqual(ran(/^(INSERT INTO|UPDATE|DELETE FROM) states/).length, 0);
    assert.match(ran(/UPDATE policy SET/)[0].sql, /SET title = \$3, updated_at/);
  });

  test('is not an observation a policy can rest on', async () => {
    await create({ state: 's', observation_ids: [OBS_A] });
    assert.match(ran(/FROM states s\s+WHERE/)[0].sql, /NOT EXISTS \(SELECT 1 FROM policy sp WHERE sp\.state_id = s\.id\)/);
  });
});

describe('the tools and parts a policy\'s state is linked to', () => {
  test('are linked to the state when the policy is created', async () => {
    const { status } = await call('POST', { title: 'Jackhammer', description_text: 'Check the gear oil.', state: 'Someone borrows the jackhammer', asset_ids: [TOOL, PART] });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(ran(/^INSERT INTO state_links/).map((q) => q.params), [[STATE, 'tool', TOOL], [STATE, 'part', PART]]);
  });

  test('add and remove only what changed, on the policy\'s state', async () => {
    rows = database({ assets: [TOOL], found: [PART] });
    const { status } = await call('PUT', { asset_ids: [PART] }, POLICY);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(ran(/^INSERT INTO state_links/).map((q) => q.params), [[STATE, 'part', PART]]);
    assert.deepStrictEqual(ran(/^DELETE FROM state_links WHERE state_id = \$1 AND entity_type/).map((q) => q.params), [[STATE, [TOOL]]]);
  });

  test('touch no link already there', async () => {
    rows = database({ assets: [TOOL] });
    await call('PUT', { asset_ids: [TOOL] }, POLICY);
    assert.strictEqual(ran(/INSERT INTO state_links|DELETE FROM state_links/).length, 0);
  });

  test('are undone when one is not a tool or part of theirs', async () => {
    rows = database({ found: [] });
    const { status } = await call('PUT', { asset_ids: [TOOL] }, POLICY);
    assert.strictEqual(status, 400);
    assert.strictEqual(queries.at(-1).sql, 'ROLLBACK');
  });

  test('must be a list of ids', async () => {
    assert.strictEqual((await call('PUT', { asset_ids: ['nope'] }, POLICY)).status, 400);
  });

  test('are read back with the policy', async () => {
    await call('GET');
    assert.match(queries[0].sql, /'asset_id', al\.entity_id/);
  });
});

describe('the policies an action follows', () => {
  const ACTION = '22222222-2222-2222-2222-222222222222';
  const KEPT = '33333333-3333-3333-3333-333333333333';
  const link = async (found) => {
    rows = (sql) => /FROM actions WHERE id/.test(sql) ? [{ id: ACTION, created_by: 'cognito-1' }]
      : /AS linked\s+FROM policy p/.test(sql) ? found : [];
    const response = await handler({
      httpMethod: 'PUT', path: `/api/actions/${ACTION}/policies`, pathParameters: { id: ACTION },
      body: JSON.stringify({ policy_ids: found.map((f) => f.id) }),
      requestContext: { authorizer: { organization_id: ORG, cognito_user_id: 'cognito-1', permissions: '["data:write"]' } },
    });
    return { status: response.statusCode, body: JSON.parse(response.body) };
  };

  test('keeps a retired policy it already follows', async () => {
    const { status } = await link([{ id: KEPT, status: 'deprecated', linked: true }, { id: POLICY, status: 'active', linked: false }]);
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(ran(/INSERT INTO action_policies/)[0].params, [ACTION, [KEPT, POLICY]]);
  });

  test('refuses to newly link a retired one, changing nothing', async () => {
    const { status, body } = await link([{ id: POLICY, status: 'deprecated', linked: false }]);
    assert.strictEqual(status, 400);
    assert.match(body.error, /retired/);
    assert.strictEqual(ran(/(INSERT INTO|DELETE FROM) action_policies/).length, 0);
  });
});

describe('reading policies and who may write them', () => {
  const as = (httpMethod, authorizer, body) => handler({
    httpMethod, path: '/api/policies', body: body && JSON.stringify(body),
    requestContext: { authorizer: { organization_id: ORG, cognito_user_id: 'cognito-1', ...authorizer } },
  });

  test('lists each policy of the active org with its sources and how many actions follow it', async () => {
    rows = () => [saved];
    const response = await as('GET', { permissions: '["data:read"]', accessible_organization_ids: JSON.stringify([ORG, OTHER_ORG]) });
    assert.strictEqual(response.statusCode, 200);
    const [list] = ran(/FROM policy WHERE organization_id = \$1/);
    assert.match(list.sql, /AS action_count/);
    assert.match(list.sql, /AS sources/);
    assert.match(list.sql, /s\.organization_id = ANY\(\$3::uuid\[\]\)/);
    assert.match(list.sql, /e\.organization_id = ANY\(\$3::uuid\[\]\)/);
    assert.deepStrictEqual(list.params, [ORG, null, [ORG, OTHER_ORG]]);
  });

  test('lets leadership and admins write, an admin who switched organization included', async () => {
    for (const user_role of ['admin', 'leadership']) {
      const response = await as('POST', { user_role, permissions: '["data:write"]' }, { title: 't', description_text: 'd', state: 's' });
      assert.strictEqual(response.statusCode, 200, user_role);
    }
  });

  test('refuses contributors and viewers', async () => {
    for (const [user_role, permissions] of [['contributor', '["data:write"]'], ['viewer', '["data:read"]']]) {
      const response = await as('POST', { user_role, permissions }, { title: 't', description_text: 'd', state: 's' });
      assert.strictEqual(response.statusCode, 403, user_role);
    }
    assert.strictEqual(queries.length, 0);
  });
});


describe('writing policies in another organization', () => {
  // Admin of the main organization, with a role in the other one
  const write = (role, { httpMethod = 'POST', organization_id = OTHER_ORG, member = true } = {}) => handler({
    httpMethod, path: httpMethod === 'PUT' ? `/api/policies/${POLICY}` : '/api/policies', pathParameters: httpMethod === 'PUT' ? { id: POLICY } : undefined,
    headers: { 'X-Organization-Id': OTHER_ORG },
    body: JSON.stringify({ title: 't', description_text: 'd', ...(httpMethod === 'POST' && { state: 's', organization_id }) }),
    requestContext: { authorizer: {
      organization_id: ORG, user_role: 'admin', cognito_user_id: 'cognito-1', permissions: '["data:write:all"]',
      accessible_organization_ids: JSON.stringify(member ? [ORG, OTHER_ORG] : [ORG]),
      organization_memberships: JSON.stringify([{ organization_id: ORG, role: 'admin' }, ...(member ? [{ organization_id: OTHER_ORG, role }] : [])]),
    } },
  });

  test('lets its admins and leadership create and edit there', async () => {
    for (const role of ['admin', 'leadership']) {
      queries = [];
      assert.strictEqual((await write(role)).statusCode, 200, role);
      assert.strictEqual(ran(/INSERT INTO policy \(/)[0].params[0], OTHER_ORG);
      assert.strictEqual((await write(role, { httpMethod: 'PUT' })).statusCode, 200, role);
      assert.strictEqual(ran(/UPDATE policy/)[0].params[1], OTHER_ORG);
    }
  });

  test('refuses a plain member there, though an admin of the main organization', async () => {
    for (const httpMethod of ['POST', 'PUT']) {
      assert.strictEqual((await write('contributor', { httpMethod })).statusCode, 403, httpMethod);
    }
    assert.strictEqual(queries.length, 0);
  });

  test('refuses someone outside it, rather than saving in their main organization', async () => {
    assert.strictEqual((await write(null, { member: false })).statusCode, 403);
    assert.strictEqual(queries.length, 0);
  });
});

describe('sharing policies with other organizations', () => {
  const read = (id, query) => handler({
    httpMethod: 'GET', path: id ? `/api/policies/${id}` : '/api/policies', pathParameters: id ? { id } : undefined, queryStringParameters: query,
    requestContext: { authorizer: { organization_id: ORG, cognito_user_id: 'cognito-1', permissions: '["data:read"]' } },
  });

  test('lists those shared with the active org only when asked, labelled with whose they are', async () => {
    await read(undefined, {});
    assert.doesNotMatch(queries[0].sql, /pl\.entity_type = 'policy'/);
    await read(undefined, { include_shared: 'true' });
    assert.match(queries[1].sql, /organization_id = \$1 OR EXISTS/);
    assert.match(queries[1].sql, /member_organizations/);
    assert.match(queries[1].sql, /ended\.entity_type = 'ends'/);
    assert.match(queries[1].sql, /AS is_shared_inbound/);
    assert.match(queries[1].sql, /AS organization_name/);
  });

  test('opens one that is shared, and changes only one of the active org', async () => {
    await read(POLICY);
    assert.match(queries[0].sql, /organization_id = \$2 OR EXISTS/);
    queries = [];
    await call('PUT', { title: 'x' }, POLICY);
    const [update] = ran(/UPDATE policy/);
    assert.match(update.sql, /WHERE id = \$1 AND organization_id = \$2 RETURNING/);
  });
});

describe('a public policy, signed out', () => {
  // Everything the row could hold, to see that only the allowed fields leave
  const row = {
    id: POLICY, organization_id: ORG, title: 'Compost prompt', state: 'Compost is planned', text: '# Steps\n\n- Turn it', status: 'active',
    organization: 'Growers', updated_at: '2026-12-01T00:00:00Z', reasoning: 'SECRET', observation_ids: [OBS_A], experience_ids: [EXP],
    assets: [{ asset_id: TOOL }], sources: [{ by: 'SECRET' }], created_by_user_id: 'SECRET', state_id: STATE,
  };
  const open = (id, suffix = '', httpMethod = 'GET') => handler({ httpMethod, path: `/api/public/policies/${id}${suffix}`, pathParameters: { id }, body: '{"title":"x"}' });

  test('gives only its title, state, text, status, organization and date', async () => {
    rows = () => [row];
    const response = await open(POLICY);
    assert.strictEqual(response.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(response.body), { policy: {
      title: 'Compost prompt', state: 'Compost is planned', text: '# Steps\n\n- Turn it', status: 'active', organization: 'Growers', updated_at: '2026-12-01T00:00:00Z',
    } });
    assert.doesNotMatch(queries[0].sql, /reasoning|policy_sources|asset|captured_by|full_name/);
  });

  test('is read only while shared with Public by its own organization, and is not cached', async () => {
    rows = () => [row];
    const response = await open(POLICY);
    assert.strictEqual(response.headers['Cache-Control'], 'no-store');
    assert.deepStrictEqual(queries[0].params, [POLICY, 'fbc831ea-f0cc-4289-be6b-596f3c7f237f']);
    assert.match(queries[0].sql, /ol\.entity_id IN \(\$2::uuid\)/);
    assert.match(queries[0].sql, /sh\.organization_id = policy\.organization_id/);
    assert.match(queries[0].sql, /ended\.entity_type = 'ends'/);
  });

  test('is also plain text, saying so when it is retired', async () => {
    rows = () => [{ ...row, status: 'deprecated' }];
    const response = await open(POLICY, '/text');
    assert.strictEqual(response.headers['Content-Type'], 'text/plain; charset=utf-8');
    assert.strictEqual(response.headers['Cache-Control'], 'no-store');
    assert.match(response.body, /Compost prompt\n\nPolicy of Growers\. Last changed 2026-12-01\.\n\nRETIRED/);
    assert.match(response.body, /State: Compost is planned\n\n# Steps\n\n- Turn it\n$/);
    assert.doesNotMatch(response.body, /SECRET/);
  });

  test('answers the same for one that is private, missing or not an id, in both forms', async () => {
    rows = () => [];
    for (const suffix of ['', '/text']) {
      const [hidden, malformed] = [await open(POLICY, suffix), await open('nothing', suffix)];
      assert.strictEqual(hidden.statusCode, 404);
      assert.deepStrictEqual(malformed, hidden);
    }
  });

  test('says nothing about a failure', async () => {
    rows = () => { throw new Error('SECRET column'); };
    for (const suffix of ['', '/text']) {
      const response = await open(POLICY, suffix);
      assert.strictEqual(response.statusCode, 500);
      assert.doesNotMatch(response.body, /SECRET/);
    }
  });

  test('opens nothing else: no list, no change, no signed-in route', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) assert.strictEqual((await open(POLICY, '', method)).statusCode, 401, method);
    assert.strictEqual((await handler({ httpMethod: 'GET', path: '/api/public/policies' })).statusCode, 401);
    assert.strictEqual((await handler({ httpMethod: 'GET', path: `/api/policies/${POLICY}`, pathParameters: { id: POLICY } })).statusCode, 401);
    assert.strictEqual(queries.length, 0);
  });
});
