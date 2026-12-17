/**
 * Tests for the offers routes. Run with: node --test offers.test.js
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { handleOffers } = require('./offers');

const ORG_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const ORG_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const USER = '11111111-0000-0000-0000-000000000009';

function fakeDb(answers = []) {
  const calls = [];
  const client = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      const hit = answers.find(([pattern]) => pattern.test(sql));
      return { rows: hit ? hit[1] : [] };
    },
    release: () => {},
  };
  return { calls, getDbClient: async () => client };
}

const memberOfA = { userId: USER, accessibleOrgIds: [ORG_A], readAll: false };
const ran = (calls, pattern) => calls.filter(c => pattern.test(c.sql));

describe('POST /offers', () => {
  const body = { entity_type: 'tool', entity_id: 't1', kind: 'sale', price: 4200, description: 'Good condition' };
  const post = (db, extra = {}) =>
    handleOffers({ httpMethod: 'POST', path: '/offers', body, auth: memberOfA, getDbClient: db.getDbClient, ...extra });

  test('saves the description as a state linked to the item, with its kind and price, and queues it for search', async () => {
    const db = fakeDb([[/FROM tools/, [{ organization_id: ORG_A, name: 'Solar Panel' }]]]);
    const queued = [];
    const result = await post(db, { queueEmbedding: async (...args) => queued.push(args) });
    assert.strictEqual(result.statusCode, 200);
    assert.deepStrictEqual(ran(db.calls, /INSERT INTO state_links/).map(c => c.params.slice(1)), [['tool', 't1']]);
    assert.deepStrictEqual(ran(db.calls, /INSERT INTO offers/).map(c => c.params.slice(1)), [['sale', 4200]]);
    assert.strictEqual(queued.length, 1);
    assert.deepStrictEqual(queued[0][1], { entity_names: ['Solar Panel'], state_text: 'For sale ₱4,200. Good condition' });
  });

  test('refuses an item in an org the caller cannot access', async () => {
    const db = fakeDb([[/FROM tools/, [{ organization_id: ORG_B, name: 'Solar Panel' }]]]);
    const result = await post(db);
    assert.strictEqual(result.statusCode, 403);
    assert.strictEqual(ran(db.calls, /^\s*INSERT/).length, 0);
  });

  test('refuses an unknown kind and a missing price', async () => {
    const db = fakeDb();
    assert.strictEqual((await post(db, { body: { ...body, kind: 'gift' } })).statusCode, 400);
    assert.strictEqual((await post(db, { body: { ...body, price: undefined } })).statusCode, 400);
  });
});

describe('DELETE /offers/{id}', () => {
  test('ends the offer with an observation, keeping it as history', async () => {
    const db = fakeDb([[/FROM states s JOIN offers/, [{ organization_id: ORG_A }]]]);
    const result = await handleOffers({ httpMethod: 'DELETE', path: '/offers/s1', auth: memberOfA, getDbClient: db.getDbClient });
    assert.strictEqual(result.statusCode, 200);
    assert.deepStrictEqual(ran(db.calls, /INSERT INTO state_links/).map(c => c.params.slice(1)), [['s1']]);
    assert.strictEqual(ran(db.calls, /^\s*DELETE/).length, 0);
  });
});
