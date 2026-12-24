import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

for (const k of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) process.env[k] = '1';
const { default: mcpServer } = await import('./mcp-server.js');

let sent;
let reply;
mock.method(LambdaClient.prototype, 'send', async (command) => {
  sent.push({ functionName: command.input.FunctionName, event: JSON.parse(Buffer.from(command.input.Payload).toString()) });
  return { Payload: Buffer.from(JSON.stringify(reply)) };
});

async function connect(accessibleOrgIds) {
  const server = mcpServer.create({ accessibleOrgIds });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('almanac tools', () => {
  beforeEach(() => {
    sent = [];
    reply = { columns: ['a'], rows: [[1]], row_count: 1, cut_off: false };
    process.env.ALMANAC_ORG_ID = 'org-a';
  });

  test('a member of the organization gets the rows', async () => {
    const client = await connect(['org-b', 'org-a']);
    const result = await client.callTool({ name: 'query_almanac', arguments: { sql: 'SELECT 1', max_rows: 5 } });
    assert.deepStrictEqual(JSON.parse(result.content[0].text), reply);
    assert.deepStrictEqual(sent, [{ functionName: 'almanac-query', event: { action: 'query', sql: 'SELECT 1', max_rows: 5 } }]);
  });

  for (const [who, orgs] of [['a member of another organization', ['org-b']], ['someone with no organization', []]]) {
    test(`${who} is refused and nothing is queried`, async () => {
      const client = await connect(orgs);
      for (const call of [{ name: 'list_almanac_tables', arguments: {} }, { name: 'query_almanac', arguments: { sql: 'SELECT 1' } }]) {
        const result = await client.callTool(call);
        assert.strictEqual(result.isError, true);
      }
      assert.deepStrictEqual(sent, []);
    });
  }

  test('everyone is refused when no organization is set', async () => {
    delete process.env.ALMANAC_ORG_ID;
    const client = await connect(['org-a']);
    assert.strictEqual((await client.callTool({ name: 'list_almanac_tables', arguments: {} })).isError, true);
    assert.deepStrictEqual(sent, []);
  });

  test('a refused query is passed back as an error', async () => {
    reply = { error: 'Only a single SELECT is allowed.' };
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'query_almanac', arguments: { sql: 'DELETE FROM t' } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /single SELECT/);
  });
});
