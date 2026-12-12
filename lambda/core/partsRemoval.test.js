/**
 * Tests for removing and restoring parts through the core handler.
 * Run with: node --test partsRemoval.test.js
 */

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

const sqlUtils = require('../layers/cwf-common-nodejs/nodejs/sqlUtils');
const authorizerContext = require('../layers/cwf-common-nodejs/nodejs/authorizerContext');

const queries = [];
let answer = () => [];
const broadcasts = [];

const fakes = {
  '/opt/nodejs/authorizerContext': authorizerContext,
  '/opt/nodejs/sqlUtils': sqlUtils,
  '/opt/nodejs/embedding-composition': {},
  '/opt/nodejs/db': {
    getDbClient: async () => ({
      query: async (sql, params) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        queries.push({ sql: text, params });
        return { rows: answer(text, params) };
      },
      release() {},
    }),
  },
  '/opt/nodejs/broadcastInvalidation': { broadcastInvalidation: async (m) => { broadcasts.push(m); } },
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

const call = (httpMethod, path, queryStringParameters) => handler({
  httpMethod,
  path,
  queryStringParameters,
  headers: {},
  requestContext: { authorizer: { organization_id: 'org-1', cognito_user_id: 'u1', permissions: '[]' } },
});

beforeEach(() => { queries.length = 0; broadcasts.length = 0; answer = () => []; });

describe('DELETE /parts/{id}', () => {
  test('removes a part that has history, keeping its rows', async () => {
    answer = (sql) => sql.includes('has_history') ? [{ has_history: true }] : [{ id: 'p1' }];
    const res = await call('DELETE', '/parts/p1');
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { data: { id: 'p1', removed: true } });
    assert.ok(queries.some(q => q.sql.startsWith('UPDATE parts SET removed_at')));
    assert.ok(!queries.some(q => q.sql.startsWith('DELETE')));
    assert.strictEqual(broadcasts[0].mutationType, 'deleted');
  });

  test('history check counts more than the creation row, orders and purchases', async () => {
    answer = () => [{ has_history: false }];
    await call('DELETE', '/parts/p1');
    const check = queries[0].sql;
    assert.match(check, /parts_history .*change_type NOT IN \('create', 'created'\)/);
    assert.match(check, /parts_orders/);
    assert.match(check, /financial_record_purchases/);
  });

  test('erases a part with no history', async () => {
    answer = (sql) => sql.includes('has_history') ? [{ has_history: false }] : [{ id: 'p1' }];
    const res = await call('DELETE', '/parts/p1');
    assert.deepStrictEqual(JSON.parse(res.body), { data: { id: 'p1', deleted: true } });
    assert.ok(queries.some(q => q.sql.startsWith('DELETE FROM parts WHERE')));
    assert.strictEqual(broadcasts[0].mutationType, 'deleted');
  });

  test('404 when the part does not exist', async () => {
    const res = await call('DELETE', '/parts/nope');
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(broadcasts.length, 0);
  });
});

describe('POST /parts/{id}/restore', () => {
  test('clears removed_at and returns the part', async () => {
    answer = () => [{ id: 'p1', removed_at: null }];
    const res = await call('POST', '/parts/p1/restore');
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(JSON.parse(res.body), { data: { id: 'p1', removed_at: null } });
    assert.match(queries[0].sql, /removed_at = NULL, .*removed_at IS NOT NULL/);
    assert.strictEqual(broadcasts[0].mutationType, 'updated');
  });

  test('404 when the part is not found or not removed', async () => {
    const res = await call('POST', '/parts/p1/restore');
    assert.strictEqual(res.statusCode, 404);
  });
});

describe('removed parts in reads', () => {
  test('list and single lookup leave removed parts out unless include_removed=true', async () => {
    answer = () => [{ json_agg: [{ id: 'p1' }] }];
    for (const path of ['/parts', '/parts/abc123']) {
      queries.length = 0;
      await call('GET', path);
      assert.match(queries[0].sql, /parts\.removed_at IS NULL/, path);
      queries.length = 0;
      await call('GET', path, { include_removed: 'true' });
      assert.doesNotMatch(queries[0].sql, /removed_at IS NULL/, path);
    }
  });

  test('list rows carry removed_at', async () => {
    await call('GET', '/parts', { include_removed: 'true' });
    assert.match(queries[0].sql, /parts\.removed_at,/);
  });

  test('sellable list leaves removed parts out', async () => {
    await call('GET', '/parts/sellable');
    assert.match(queries[0].sql, /parts\.removed_at IS NULL/);
  });
});
