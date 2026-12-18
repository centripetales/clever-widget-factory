/**
 * Tests for who may change organization members through the core handler.
 * Run with: node --test organizationMembers.test.js
 */

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const sqlUtils = require('../layers/cwf-common-nodejs/nodejs/sqlUtils');
const authorizerContext = require('../layers/cwf-common-nodejs/nodejs/authorizerContext');

const queries = [];
let rows = [];

const fakes = {
  '/opt/nodejs/authorizerContext': authorizerContext,
  '/opt/nodejs/sqlUtils': sqlUtils,
  '/opt/nodejs/embedding-composition': {},
  '/opt/nodejs/db': {
    getDbClient: async () => ({
      query: async (sql) => {
        queries.push(sql.replace(/\s+/g, ' ').trim());
        return { rows };
      },
      release() {},
    }),
  },
  '/opt/nodejs/broadcastInvalidation': { broadcastInvalidation: async () => {} },
  '/opt/nodejs/aiConfigDefaults': {},
  '/opt/nodejs/lensDefaults': {},
  '@aws-sdk/client-sqs': { SQSClient: class { send() {} }, SendMessageCommand: class {} },
};
const realLoad = Module._load;
Module._load = function (request, ...rest) {
  return request in fakes ? fakes[request] : realLoad.call(this, request, ...rest);
};
const { handler } = require('./index');
Module._load = realLoad;

const member = [{ organization_id: 'org-1', role: 'contributor' }];
const admin = [{ organization_id: 'org-1', role: 'admin' }];
const superadmin = [...admin, { organization_id: 'org-2', role: 'admin' }];

const call = (memberships, httpMethod, { body, query } = {}) => handler({
  httpMethod,
  path: '/api/organization_members',
  body: body && JSON.stringify(body),
  queryStringParameters: query,
  headers: {},
  requestContext: {
    authorizer: {
      organization_id: 'org-1',
      cognito_user_id: 'me',
      organization_memberships: JSON.stringify(memberships),
      permissions: '[]',
    },
  },
});

beforeEach(() => { queries.length = 0; rows = [{ id: 'm1' }]; });

describe('PUT /organization_members', () => {
  test('saves a name, escaped', async () => {
    const res = await call(admin, 'PUT', { body: { id: 'm1', full_name: " Pat O'Neil " } });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { data: { id: 'm1' } });
    assert.match(queries[0], /SET full_name = 'Pat O''Neil' WHERE/);
  });

  test('scopes a non-admin rename to their own rows', async () => {
    await call(member, 'PUT', { body: { id: 'm1', full_name: 'Pat' } });
    assert.match(queries[0], /AND \(cognito_user_id = 'me'\) RETURNING/);
  });

  test('scopes an admin to their org, plus their own name', async () => {
    await call(admin, 'PUT', { body: { id: 'm1', full_name: 'Pat' } });
    assert.match(queries[0], /AND \(organization_id = 'org-1' OR cognito_user_id = 'me'\) RETURNING/);
  });

  test('does not scope a superadmin', async () => {
    await call(superadmin, 'PUT', { body: { id: 'm1', role: 'viewer' } });
    assert.match(queries[0], /AND TRUE RETURNING/);
  });

  test('never lets a non-admin change role or status, even their own', async () => {
    rows = [];
    for (const change of [{ role: 'admin' }, { is_active: true }, { full_name: 'Pat', role: 'admin' }]) {
      queries.length = 0;
      const res = await call(member, 'PUT', { body: { id: 'me', ...change } });
      assert.strictEqual(res.statusCode, 403);
      assert.match(queries[0], /AND FALSE RETURNING/);
    }
  });

  test('rejects a non-boolean is_active and a blank or non-string name', async () => {
    for (const change of [{ is_active: 'true, role = \'admin\'' }, { full_name: '  ' }, { full_name: 5 }]) {
      const res = await call(admin, 'PUT', { body: { id: 'm1', ...change } });
      assert.strictEqual(res.statusCode, 400);
    }
    assert.strictEqual(queries.length, 0);
  });
});

describe('POST /organization_members', () => {
  test('escapes both values', async () => {
    await call(member, 'POST', { body: { cognito_user_id: "x' OR '1'='1", full_name: "a', role = 'admin" } });
    assert.match(queries[0], /SET full_name = 'a'', role = ''admin' WHERE cognito_user_id = 'x'' OR ''1''=''1' AND/);
  });

  test('lets a user save their own name in every org', async () => {
    const res = await call(member, 'POST', { body: { cognito_user_id: 'me', full_name: 'Pat' } });
    assert.strictEqual(res.statusCode, 200);
    assert.match(queries[0], /WHERE cognito_user_id = 'me' AND \(cognito_user_id = 'me'\)/);
  });

  test("403 when a non-admin names someone else", async () => {
    rows = [];
    const res = await call(member, 'POST', { body: { cognito_user_id: 'other', full_name: 'Pat' } });
    assert.strictEqual(res.statusCode, 403);
    assert.match(queries[0], /WHERE cognito_user_id = 'other' AND \(cognito_user_id = 'me'\)/);
  });
});

describe('DELETE /organization_members', () => {
  test('scopes an admin to their org, not to their own rows', async () => {
    const res = await call(admin, 'DELETE', { query: { id: 'm1' } });
    assert.strictEqual(res.statusCode, 200);
    assert.match(queries[0], /WHERE id = 'm1' AND \(organization_id = 'org-1'\) RETURNING/);
  });

  test('403 for a non-admin', async () => {
    rows = [];
    const res = await call(member, 'DELETE', { query: { id: 'm1' } });
    assert.strictEqual(res.statusCode, 403);
    assert.match(queries[0], /AND FALSE RETURNING/);
  });
});
