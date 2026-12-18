const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const Module = require('module');

// Stand-ins for Postgres, Cognito and the authorizer layer.
let queries, sent, rows, users;
class Command { constructor(input) { this.input = input; } }
const commands = Object.fromEntries(['AdminCreateUser', 'AdminSetUserPassword', 'AdminUpdateUserAttributes', 'ListUsers']
  .map((n) => [`${n}Command`, class extends Command { name = n; }]));
const stubs = {
  pg: { Client: class {
    async connect() {}
    async end() {}
    async query(sql, params) { queries.push({ sql, params }); return { rows: rows(sql) }; }
  } },
  '@aws-sdk/client-cognito-identity-provider': {
    ...commands,
    CognitoIdentityProviderClient: class {
      async send(command) {
        sent.push(command);
        return command.name === 'ListUsers' ? { Users: users(command.input.Filter) } : {};
      }
    },
  },
  '/opt/nodejs/authorizerContext': { getAuthorizerContext: () => ({ accessible_organization_ids: ['org-a'], cognito_user_id: 'me' }) },
  jsonwebtoken: { sign: () => 'token' },
};
const load = Module._load;
Module._load = function (request, ...rest) { return stubs[request] ?? load.call(this, request, ...rest); };
process.env.DB_PASSWORD = 'test';
process.env.JWT_SECRET = 'test';
const { handler } = require('./index.js');
console.log = () => {};

const account = (status = 'CONFIRMED') => ({ Username: 'sub-1', UserStatus: status, Attributes: [{ Name: 'sub', Value: 'sub-1' }] });
const db = ({ admins = 2, update } = {}) => (sql) => {
  if (sql.includes('COUNT(*)')) return [{ n: admins }];
  if (sql.startsWith('UPDATE')) {
    if (update) throw update;
    return [{ organization_id: 'org-a', is_active: true }];
  }
  return sql.includes('SELECT name') ? [{ name: 'Buboy' }] : [];
};
const change = async () => {
  const res = await handler({ httpMethod: 'POST', path: '/api/change-member-email', body: JSON.stringify({ email: 'old@x.com', newEmail: 'New@x.com' }) });
  return { status: res.statusCode, body: JSON.parse(res.body) };
};
const updates = () => sent.filter((c) => c.name === 'AdminUpdateUserAttributes').map((c) => c.input.UserAttributes[0].Value);

beforeEach(() => {
  queries = [];
  sent = [];
  rows = db();
  users = (filter) => (filter.includes('old@x.com') ? [account()] : []);
  global.fetch = async () => ({ ok: true });
});

test('moves the sign-in email and every membership', async () => {
  const { status, body } = await change();
  assert.deepStrictEqual([status, body.membershipsUpdated, body.awaitingActivation], [200, 1, false]);
  assert.deepStrictEqual(updates(), ['new@x.com']);
  assert.deepStrictEqual(queries.find((q) => q.sql.startsWith('UPDATE')).params, ['new@x.com', 'sub-1']);
});

test('sends a new activation email to someone who never activated', async () => {
  users = (filter) => (filter.includes('old@x.com') ? [account('FORCE_CHANGE_PASSWORD')] : []);
  assert.strictEqual((await change()).body.activationEmailSent, true);
});

test('changes nothing for a non-superadmin, an unknown email or a taken one', async () => {
  rows = db({ admins: 1 });
  assert.strictEqual((await change()).status, 403);
  rows = db();
  users = () => [];
  assert.strictEqual((await change()).status, 404);
  users = () => [account()];
  assert.strictEqual((await change()).status, 409);
  assert.deepStrictEqual(updates(), []);
});

test('puts the old sign-in email back if the memberships cannot be saved', async () => {
  rows = db({ update: new Error('database down') });
  assert.strictEqual((await change()).status, 500);
  assert.deepStrictEqual(updates(), ['new@x.com', 'old@x.com']);
});
