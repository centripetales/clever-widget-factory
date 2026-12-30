import { test, describe, beforeEach, mock } from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

for (const k of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) process.env[k] = '1';

const { default: mcpServer } = await import('./mcp-server.js');

// Capture every SQL call instead of hitting a database.
let queries;
let rows;
mock.method(pg.Client.prototype, 'connect', async () => {});
mock.method(pg.Client.prototype, 'end', async () => {});
mock.method(pg.Client.prototype, 'query', async (sql, params) => {
  queries.push({ sql, params });
  return { rows: typeof rows === 'function' ? rows(sql) : rows };
});

async function connect(accessibleOrgIds, callerName, extra = {}) {
  const server = mcpServer.create({ accessibleOrgIds, callerName, ...extra });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

// Capture calls to the actions Lambda instead of invoking it.
// The authorizer answers with the person's context, as API Gateway would pass it.
let invocations;
mock.method(LambdaClient.prototype, 'send', async (command) => {
  const event = JSON.parse(Buffer.from(command.input.Payload).toString());
  if (command.input.FunctionName === 'cwf-api-authorizer') {
    return { Payload: Buffer.from(JSON.stringify({
      organization_id: 'org-a', cognito_user_id: event.contextFor, user_role: 'admin',
      accessible_organization_ids: '["org-a","org-b"]', permissions: '["data:write","data:write:all"]',
    })) };
  }
  invocations.push({ functionName: command.input.FunctionName, event });
  const body = JSON.parse(event.body);
  if (command.input.FunctionName === 'cwf-states-lambda') {
    if (event.httpMethod === 'PUT' && event.pathParameters.id === 'not-mine') {
      return { Payload: Buffer.from(JSON.stringify({ statusCode: 403, body: JSON.stringify({ error: 'You do not have permission to edit this state' }) })) };
    }
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ id: event.pathParameters?.id || 'new-observation' }) })) };
  }
  if (command.input.FunctionName === 'cwf-actions-lambda' && event.path.endsWith('/action')) {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: event.httpMethod === 'POST' ? 201 : 200, body: JSON.stringify({ data: event.pathParameters?.id === 'none' || event.path.includes('/none/') ? null : { action_id: 'act-1', other_org: { id: body.other_org_id || 'org-prince', name: 'Prince' } } }) })) };
  }
  if (command.input.FunctionName === 'cwf-financial-records-lambda' && event.path.endsWith('/purchases')) {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ purchases: body.purchases.map((purchase, i) => ({
      id: purchase.id || `purchase-${i}`, financial_record_id: event.pathParameters.id, purchase_text: purchase.purchase_text,
      quantity: purchase.quantity ?? null, unit: purchase.unit ?? null, amount: String(purchase.amount),
      unit_price: purchase.unit_price ?? (purchase.quantity ? purchase.amount / purchase.quantity : null),
      part_id: purchase.part_id ?? null, part_name: purchase.part_id ? 'Fine sand' : null,
    })) }) })) };
  }
  if (command.input.FunctionName === 'cwf-financial-records-lambda') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ id: 'new-record', description: body.description, transaction_date: body.transaction_date, amount: body.amount, payment_method: body.payment_method }) })) };
  }
  if (command.input.FunctionName === 'cwf-policies-lambda' && event.path.startsWith('/api/actions/')) {
    if (event.pathParameters.id === 'refused') return { Payload: Buffer.from(JSON.stringify({ statusCode: 403, body: JSON.stringify({ error: 'Not authorized to edit this action' }) })) };
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ policies: body.policy_ids.map((id) => ({ id, title: `Title of ${id}` })) }) })) };
  }
  if (command.input.FunctionName === 'cwf-policies-lambda') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ policy: {
      id: event.pathParameters?.id || 'policy-new', title: body.title ?? 'Old title', description_text: body.description_text ?? 'Old text',
      reasoning: body.reasoning || null,
      status: body.status || 'active', observation_ids: body.observation_ids || [], experience_ids: body.experience_ids || [],
    } }) })) };
  }
  if (command.input.FunctionName === 'cwf-experiences-lambda') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ id: event.pathParameters?.id || 'new-experience' }) })) };
  }
  if (command.input.FunctionName === 'cwf-metrics-lambda') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 201, body: JSON.stringify({ metric: {
      metric_id: 'metric-new', details: body.details, name: body.name, unit: body.unit ?? null, value_type: body.value_type, min_value: body.min_value ?? null, max_value: body.max_value ?? null,
    } }) })) };
  }
  if (command.input.FunctionName === 'cwf-state-space-lambda') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ data: { id: event.pathParameters?.id ? 'association-1' : 'model-1' } }) })) };
  }
  if (command.input.FunctionName === 'cwf-core-lambda' && event.path === '/api/offers') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ success: true, state_id: 'offer-1' }) })) };
  }
  if (command.input.FunctionName === 'cwf-core-lambda' && event.path.startsWith('/api/offers/')) {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ success: true, state_id: 'end-1' }) })) };
  }
  if (command.input.FunctionName === 'cwf-core-lambda' && event.path === '/api/shares') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ success: true, state_id: 'share-1' }) })) };
  }
  if (command.input.FunctionName === 'cwf-core-lambda') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 201, body: JSON.stringify({ data: { id: 'h-1' }, part: { id: body.part_id, current_quantity: '8.000' } }) })) };
  }
  if (event.path.endsWith('/invite-user')) {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ success: true, emailSent: true, inviteLink: 'x' }) })) };
  }
  if (event.path.endsWith('/positive-sum/organizations')) {
    if (event.httpMethod === 'GET') {
      return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ data: event.queryStringParameters.name === 'Prince Sand' ? [{ id: 'org-prince', name: 'Prince' }] : [] }) })) };
    }
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 201, body: JSON.stringify({ data: { id: 'org-new', name: body.name } }) })) };
  }
  if (event.httpMethod === 'PUT') {
    return { Payload: Buffer.from(JSON.stringify({ statusCode: 200, body: JSON.stringify({ data: { id: event.pathParameters.id, title: body.title ?? 'Old title' } }) })) };
  }
  return { Payload: Buffer.from(JSON.stringify({ statusCode: 201, body: JSON.stringify({ data: { id: 'new-action', title: body.title, status: body.status } }) })) };
});

beforeEach(() => {
  queries = [];
  rows = [];
  invocations = [];
});

describe('organization scoping', () => {
  test('search_claims date mode filters by the caller orgs', async () => {
    const client = await connect(['org-a', 'org-b']);
    await client.callTool({ name: 'search_claims', arguments: { date_from: '2026-10-01' } });
    assert.strictEqual(queries.length, 1);
    assert.match(queries[0].sql, /s\.organization_id = ANY\(\$1::uuid\[\]\)/);
    assert.deepStrictEqual(queries[0].params[0], ['org-a', 'org-b']);
  });

  test('get_observation_photos only returns photos from the caller orgs', async () => {
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'get_observation_photos', arguments: { observation_id: 'obs-in-org-b' } });
    assert.match(queries[0].sql, /s\.organization_id = ANY\(\$3::uuid\[\]\)/);
    assert.deepStrictEqual(queries[0].params[2], ['org-a']);
    // DB returns nothing for another org's observation
    assert.match(result.content[0].text, /No photos/);
  });

  test('get_observation_photos resolves bare S3 keys against the bucket', async () => {
    rows = [{ photo_url: 'mission-attachments/receipt.jpg' }, { photo_url: 'https://example.com/full.jpg' }];
    const fetched = [];
    const restore = mock.method(globalThis, 'fetch', async (url) => {
      fetched.push(url);
      return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } });
    });
    const client = await connect(['org-a']);
    await client.callTool({ name: 'get_observation_photos', arguments: { observation_id: 'obs-1' } });
    restore.mock.restore();
    assert.deepStrictEqual(fetched, ['https://cwf-dev-assets.s3.us-west-2.amazonaws.com/mission-attachments/receipt.jpg', 'https://example.com/full.jpg']);
  });

  test('get_observation_photos names each photo with when it was taken and where, when known', async () => {
    rows = [
      { photo_url: 'photos/a.jpg', photo_description: 'Row 3', taken_at: '2026-10-05T01:30:00Z', gps_latitude: '10.5', gps_longitude: '123.25' },
      { photo_url: 'photos/b.jpg', photo_description: null, taken_at: null, gps_latitude: null, gps_longitude: null },
    ];
    const restore = mock.method(globalThis, 'fetch', async () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }));
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'get_observation_photos', arguments: { observation_id: 'obs-1' } });
    restore.mock.restore();
    assert.match(queries[0].sql, /photo_metadata_extractions pme WHERE pme\.photo_url = sp\.photo_url/);
    const texts = result.content.filter((c) => c.type === 'text').map((c) => c.text);
    assert.deepStrictEqual(texts, [
      'photo_url: photos/a.jpg\ntaken: Oct 5, 2026, 9:30 AM PHT\ngps: 10.5,123.25\nRow 3',
      'photo_url: photos/b.jpg',
    ]);
  });

  for (const name of ['search_actions', 'search_financial_records']) {
    test(`${name} date mode filters by the caller orgs`, async () => {
      const client = await connect(['org-a', 'org-b']);
      await client.callTool({ name, arguments: { date_from: '2026-10-01' } });
      assert.strictEqual(queries.length, 1);
      assert.match(queries[0].sql, /organization_id = ANY\(\$1::uuid\[\]\)/);
      assert.deepStrictEqual(queries[0].params.slice(0, 3), [['org-a', 'org-b'], '2026-10-01', '2026-10-01']);
    });
  }

  test('a caller with no memberships gets an error and no query runs', async () => {
    const client = await connect([]);
    for (const [name, args] of [['search_claims', { query: 'azolla' }], ['get_observation_photos', { observation_id: 'x' }], ['search_actions', { query: 'azolla' }], ['search_financial_records', { query: 'feed' }]]) {
      const result = await client.callTool({ name, arguments: args });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, /not an active member/);
    }
    assert.strictEqual(queries.length, 0);
  });
});

describe('search_financial_records', () => {
  test('negative amounts are money in, positive are money out', async () => {
    rows = [
      { id: 'r1', transaction_date: '2026-10-01', amount: '250.00', payment_method: 'Cash' },
      { id: 'r2', transaction_date: '2026-10-01', amount: '-1000.00', payment_method: 'Cash' },
    ];
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'search_financial_records', arguments: { date_from: '2026-10-01' } });
    const records = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(records.map((r) => [r.direction, r.amount_php]), [['out', 250], ['in', 1000]]);
  });
});

describe('search_actions list mode', () => {
  test('status alone lists every matching action in the caller orgs', async () => {
    const client = await connect(['org-a']);
    await client.callTool({ name: 'search_actions', arguments: { status: ['not_started', 'in_progress'] } });
    assert.strictEqual(queries.length, 1);
    const { sql, params } = queries[0];
    assert.match(sql, /a\.organization_id = ANY\(\$1::uuid\[\]\)/);
    assert.match(sql, /a\.status::text = ANY\(\$2::text\[\]\)/);
    assert.deepStrictEqual(params, [['org-a'], ['not_started', 'in_progress'], 100]);
  });

  test('person narrows to actions they are assigned to or take part in', async () => {
    const client = await connect(['org-a']);
    await client.callTool({ name: 'search_actions', arguments: { person: 'Lester' } });
    assert.match(queries[0].sql, /om\.full_name ILIKE '%' \|\| \$2 \|\| '%'/);
    assert.strictEqual(queries[0].params[1], 'Lester');
  });

  test('listed actions carry where they stand but not their plan', async () => {
    rows = [{ id: 'a1', title: 'Order sand', status: 'in_progress', policy: '<p>long</p>', created_at: '2026-10-01T00:00:00Z',
      latest_observation_at: '2026-10-30T02:00:00Z', latest_observation_claim: 'Sand ordered.' }];
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'search_actions', arguments: { status: ['in_progress'] } });
    const [action] = JSON.parse(result.content[0].text);
    assert.strictEqual(action.plan, undefined);
    assert.strictEqual(action.latest_observation.claim, 'Sand ordered.');
  });

  test('actions found by date give the stored policy column as their plan', async () => {
    rows = [{ id: 'a1', title: 'Order sand', status: 'in_progress', policy: '<p>Call Prince.</p>', created_at: '2026-10-01T00:00:00Z' }];
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'search_actions', arguments: { date_from: '2026-10-01' } });
    const [action] = JSON.parse(result.content[0].text);
    assert.strictEqual(action.plan, '<p>Call Prince.</p>');
    assert.strictEqual(action.policy, undefined);
  });
});

describe('search_actions existing states', () => {
  test('each action gives its existing_state_ids', async () => {
    rows = [{ id: 'a1', title: 'Crimp cogon', status: 'completed', created_at: '2026-10-01T00:00:00Z', observation_ids: ['o-1', 'o-2'], existing_state_ids: ['o-1'] },
      { id: 'a2', title: 'Older action', status: 'completed', created_at: '2026-09-01T00:00:00Z', observation_ids: [], existing_state_ids: null }];
    const client = await connect(['org-a']);
    const [first, second] = JSON.parse((await client.callTool({ name: 'search_actions', arguments: { status: ['completed'] } })).content[0].text);
    assert.match(queries[0].sql, /es\.entity_type = 'existing_state'/);
    assert.deepStrictEqual(first.existing_state_ids, ['o-1']);
    assert.deepStrictEqual(second.existing_state_ids, []);
  });
});

describe('caller', () => {
  test('Claude is told who it is talking to', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton');
    assert.match(client.getInstructions(), /You are talking with Stefan Hamilton/);
  });
});

describe('create_action', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('goes through the app\'s create as the caller, with names resolved to members', async () => {
    rows = [{ user_id: 'u-lester', full_name: 'Lester Paniel' }, { user_id: 'u-mae', full_name: 'Mae Dela Torre' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_action', arguments: {
      title: 'Waterproof the bamboo treatment bins', existing_state: 'Bins leak', expected_state: 'Bins hold water',
      plan: 'Dry the bins.\n\nApply two coats.', assigned_to: 'lester', participants: ['Mae'],
    } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(queries[0].params, ['org-a']);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-actions-lambda');
    assert.strictEqual(event.httpMethod, 'POST');
    assert.strictEqual(event.requestContext.authorizer.cognito_user_id, 'cognito-1');
    assert.strictEqual(event.requestContext.authorizer.organization_id, 'org-a');
    const body = JSON.parse(event.body);
    assert.strictEqual(body.status, 'not_started');
    assert.strictEqual(body.description, undefined);
    assert.strictEqual(body.policy, '<p>Dry the bins.</p><p>Apply two coats.</p>');
    assert.strictEqual(body.assigned_to, 'u-lester');
    assert.deepStrictEqual(body.participants, ['u-mae']);
    assert.match(result.content[0].text, /actions\/new-action/);
  });

  test('organization_id creates the action and its existing state in that org, and only one the caller belongs to', async () => {
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'create_action', arguments: { title: 'Generate OMP', existing_state: 'Not started', organization_id: 'org-b' } });
    assert.strictEqual(invocations[0].event.headers['X-Organization-Id'], 'org-b');
    assert.strictEqual(invocations[1].event.headers['X-Organization-Id'], 'org-b');
    const before = invocations.length;
    const refused = await client.callTool({ name: 'create_action', arguments: { title: 'X', organization_id: 'org-z' } });
    assert.strictEqual(refused.isError, true);
    assert.strictEqual(invocations.length, before);
  });

  test('the existing state is also saved as an observation linked to the action as its existing state, with a photo link', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_action', arguments: { title: 'Crimp cogon', existing_state: 'Cogon thick below the terraces' } });
    const [, observation] = invocations;
    assert.strictEqual(observation.functionName, 'cwf-states-lambda');
    assert.deepStrictEqual(JSON.parse(observation.event.body), {
      state_text: 'Cogon thick below the terraces', photos: [],
      links: [{ entity_type: 'action', entity_id: 'new-action' }, { entity_type: 'existing_state', entity_id: 'new-action' }],
    });
    const reply = JSON.parse(result.content[0].text);
    assert.strictEqual(reply.existing_state_id, 'new-observation');
    assert.strictEqual(reply.add_photos_link, 'https://stargazer-farm.com/observations/edit/new-observation');
    await client.callTool({ name: 'create_action', arguments: { title: 'No existing state' } });
    assert.strictEqual(invocations.length, 3);
  });

  test('asset_id puts the action and its existing state on the tool; an unknown asset creates nothing', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    rows = (sql) => (sql.includes('FROM tools WHERE') ? [{ id: 'tool-c3' }] : []);
    await client.callTool({ name: 'create_action', arguments: { title: 'Crimp cogon', existing_state: 'Cogon thick', asset_id: 'tool-c3' } });
    const [action, observation] = invocations;
    assert.strictEqual(JSON.parse(action.event.body).asset_id, 'tool-c3');
    assert.deepStrictEqual(JSON.parse(observation.event.body).links[2], { entity_type: 'tool', entity_id: 'tool-c3' });
    rows = [];
    assert.strictEqual((await client.callTool({ name: 'create_action', arguments: { title: 'X', asset_id: 'nope' } })).isError, true);
    assert.strictEqual(invocations.length, 2);
  });

  test('completed_at creates work already done as completed on that day; a future day is refused', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'create_action', arguments: { title: 'Cleaned the TESDA filter', completed_at: '2026-03-12' } });
    const body = JSON.parse(invocations[0].event.body);
    assert.strictEqual(body.status, 'completed');
    assert.strictEqual(body.completed_at, '2026-03-12T04:00:00.000Z');
    assert.strictEqual((await client.callTool({ name: 'create_action', arguments: { title: 'X', completed_at: '2999-01-01' } })).isError, true);
    assert.strictEqual(invocations.length, 1);
  });

  test('an ambiguous name is sent back to ask, and nothing is created', async () => {
    rows = [{ user_id: 'u1', full_name: 'Mae Dela Torre' }, { user_id: 'u2', full_name: 'Mae Santos' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_action', arguments: { title: 'X', assigned_to: 'Mae' } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /ask which one/);
    assert.strictEqual(invocations.length, 0);
  });

  test('a read-only connection cannot create', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1', canWrite: false });
    const result = await client.callTool({ name: 'create_action', arguments: { title: 'X' } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /reconnect/);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('create_financial_record', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('goes through the app\'s financial records service as the caller', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_financial_record', arguments: {
      transaction_date: '2026-11-09', amount_php: 350.5, payment_method: 'GCash', description: 'Rice bran',
    } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-financial-records-lambda');
    assert.strictEqual(event.httpMethod, 'POST');
    assert.strictEqual(event.path, '/api/financial-records');
    assert.strictEqual(event.requestContext.authorizer.cognito_user_id, 'cognito-1');
    assert.deepStrictEqual(JSON.parse(event.body), {
      transaction_date: '2026-11-09', amount: 350.5, payment_method: 'GCash', description: 'Rice bran',
    });
    assert.match(result.content[0].text, /https:\/\/stargazer-farm\.com\/financial-records\/new-record/);
  });

  test('a read-only connection cannot submit', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1', canWrite: false });
    const result = await client.callTool({ name: 'create_financial_record', arguments: {
      transaction_date: '2026-11-09', amount_php: 10, payment_method: 'Cash', description: 'X',
    } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /reconnect/);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('update_financial_record and delete_financial_record', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('an edit sends only the given fields, in the record\'s org', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_financial_record', arguments: { financial_record_id: 'fr-1', amount_php: 400 } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(queries[0].params, ['fr-1', ['org-a', 'org-b']]);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-financial-records-lambda');
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.pathParameters.id, 'fr-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { amount: 400 });
    assert.match(result.content[0].text, /stargazer-farm\.com\/financial-records\/fr-1/);
  });

  test('an edit can set the vendor organization, or clear it with null', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_financial_record', arguments: { financial_record_id: 'fr-1', vendor_organization_id: 'org-prince' } });
    await client.callTool({ name: 'update_financial_record', arguments: { financial_record_id: 'fr-1', vendor_organization_id: null } });
    assert.deepStrictEqual(invocations.map((i) => JSON.parse(i.event.body)), [{ vendor_organization_id: 'org-prince' }, { vendor_organization_id: null }]);
  });

  test('an edit with nothing to change is refused', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_financial_record', arguments: { financial_record_id: 'fr-1' } });
    assert.strictEqual(result.isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('delete without confirm shows the record and deletes nothing', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-a', transaction_date: '2026-11-09', amount: '350.50', payment_method: 'GCash', description: 'Rice bran' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'delete_financial_record', arguments: { financial_record_id: 'fr-1' } });
    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(invocations.length, 0);
    const shown = JSON.parse(result.content[0].text);
    assert.strictEqual(shown.deleted, false);
    assert.deepStrictEqual(shown.will_delete, {
      financial_record_id: 'fr-1', transaction_date: '2026-11-09', amount_php: 350.5, direction: 'out', payment_method: 'GCash', description: 'Rice bran',
    });
  });

  test('delete with confirm goes through the app\'s delete in the record\'s org', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'delete_financial_record', arguments: { financial_record_id: 'fr-1', confirm: true } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-financial-records-lambda');
    assert.strictEqual(event.httpMethod, 'DELETE');
    assert.strictEqual(event.pathParameters.id, 'fr-1');
    assert.match(result.content[0].text, /"deleted": true/);
  });

  test('a record outside the caller\'s orgs is not found, and nothing is invoked', async () => {
    rows = [];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    for (const name of ['update_financial_record', 'delete_financial_record']) {
      const result = await client.callTool({ name, arguments: { financial_record_id: 'fr-x', amount_php: 1 } });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, /No financial record/);
    }
    assert.strictEqual(invocations.length, 0);
  });

  test('a read-only connection can neither edit nor delete', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1', canWrite: false });
    for (const name of ['update_financial_record', 'delete_financial_record']) {
      const result = await client.callTool({ name, arguments: { financial_record_id: 'fr-1', amount_php: 1 } });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, /reconnect/);
    }
    assert.strictEqual(invocations.length, 0);
  });
});

describe('the action behind an expense', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('create_transaction_action makes the action in the record\'s org, naming its vendor', async () => {
    rows = (sql) => sql.includes('FROM financial_record_purchases') ? [] : [{ id: 'fr-1', organization_id: 'org-b', vendor_organization_id: 'org-prince' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_transaction_action', arguments: { financial_record_id: 'fr-1' } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-actions-lambda');
    assert.strictEqual(event.httpMethod, 'POST');
    assert.strictEqual(event.path, '/api/financial-records/fr-1/action');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { other_org_id: 'org-prince' });
    assert.deepStrictEqual(JSON.parse(result.content[0].text), {
      financial_record_id: 'fr-1', action_id: 'act-1', action_link: 'https://stargazer-farm.com/actions/act-1', vendor: { organization_id: 'org-prince', name: 'Prince' }, rewards_started: true, purchases: [],
    });
  });

  test('an expense with no vendor, one outside the caller\'s orgs, and a read-only connection make nothing', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    rows = [{ id: 'fr-1', organization_id: 'org-a', vendor_organization_id: null }];
    const noVendor = await client.callTool({ name: 'create_transaction_action', arguments: { financial_record_id: 'fr-1' } });
    assert.strictEqual(noVendor.isError, true);
    assert.match(noVendor.content[0].text, /no vendor/);
    rows = [];
    assert.strictEqual((await client.callTool({ name: 'create_transaction_action', arguments: { financial_record_id: 'fr-x' } })).isError, true);
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'create_transaction_action', arguments: { financial_record_id: 'fr-1' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('get_transaction_action gives the record\'s own action before rewards are started', async () => {
    rows = (sql) => sql.includes('FROM financial_record_purchases') ? [] : [{ id: 'none', organization_id: 'org-a', action_id: 'act-own', vendor_organization_id: 'org-prince', vendor_name: 'Prince' }];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const found = JSON.parse((await client.callTool({ name: 'get_transaction_action', arguments: { financial_record_id: 'none' } })).content[0].text);
    assert.strictEqual(found.action_id, 'act-own');
    assert.strictEqual(found.rewards_started, false);
    assert.deepStrictEqual(found.vendor, { organization_id: 'org-prince', name: 'Prince' });
  });

  test('get_transaction_action reads it, or says there is none', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    rows = (sql) => sql.includes('FROM financial_record_purchases') ? [{ id: 'i-1', financial_record_id: 'fr-1', purchase_text: 'buhangin', quantity: '2', unit: 'cu.m', amount: '3600', unit_price: '1800', part_id: 'part-1', part_name: 'Screened sand' }] : [{ id: 'fr-1', organization_id: 'org-a' }];
    const found = JSON.parse((await client.callTool({ name: 'get_transaction_action', arguments: { financial_record_id: 'fr-1' } })).content[0].text);
    assert.strictEqual(found.action_id, 'act-1');
    assert.deepStrictEqual(found.purchases, [{
      purchase_id: 'i-1', financial_record_id: 'fr-1', purchase_text: 'buhangin', quantity: 2, unit: 'cu.m', amount_php: 3600, unit_price_php: 1800, part: { part_id: 'part-1', name: 'Screened sand' },
    }]);
    assert.strictEqual(invocations[0].event.httpMethod, 'GET');
    rows = [{ id: 'none', organization_id: 'org-a' }];
    const none = await client.callTool({ name: 'get_transaction_action', arguments: { financial_record_id: 'none' } });
    assert.match(none.content[0].text, /has no action/);
  });
});

describe('set_financial_record_purchases and search_prices', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('saves the purchases through the records service in the record\'s org, amounts renamed', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'set_financial_record_purchases', arguments: {
      financial_record_id: 'fr-1',
      purchases: [{ purchase_text: 'fine sand', quantity: 6, unit: 'bag', amount_php: 270, unit_price_php: 45 }, { purchase_text: 'delivery', amount_php: 500 }],
    } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-financial-records-lambda');
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.path, '/api/financial-records/fr-1/purchases');
    assert.strictEqual(event.pathParameters.id, 'fr-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { purchases: [
      { purchase_text: 'fine sand', quantity: 6, unit: 'bag', amount: 270, unit_price: 45 },
      { purchase_text: 'delivery', amount: 500 },
    ] });
    const shown = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(shown.purchases[0], {
      purchase_id: 'purchase-0', financial_record_id: 'fr-1', purchase_text: 'fine sand', quantity: 6, unit: 'bag', amount_php: 270, unit_price_php: 45,
    });
    assert.strictEqual(shown.purchases[1].quantity, null);
  });

  test('a record outside the caller\'s orgs and a read-only connection invoke nothing', async () => {
    const args = { financial_record_id: 'fr-x', purchases: [{ purchase_text: 'sand', amount_php: 1 }] };
    rows = [];
    const writerClient = await connect(['org-a'], 'Stefan Hamilton', writer);
    const missing = await writerClient.callTool({ name: 'set_financial_record_purchases', arguments: args });
    assert.strictEqual(missing.isError, true);
    assert.match(missing.content[0].text, /No financial record/);
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'set_financial_record_purchases', arguments: args })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('search_prices lists one expense\'s purchases within the caller\'s orgs, and needs a query otherwise', async () => {
    rows = [{ id: 'i-1', financial_record_id: 'fr-1', transaction_date: '2023-06-23', purchase_text: 'fine sand', quantity: '6.0000', unit: 'bag', amount: '270.00', unit_price: '45.0000' }];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const result = await client.callTool({ name: 'search_prices', arguments: { financial_record_id: 'fr-1' } });
    assert.deepStrictEqual(queries[0].params, ['fr-1', ['org-a']]);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), [{
      purchase_id: 'i-1', financial_record_id: 'fr-1', transaction_date: '2023-06-23', purchase_text: 'fine sand', quantity: 6, unit: 'bag', amount_php: 270, unit_price_php: 45,
    }]);
    assert.strictEqual((await client.callTool({ name: 'search_prices', arguments: {} })).isError, true);
  });

  test('search_prices shows the expense\'s vendor when it has one', async () => {
    rows = [{ id: 'i-1', financial_record_id: 'fr-1', transaction_date: '2026-11-01', vendor_organization_id: 'org-prince', vendor_name: 'Prince', purchase_text: 'screened sand', quantity: '1', unit: 'truck', amount: '3000', unit_price: '3000' }];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const [purchase] = JSON.parse((await client.callTool({ name: 'search_prices', arguments: { financial_record_id: 'fr-1' } })).content[0].text);
    assert.deepStrictEqual(purchase.vendor, { organization_id: 'org-prince', name: 'Prince' });
  });
});

describe('update_action', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('sends only the changed fields to the actions service, in the action org', async () => {
    rows = [{ id: 'action-1', organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', title: 'Share your farming practices' } });
    assert.deepStrictEqual(queries[0].params, ['action-1', ['org-a', 'org-b']]);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-actions-lambda');
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.path, '/api/actions/action-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.strictEqual(event.requestContext.authorizer.cognito_user_id, 'cognito-1');
    assert.strictEqual(event.requestContext.authorizer.permissions, '["data:write","data:write:all"]');
    assert.deepStrictEqual(JSON.parse(event.body), { title: 'Share your farming practices' });
    assert.strictEqual(JSON.parse(result.content[0].text).title, 'Share your farming practices');
  });

  test('existing state and policy map to the app fields', async () => {
    rows = [{ id: 'action-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', existing_state: 'Bins leak', plan: 'Seal the seams.' } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { description: 'Bins leak', policy: '<p>Seal the seams.</p>' });
  });

  test('people, asset, tools, stock, status and sharing go to the app fields', async () => {
    rows = (sql) => sql.includes('FROM actions') ? [{ id: 'action-1', organization_id: 'org-a' }]
      : sql.includes('organization_members') ? [{ user_id: 'u-lester', full_name: 'Lester Paniel' }, { user_id: 'u-mae', full_name: 'Mae Dela Torre' }]
      : sql.includes('FROM tools') ? [{ id: 'tool-1' }, { id: 'tool-2' }]
      : [{ id: 'part-1', name: 'Beauveria' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_action', arguments: {
      action_id: 'action-1', assigned_to: 'Lester', participants: ['Mae'], asset_id: 'tool-1', required_tools: ['tool-2'],
      required_stock: [{ part_id: 'part-1', quantity: 2 }], status: 'in_progress', shared_with_partners: true,
    } });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), {
      status: 'in_progress', shared_with_partners: true, assigned_to: 'u-lester', participants: ['u-mae'],
      asset_id: 'tool-1', required_tools: ['tool-2'], required_stock: [{ part_id: 'part-1', quantity: 2, part_name: 'Beauveria' }],
    });
  });

  test('a tool or part outside the caller orgs is refused', async () => {
    rows = (sql) => sql.includes('FROM actions') ? [{ id: 'action-1', organization_id: 'org-a' }] : [];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', required_tools: ['other-tool'] } });
    assert.strictEqual(result.isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('completing sends the status and completion time; the actions service uses up the stock', async () => {
    rows = [{ id: 'action-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', status: 'completed' } });
    const body = JSON.parse(invocations[0].event.body);
    assert.strictEqual(body.status, 'completed');
    assert.ok(!Number.isNaN(Date.parse(body.completed_at)));
  });

  test('nothing to change, an unknown action or a read-only connection change nothing', async () => {
    rows = [];
    const writerClient = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.strictEqual((await writerClient.callTool({ name: 'update_action', arguments: { action_id: 'action-1' } })).isError, true);
    assert.strictEqual((await writerClient.callTool({ name: 'update_action', arguments: { action_id: 'other-org-action', title: 'x' } })).isError, true);
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'update_action', arguments: { action_id: 'action-1', title: 'x' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('update_action organization_id', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const db = ({ superadmin = true, role = 'admin', action = {}, policies = false, shared = false, members = [] } = {}) => (sql) =>
    sql.includes('COUNT(*) AS n FROM organization_members') ? [{ n: superadmin ? 2 : 1 }]
    : sql.includes('SELECT role FROM organization_members') ? [{ role }]
    : sql.includes('FROM actions WHERE id::text = $1 AND organization_id') ? [{ id: 'action-1', organization_id: 'org-a' }]
    : sql.includes('SELECT cognito_user_id::text AS id FROM organization_members') ? (members || [])
    : sql.includes('SELECT assigned_to, participants') ? [{ assigned_to: null, participants: [], asset_id: null, required_tools: [], required_stock: [], ...action }]
    : sql.includes('FROM action_policies') ? (policies ? [{}] : [])
    : sql.includes('FROM financial_records') ? []
    : sql.includes('FROM state_links sl') ? [{ id: 'state-1', shared }]
    : [];

  test('moves the action, its own observations and their embeddings to the other organization', async () => {
    rows = db();
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', organization_id: 'org-b' } });
    assert.notStrictEqual(result.isError, true);
    const sql = queries.map((q) => q.sql);
    assert.ok(sql.includes('BEGIN') && sql.includes('COMMIT'));
    const move = queries.find((q) => q.sql.startsWith('UPDATE actions SET organization_id'));
    assert.deepStrictEqual(move.params, ['action-1', 'org-b']);
    assert.deepStrictEqual(queries.find((q) => q.sql.startsWith('UPDATE states SET organization_id')).params, [['state-1'], 'org-b']);
    assert.ok(sql.some((s) => s.includes('UPDATE unified_embeddings SET organization_id')));
    assert.strictEqual(invocations.length, 0);
    assert.deepStrictEqual(JSON.parse(result.content[0].text).moved, { organization_id: 'org-b', observations_moved: 1 });
  });

  test('an assignee who is a member of the target organization comes along', async () => {
    rows = db({ action: { assigned_to: 'u-1', participants: ['u-2'] }, members: [{ id: 'u-1' }, { id: 'u-2' }] });
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', organization_id: 'org-b' } });
    assert.notStrictEqual(result.isError, true);
    assert.ok(queries.some((q) => q.sql.startsWith('UPDATE actions SET organization_id')));
  });

  test('refused for a non-superadmin, a non-admin, an organization the caller is not in, or when things are attached', async () => {
    const attempt = async (setup, orgs = ['org-a', 'org-b']) => {
      rows = db(setup);
      const client = await connect(orgs, 'Stefan Hamilton', writer);
      return client.callTool({ name: 'update_action', arguments: { action_id: 'action-1', organization_id: 'org-b' } });
    };
    for (const [setup, orgs] of [
      [{ superadmin: false }], [{ role: 'contributor' }], [{}, ['org-a']],
      [{ action: { assigned_to: 'u-1' } }], [{ policies: true }], [{ shared: true }],
    ]) {
      queries = [];
      const result = await attempt(setup, orgs);
      assert.strictEqual(result.isError, true, JSON.stringify(setup));
      assert.ok(!queries.some((q) => q.sql.startsWith('UPDATE')), JSON.stringify(setup));
    }
  });
});

describe('search_assets low_stock', () => {
  test('lists parts below their minimum in the caller orgs', async () => {
    rows = [{ asset_id: 'part-1', name: 'Tick buster Fipronil', current_quantity: '1', minimum_quantity: '3' }];
    const client = await connect(['org-a', 'org-b']);
    const result = await client.callTool({ name: 'search_assets', arguments: { low_stock: true } });
    assert.match(queries[0].sql, /p\.current_quantity < p\.minimum_quantity/);
    assert.deepStrictEqual(queries[0].params, [['org-a', 'org-b'], null, 100, 0]);
    assert.strictEqual(JSON.parse(result.content[0].text)[0].name, 'Tick buster Fipronil');
  });

  test('type lists a page of parts in name order, with where the page stands', async () => {
    rows = [{ asset_id: 'part-1', name: 'Bolt', total: '23' }, { asset_id: 'part-2', name: 'Nut', total: '23' }];
    const client = await connect(['org-a']);
    const second = JSON.parse((await client.callTool({ name: 'search_assets', arguments: { type: 'part', page: 2, limit: 2 } })).content[0].text);
    assert.match(queries[0].sql, /ORDER BY name, id LIMIT \$3 OFFSET \$4/);
    assert.deepStrictEqual(queries[0].params, [['org-a'], null, 2, 2]);
    assert.deepStrictEqual({ ...second, assets: undefined }, { page: 2, page_size: 2, total: 23, has_more: true, assets: undefined });
    assert.deepStrictEqual(second.assets.map((a) => [a.type, a.name]), [['part', 'Bolt'], ['part', 'Nut']]);
    rows = [];
    assert.match((await client.callTool({ name: 'search_assets', arguments: { type: 'tool', page: 9 } })).content[0].text, /No more/);
  });

  test('low_stock with a page is paged too', async () => {
    rows = [{ asset_id: 'part-1', name: 'Bolt', total: '4' }];
    const client = await connect(['org-a']);
    const result = JSON.parse((await client.callTool({ name: 'search_assets', arguments: { low_stock: true, page: 2, limit: 3 } })).content[0].text);
    assert.match(queries[0].sql, /COUNT\(\*\) OVER\(\) AS total/);
    assert.match(queries[0].sql, /p\.name, p\.id\s+LIMIT \$3 OFFSET \$4/);
    assert.deepStrictEqual(queries[0].params, [['org-a'], null, 3, 3]);
    assert.strictEqual(result.has_more, false);
    assert.strictEqual(result.total, 4);
  });

  test('sellable lists only the primary org\'s sold parts, with description, price and photo', async () => {
    rows = [{ asset_id: 'part-1', name: 'Chili Sauce', description: 'Small jars', cost_per_unit: '100', unit: 'pieces', current_quantity: '8', image_url: 'organizations/o/images/a.jpg', total: '1' }];
    const client = await connect(['org-a', 'vendor-org']);
    const result = JSON.parse((await client.callTool({ name: 'search_assets', arguments: { sellable: true } })).content[0].text);
    assert.match(queries[0].sql, /organization_id = \$1 AND sellable = true/);
    assert.deepStrictEqual(queries[0].params, ['org-a', null, 10, 0]);
    assert.strictEqual(result.assets[0].description, 'Small jars');
    assert.match(result.assets[0].photo, /^https?:\/\/.*organizations\/o\/images\/a\.jpg$/);
  });

  test('shared lists what your orgs share out, and with whom', async () => {
    rows = [{ type: 'tool', asset_id: 'tool-1', name: 'Fruit Picker', category: null, total: '1',
      shared_with: [{ organization: 'Local Group', note: 'For the harvest', shared_at: '2026-11-03T00:00:00Z' }] }];
    const client = await connect(['org-a']);
    const result = JSON.parse((await client.callTool({ name: 'search_assets', arguments: { shared: true } })).content[0].text);
    assert.match(queries[0].sql, /sh\.organization_id = ANY\(\$1::uuid\[\]\)/);
    assert.match(queries[0].sql, /'ends'/);
    assert.deepStrictEqual(queries[0].params, [['org-a'], null, 10, 0]);
    assert.strictEqual(result.assets[0].name, 'Fruit Picker');
    assert.strictEqual(result.assets[0].shared_with[0].organization, 'Local Group');
  });

  test('a search without a query or low_stock is refused', async () => {
    const client = await connect(['org-a']);
    assert.strictEqual((await client.callTool({ name: 'search_assets', arguments: {} })).isError, true);
    assert.strictEqual(queries.length, 0);
  });
});

describe('adjust_stock', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('sends the change to the parts service in the part org and reports the new quantity', async () => {
    rows = [{ id: 'part-1', name: 'Steel Wool', unit: 'kg', organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'adjust_stock', arguments: { part_id: 'part-1', change: 3, reason: 'Bought 3 kg' } });
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-core-lambda');
    assert.strictEqual(event.httpMethod, 'POST');
    assert.strictEqual(event.path, '/api/parts_history');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { part_id: 'part-1', quantity_change: 3, change_reason: 'Bought 3 kg' });
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { part: 'Steel Wool', change: 3, current_quantity: 8, unit: 'kg' });
  });

  test('a part outside the caller orgs or a read-only connection changes nothing', async () => {
    rows = [];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.strictEqual((await client.callTool({ name: 'adjust_stock', arguments: { part_id: 'x', change: 1, reason: 'r' } })).isError, true);
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'adjust_stock', arguments: { part_id: 'x', change: 1, reason: 'r' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('add_observation', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('an existing_state link is saved with the action link; a missing action is refused', async () => {
    rows = [{ entity_type: 'action', entity_id: 'action-1', name: 'Crimp cogon' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'add_observation', arguments: {
      text: 'Cogon thick below the terraces.', links: [{ entity_type: 'existing_state', entity_id: 'action-1' }],
    } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body).links, [
      { entity_type: 'action', entity_id: 'action-1' }, { entity_type: 'existing_state', entity_id: 'action-1' },
    ]);
    assert.deepStrictEqual(JSON.parse(result.content[0].text).linked_to, ['action: Crimp cogon', 'existing_state of: Crimp cogon']);
    rows = [];
    const refused = await client.callTool({ name: 'add_observation', arguments: {
      text: 'x', links: [{ entity_type: 'existing_state', entity_id: 'nope' }],
    } });
    assert.strictEqual(refused.isError, true);
    assert.strictEqual(invocations.length, 1);
  });

  test('creates the observation on the action through the app, in the primary org, and returns the photo link', async () => {
    rows = [{ entity_type: 'action', entity_id: 'action-1', name: 'Mount the inverter' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'add_observation', arguments: {
      text: 'Lester mounted it.', links: [{ entity_type: 'action', entity_id: 'action-1' }],
    } });
    assert.deepStrictEqual(queries[0].params, [['action-1'], ['org-a', 'org-b']]);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-states-lambda');
    assert.strictEqual(event.requestContext.authorizer.organization_id, 'org-a');
    assert.deepStrictEqual(event.headers, {});
    assert.strictEqual(event.requestContext.authorizer.cognito_user_id, 'cognito-1');
    assert.deepStrictEqual(JSON.parse(event.body), { state_text: 'Lester mounted it.', photos: [], links: [{ entity_type: 'action', entity_id: 'action-1' }] });
    const reply = JSON.parse(result.content[0].text);
    assert.strictEqual(reply.add_photos_link, 'https://stargazer-farm.com/observations/edit/new-observation');
    assert.strictEqual(reply.action_link, 'https://stargazer-farm.com/actions/action-1');
  });

  test('a standalone observation has no links and needs no lookup', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'add_observation', arguments: { text: 'Rain overnight.', captured_at: '2026-11-02T06:00:00+08:00' } });
    assert.strictEqual(queries.length, 0);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { state_text: 'Rain overnight.', captured_at: '2026-11-02T06:00:00+08:00', photos: [], links: [] });
  });

  test('photo_urls in the bucket (key or URL) are attached; other links or missing files are refused', async () => {
    const bucket = 'https://cwf-dev-assets.s3.us-west-2.amazonaws.com';
    const restore = mock.method(globalThis, 'fetch', async (url) => new Response(null, { status: url.endsWith('gone.jpg') ? 404 : 200 }));
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'add_observation', arguments: { text: 'Stakes.', photo_urls: ['a/one.jpg', `${bucket}/a/two.jpg`] } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body).photos, [
      { photo_url: 'a/one.jpg', photo_order: 0 }, { photo_url: 'a/two.jpg', photo_order: 1 },
    ]);
    for (const bad of ['https://example.com/x.jpg', '../secret.jpg', 'a/gone.jpg']) {
      const refused = await client.callTool({ name: 'add_observation', arguments: { text: 'x', photo_urls: [bad] } });
      assert.strictEqual(refused.isError, true);
    }
    assert.strictEqual(invocations.length, 1);
    restore.mock.restore();
  });

  test('links outside the caller orgs are refused and nothing is created', async () => {
    rows = [{ entity_type: 'tool', entity_id: 'tool-1', name: 'Azolla pond' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'add_observation', arguments: {
      text: 'x', links: [{ entity_type: 'tool', entity_id: 'tool-1' }, { entity_type: 'action', entity_id: 'other-org-action' }],
    } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /other-org-action/);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('metrics', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const coverage = { metric_id: 'metric-1', entity_type: 'tool', entity_id: 'tool-1', tool_id: 'tool-1', name: 'Coverage %', unit: '%', value_type: 'number', min_value: 0, max_value: 100 };

  test('search_assets lists a tool\'s metrics', async () => {
    rows = (sql) => sql.includes('FROM metrics') ? [coverage] : sql.includes('unified_embeddings') ? [] : [{ type: 'tool', id: 'tool-1', name: 'Azolla pond' }];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const [pond] = JSON.parse((await client.callTool({ name: 'search_assets', arguments: { query: 'azolla' } })).content[0].text);
    assert.deepStrictEqual(pond.metrics, [{ metric_id: 'metric-1', name: 'Coverage %', unit: '%', value_type: 'number', min_value: 0, max_value: 100 }]);
  });

  test('add_observation saves the readings through the snapshots service after the observation', async () => {
    rows = (sql) => sql.includes('FROM metrics') ? [coverage] : [{ entity_type: 'tool', entity_id: 'tool-1', name: 'Azolla pond' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'add_observation', arguments: {
      text: 'Pond is filling in.', links: [{ entity_type: 'tool', entity_id: 'tool-1' }], metrics: [{ metric_id: 'metric-1', value: 60 }],
    } });
    const [observation, snapshot] = invocations;
    assert.strictEqual(observation.functionName, 'cwf-states-lambda');
    assert.strictEqual(snapshot.functionName, 'cwf-snapshots-lambda');
    assert.strictEqual(snapshot.event.path, '/api/states/new-observation/snapshots');
    assert.strictEqual(snapshot.event.pathParameters.id, 'new-observation');
    assert.deepStrictEqual(JSON.parse(snapshot.event.body), { metric_id: 'metric-1', value: '60' });
    assert.deepStrictEqual(JSON.parse(result.content[0].text).metrics, [{ metric: 'Coverage %', value: '60', result: 'saved' }]);
  });

  test('a metric not on a linked tool is refused and nothing is created', async () => {
    rows = (sql) => sql.includes('FROM metrics') ? [] : [{ entity_type: 'tool', entity_id: 'tool-1', name: 'Azolla pond' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'add_observation', arguments: {
      links: [{ entity_type: 'tool', entity_id: 'tool-1' }], metrics: [{ metric_id: 'other-metric', value: '1' }],
    } });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /other-metric/);
    assert.strictEqual(invocations.length, 0);
  });

  describe('on any entity', () => {
    const wait = { metric_id: 'metric-wait', entity_type: 'organization', entity_id: 'org-wilcon', tool_id: null, name: 'Wait at checkout', unit: 'hours', value_type: 'number', min_value: null, max_value: null };
    const wilcon = { id: 'org-wilcon', name: 'Wilcon', organization_id: 'org-wilcon' };
    const answers = (extra = {}) => (sql) =>
      sql.includes('SELECT role') ? [{ role: extra.role ?? 'contributor' }]
        : sql.includes('FROM organizations') ? [wilcon]
        : sql.includes('FROM parts') ? (extra.part ? [extra.part] : [])
        : sql.includes('metric_id::text = ANY') ? [{ id: 'metric-fill' }]
        : sql.includes('FROM metrics') ? (extra.metrics ?? [])
        : [];

    test('create_metric adds a metric of an organization through the metrics service', async () => {
      rows = answers();
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      const result = await client.callTool({ name: 'create_metric', arguments: { entity_type: 'organization', entity_id: 'org-wilcon', name: 'Wait at checkout', unit: 'hours' } });
      assert.strictEqual(result.isError, undefined);
      const [{ functionName, event }] = invocations;
      assert.strictEqual(functionName, 'cwf-metrics-lambda');
      assert.strictEqual(event.path, '/api/metrics');
      assert.deepStrictEqual(JSON.parse(event.body), { entity_type: 'organization', entity_id: 'org-wilcon', name: 'Wait at checkout', unit: 'hours', value_type: 'number' });
      assert.deepStrictEqual(JSON.parse(result.content[0].text).entity, { type: 'organization', id: 'org-wilcon', name: 'Wilcon' });
    });

    test('create_metric is refused with nothing created: both a tool and an entity, neither, one already there, a part not usable, a viewer', async () => {
      const attempts = [
        [answers(), { asset_id: 'tool-1', entity_type: 'organization', entity_id: 'org-wilcon', name: 'x' }],
        [answers(), { name: 'x' }],
        [answers({ metrics: [{ ...wait }] }), { entity_type: 'organization', entity_id: 'org-wilcon', name: 'wait at checkout' }],
        [answers(), { entity_type: 'part', entity_id: 'part-x', name: 'x' }],
        [answers({ role: 'viewer' }), { entity_type: 'organization', entity_id: 'org-wilcon', name: 'x' }],
      ];
      for (const [r, args] of attempts) {
        rows = r;
        const client = await connect(['org-a'], 'Stefan Hamilton', writer);
        assert.strictEqual((await client.callTool({ name: 'create_metric', arguments: args })).isError, true, JSON.stringify(args));
      }
      assert.strictEqual(invocations.length, 0);
    });

    test('create_metric looks for the same name among the metrics of that entity', async () => {
      rows = answers();
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      await client.callTool({ name: 'create_metric', arguments: { entity_type: 'organization', entity_id: 'org-wilcon', name: 'Wait at checkout' } });
      assert.deepStrictEqual(queries.find((q) => q.sql.includes('FROM metrics')).params.slice(0, 2), [['organization'], ['org-wilcon']]);
    });

    test('add_observation records a reading of the metric of a linked organization', async () => {
      rows = (sql) => sql.includes('FROM metrics') ? [wait] : [{ entity_type: 'organization', entity_id: 'org-wilcon', name: 'Wilcon' }];
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      const result = await client.callTool({ name: 'add_observation', arguments: {
        text: 'Waited in line at 1pm.', links: [{ entity_type: 'organization', entity_id: 'org-wilcon' }], metrics: [{ metric_id: 'metric-wait', value: 0.5 }],
      } });
      assert.strictEqual(result.isError, undefined);
      const [observation, snapshot] = invocations;
      assert.deepStrictEqual(JSON.parse(observation.event.body).links, [{ entity_type: 'organization', entity_id: 'org-wilcon' }]);
      assert.deepStrictEqual(JSON.parse(snapshot.event.body), { metric_id: 'metric-wait', value: '0.5' });
    });

    test('add_observation writes a note on a financial transaction', async () => {
      rows = [{ entity_type: 'financial_record', entity_id: 'fr-1', name: 'Kimbee stuff' }];
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      const result = await client.callTool({ name: 'add_observation', arguments: {
        text: 'Read by Claude from the receipt photo: 9 lines, adding up to the total.', links: [{ entity_type: 'financial_record', entity_id: 'fr-1' }],
      } });
      assert.strictEqual(result.isError, undefined);
      assert.deepStrictEqual(JSON.parse(invocations[0].event.body).links, [{ entity_type: 'financial_record', entity_id: 'fr-1' }]);
      assert.deepStrictEqual(JSON.parse(result.content[0].text).linked_to, ['financial_record: Kimbee stuff']);
    });

    const fillModel = {
      entity_type: 'part', entity_id: 'part-1', name: 'Sand delivered', description: 'A truck delivers about three quarters of what is claimed',
      anchor: '2026-11-10', time_step_days: 1, horizon_days: 30,
      variables: { fill: { name: 'Fill', unit: '%', distribution: 'fixed', params: { value: 75 }, metric_id: 'metric-fill' } },
      rationale: 'The one delivery so far', evidence: { summary: 'One delivery, estimated from photos' },
    };

    test('set_model saves a model about a vendor part, in the caller\'s org, and links it to the part', async () => {
      rows = answers({ part: { id: 'part-1', name: 'Screened sand', organization_id: 'org-prince' } });
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      const result = await client.callTool({ name: 'set_model', arguments: fillModel });
      assert.strictEqual(result.isError, undefined, result.content[0].text);
      const [create, link] = invocations;
      assert.strictEqual(create.event.headers['X-Organization-Id'], 'org-a');
      assert.strictEqual(link.event.path, '/api/state-space-models/model-1/associations');
      assert.deepStrictEqual(JSON.parse(link.event.body), { entity_type: 'part', entity_id: 'part-1' });
      assert.deepStrictEqual(JSON.parse(result.content[0].text).entity, { type: 'part', id: 'part-1', name: 'Screened sand' });
    });

    test('set_model is refused with nothing saved: a part not usable, a viewer, a tool and an entity together', async () => {
      const attempts = [
        [answers(), fillModel],
        [answers({ role: 'viewer', part: { id: 'part-1', name: 'Sand', organization_id: 'org-prince' } }), fillModel],
        [answers(), { ...fillModel, asset_id: 'tool-1' }],
      ];
      for (const [r, args] of attempts) {
        rows = r;
        const client = await connect(['org-a'], 'Stefan Hamilton', writer);
        assert.strictEqual((await client.callTool({ name: 'set_model', arguments: args })).isError, true);
      }
      assert.strictEqual(invocations.length, 0);
    });

    test('get_model reads the models of an organization', async () => {
      rows = answers();
      const client = await connect(['org-a'], 'Stefan Hamilton');
      const result = await client.callTool({ name: 'get_model', arguments: { entity_type: 'organization', entity_id: 'org-wilcon' } });
      assert.strictEqual(result.isError, undefined);
      assert.match(result.content[0].text, /Wilcon has no expectation model yet/);
      assert.ok(queries.some((q) => q.sql.includes('state_space_model_associations') && q.params.includes('organization')));
    });
  });

  test('update_observation updates a reading already there, adds a new one, after the edit check', async () => {
    const depth = { ...coverage, metric_id: 'metric-2', name: 'Depth' };
    rows = (sql) => sql.includes('FROM metric_snapshots') ? [{ snapshot_id: 'snap-1', metric_id: 'metric-1' }]
      : sql.includes('FROM metrics') ? [coverage, depth]
      : [{ id: 'obs-1', organization_id: 'org-b', links: [{ entity_type: 'tool', entity_id: 'tool-1' }] }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_observation', arguments: {
      observation_id: 'obs-1', metrics: [{ metric_id: 'metric-1', value: '70' }, { metric_id: 'metric-2', value: '12' }],
    } });
    const [edit, update, create] = invocations;
    assert.strictEqual(edit.functionName, 'cwf-states-lambda');
    assert.deepStrictEqual(JSON.parse(edit.event.body), {});
    assert.strictEqual(update.event.httpMethod, 'PUT');
    assert.strictEqual(update.event.pathParameters.snapshot_id, 'snap-1');
    assert.strictEqual(update.event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(update.event.body), { value: '70' });
    assert.strictEqual(create.event.path, '/api/states/obs-1/snapshots');
    assert.deepStrictEqual(JSON.parse(create.event.body), { metric_id: 'metric-2', value: '12' });
  });

  const eggs = { metric_id: 'metric-eggs', entity_type: 'part', entity_id: 'part-1', tool_id: null, name: 'Eggs collected', unit: 'count', value_type: 'number', min_value: 0, max_value: null };

  test('search_assets lists a part\'s metrics', async () => {
    rows = (sql) => sql.includes('FROM metrics') ? [eggs] : sql.includes('unified_embeddings') ? [] : [{ type: 'part', id: 'part-1', name: 'Darag Chicken' }];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const [hens] = JSON.parse((await client.callTool({ name: 'search_assets', arguments: { query: 'darag' } })).content[0].text);
    assert.deepStrictEqual(hens.metrics, [{ metric_id: 'metric-eggs', name: 'Eggs collected', unit: 'count', value_type: 'number', min_value: 0, max_value: null }]);
    assert.deepStrictEqual(queries.find((q) => q.sql.includes('FROM metrics')).params.slice(0, 2), [['part'], ['part-1']]);
  });

  test('update_observation adds a reading of a linked part\'s metric', async () => {
    rows = (sql) => sql.includes('FROM metric_snapshots') ? [] : sql.includes('FROM metrics') ? [eggs]
      : [{ id: 'obs-1', organization_id: 'org-a', links: [{ entity_type: 'part', entity_id: 'part-1' }] }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_observation', arguments: { observation_id: 'obs-1', metrics: [{ metric_id: 'metric-eggs', value: 2 }] } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(queries.find((q) => q.sql.includes('FROM metrics')).params.slice(0, 2), [['part'], ['part-1']]);
    const snapshot = invocations.find((i) => i.functionName === 'cwf-snapshots-lambda');
    assert.deepStrictEqual(JSON.parse(snapshot.event.body), { metric_id: 'metric-eggs', value: '2' });
  });

  test('someone who may not edit the observation changes no readings', async () => {
    rows = (sql) => sql.includes('FROM metric_snapshots') ? [] : sql.includes('FROM metrics') ? [coverage]
      : [{ id: 'not-mine', organization_id: 'org-a', links: [{ entity_type: 'tool', entity_id: 'tool-1' }] }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_observation', arguments: { observation_id: 'not-mine', metrics: [{ metric_id: 'metric-1', value: '5' }] } });
    assert.strictEqual(result.isError, true);
    assert.ok(invocations.every((i) => i.functionName !== 'cwf-snapshots-lambda'));
  });
});

describe('update_observation', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('sends only the changed fields, in the observation org', async () => {
    rows = [{ id: 'obs-1', organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_observation', arguments: { observation_id: 'obs-1', text: ' Fixed typo. ' } });
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-states-lambda');
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.pathParameters.id, 'obs-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { state_text: 'Fixed typo.' });
  });

  test('photo_urls are added after the photos it already has', async () => {
    const restore = mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
    rows = (sql) => sql.includes('state_photos')
      ? [{ photo_url: 'a/old.jpg', photo_description: 'Old' }]
      : [{ id: 'obs-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_observation', arguments: { observation_id: 'obs-1', photo_urls: ['a/old.jpg', 'a/new.jpg'] } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { photos: [
      { photo_url: 'a/old.jpg', photo_description: 'Old', photo_order: 0 },
      { photo_url: 'a/new.jpg', photo_description: null, photo_order: 1 },
    ] });
    restore.mock.restore();
  });

  test('nothing to change or an unknown observation change nothing', async () => {
    rows = [];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.strictEqual((await client.callTool({ name: 'update_observation', arguments: { observation_id: 'obs-1' } })).isError, true);
    assert.strictEqual((await client.callTool({ name: 'update_observation', arguments: { observation_id: 'missing', text: 'x' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('delete_observation and delete_metric', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const observation = { id: 'obs-1', organization_id: 'org-b', state_text: 'Found two eggs.', captured_at: '2026-11-28T02:04:00Z', captured_by: 'Stefan Hamilton', photo_count: '1', links: [{ entity_type: 'part', entity_id: 'part-1' }], readings: [{ metric: 'Eggs collected', value: '2', unit: 'count' }], experience_ids: ['exp-1'] };
  const metric = { metric_id: 'metric-eggs', organization_id: 'org-a', entity_type: 'part', entity_id: 'part-1', tool_id: null, tool_name: 'Darag Chicken', name: 'Eggs collected', unit: 'eggs', value_type: 'number', min_value: null, max_value: null, benchmark_value: null, details: null };
  const answers = (extra = {}) => (sql) => sql.includes('FROM states s') ? [observation]
    : sql.includes('FROM metrics m') ? [{ ...metric, ...extra.metric }]
    : sql.includes('FROM metric_snapshots') ? [{ observation_id: 'obs-1', captured_at: '2026-11-28T02:04:00Z', value: '2' }]
    : sql.includes('state_space_models') ? [{ name: 'Egg laying' }]
    : sql.includes('organization_members') ? [{ role: extra.role ?? 'admin' }]
    : [{ entity_type: 'part', entity_id: 'part-1', name: 'Darag Chicken' }];

  test('without confirm, shows what would go and deletes nothing', async () => {
    rows = answers();
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const first = JSON.parse((await client.callTool({ name: 'delete_observation', arguments: { observation_id: 'obs-1' } })).content[0].text);
    assert.strictEqual(first.deleted, false);
    assert.deepStrictEqual(first.will_delete.linked_to, ['part: Darag Chicken']);
    assert.deepStrictEqual(first.will_delete.readings, observation.readings);
    assert.deepStrictEqual(first.will_delete.removed_from_experiences, ['exp-1']);
    const second = JSON.parse((await client.callTool({ name: 'delete_metric', arguments: { metric_id: 'metric-eggs' } })).content[0].text);
    assert.strictEqual(second.deleted, false);
    assert.strictEqual(second.will_delete.reading_count, 1);
    assert.deepStrictEqual(second.will_delete.used_by_models, ['Egg laying']);
    assert.strictEqual(invocations.length, 0);
  });

  test('with confirm, deletes through the app\'s services', async () => {
    rows = answers();
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'delete_observation', arguments: { observation_id: 'obs-1', confirm: true } });
    await client.callTool({ name: 'delete_metric', arguments: { metric_id: 'metric-eggs', confirm: true } });
    const [state, gone] = invocations;
    assert.strictEqual(state.functionName, 'cwf-states-lambda');
    assert.strictEqual(state.event.httpMethod, 'DELETE');
    assert.strictEqual(state.event.pathParameters.id, 'obs-1');
    assert.strictEqual(state.event.headers['X-Organization-Id'], 'org-b');
    assert.strictEqual(gone.functionName, 'cwf-metrics-lambda');
    assert.strictEqual(gone.event.httpMethod, 'DELETE');
    assert.deepStrictEqual(gone.event.pathParameters, { id: 'part-1', metric_id: 'metric-eggs' });
  });

  test('a metric is not deleted if it is a part\'s Inventory, in another org, or the person is a viewer; nothing on a read-only connection', async () => {
    for (const [extra, args] of [[{ metric: { name: 'Inventory' } }, writer], [{ metric: { organization_id: 'org-b' } }, writer], [{ role: 'viewer' }, writer], [{}, { cognitoUserId: 'cognito-1' }]]) {
      rows = answers(extra);
      const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', args);
      const result = await client.callTool({ name: 'delete_metric', arguments: { metric_id: 'metric-eggs', confirm: true } });
      assert.strictEqual(result.isError, true, JSON.stringify(extra));
    }
    assert.strictEqual(invocations.length, 0);
  });
});

describe('metric details', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const metric = { metric_id: 'metric-eggs', organization_id: 'org-a', entity_type: 'part', entity_id: 'part-1', tool_id: null, tool_name: 'Darag Chicken', name: 'Eggs collected', unit: 'count', value_type: 'number', min_value: '0', max_value: null, benchmark_value: null, details: 'Counted at collection', active: true };
  const answers = (extra = {}) => (sql) => sql.includes('FROM metrics m') ? [{ ...metric, ...extra }] : [{ role: 'admin' }];

  test('get_asset shows them', async () => {
    rows = (sql) => sql.includes('FROM tools t') ? [{ type: 'part', fields: { name: 'Darag Chicken' } }]
      : sql.includes('FROM metrics') ? [{ ...metric }] : [];
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'part-1' } })).content[0].text);
    assert.strictEqual(reply.metrics[0].details, 'Counted at collection');
    assert.ok(queries.some((q) => /max_value, details\s+FROM metrics/.test(q.sql)));
  });

  test('update_metric replaces them, with the metric\'s other fields as they were', async () => {
    rows = answers();
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_metric', arguments: { metric_id: 'metric-eggs', details: 'Counted at collection. Add up each day.' } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-metrics-lambda');
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.deepStrictEqual(event.pathParameters, { id: 'part-1', metric_id: 'metric-eggs' });
    assert.deepStrictEqual(JSON.parse(event.body), {
      name: 'Eggs collected', unit: 'count', benchmark_value: null, details: 'Counted at collection. Add up each day.', active: true,
      value_type: 'number', min_value: '0', max_value: null,
    });
  });

  test('update_metric changes nothing for another org\'s metric or on a read-only connection', async () => {
    for (const [extra, who] of [[{ organization_id: 'org-b' }, writer], [{}, { cognitoUserId: 'cognito-1' }]]) {
      rows = answers(extra);
      const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', who);
      assert.strictEqual((await client.callTool({ name: 'update_metric', arguments: { metric_id: 'metric-eggs', details: 'x' } })).isError, true);
    }
    assert.strictEqual(invocations.length, 0);
  });
});

describe('update_observation_links', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const data = (sql) => sql.includes('FROM actions')
    ? [{ entity_type: 'action', entity_id: 'mae-action', name: 'Make VCO' }]
    : [
      { id: 'obs-1', organization_id: 'org-a', links: [{ entity_type: 'tool', entity_id: 'tool-1' }] },
      { id: 'obs-2', organization_id: 'org-a', links: [{ entity_type: 'action', entity_id: 'mae-action' }] },
      { id: 'not-mine', organization_id: 'org-a', links: [] },
    ];

  test('adds links to each observation, keeping the others, and reports each result', async () => {
    rows = data;
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_observation_links', arguments: {
      observation_ids: ['obs-1', 'obs-2', 'not-mine', 'missing'], add: [{ entity_type: 'action', entity_id: 'mae-action' }],
    } });
    const reply = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(reply.results.map((r) => r.result.split(':')[0]), ['updated', 'no change', 'not changed', 'not found in your organizations']);
    assert.deepStrictEqual(invocations.map((i) => i.event.pathParameters.id), ['obs-1', 'not-mine']);
    const first = invocations[0].event;
    assert.strictEqual(first.httpMethod, 'PUT');
    assert.strictEqual(first.requestContext.authorizer.cognito_user_id, 'cognito-1');
    assert.deepStrictEqual(JSON.parse(first.body).links, [{ entity_type: 'tool', entity_id: 'tool-1' }, { entity_type: 'action', entity_id: 'mae-action' }]);
    assert.match(reply.results[2].result, /permission/);
  });

  test('removes a link and keeps the rest', async () => {
    rows = data;
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_observation_links', arguments: {
      observation_ids: ['obs-1'], remove: [{ entity_type: 'tool', entity_id: 'tool-1' }],
    } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body).links, []);
  });

  test('a link target outside the caller orgs stops everything', async () => {
    rows = (sql) => (sql.includes('FROM actions') ? [] : data(sql));
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_observation_links', arguments: {
      observation_ids: ['obs-1'], add: [{ entity_type: 'tool', entity_id: 'other-org-tool' }],
    } });
    assert.strictEqual(result.isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('search_claims asset_id', () => {
  test('a System covers everything it is made of, from while each was part of it, in both modes', async () => {
    const client = await connect(['org-a']);
    await client.callTool({ name: 'search_claims', arguments: { date_from: '2026-10-01', asset_id: 'goats-1' } });
    assert.match(queries[0].sql, /WITH RECURSIVE members/);
    assert.match(queries[0].sql, /SELECT \$5::text, '-infinity'/);
    assert.match(queries[0].sql, /s\.captured_at BETWEEN mb\.from_at AND mb\.to_at/);
    assert.strictEqual(queries[0].params[4], 'goats-1');
    queries = [];
    await client.callTool({ name: 'search_claims', arguments: { date_from: '2026-10-01' } });
    assert.strictEqual(queries[0].params[4], null);
  });

  test('observations without a claim are found by their own text and shown with it', async () => {
    rows = [
      { similarity: 0.61, state_id: 'o-1', claim_text: null, text_start: 'She mated with our new buck.', captured_at: '2026-09-19T02:00:00Z', has_photos: false },
      { similarity: 0.55, state_id: 'o-2', claim_text: 'Doe showed signs of heat', text_start: 'restless', captured_at: '2026-10-01T02:00:00Z', has_photos: true },
    ];
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'search_claims', arguments: { query: 'goat in heat', asset_id: 'goats-1' } })).content[0].text);
    assert.strictEqual(reply[0].text, 'She mated with our new buck.');
    assert.strictEqual('claim' in reply[0], false);
    assert.strictEqual(reply[1].claim, 'Doe showed signs of heat');
    assert.strictEqual('text' in reply[1], false);
    assert.match(queries[0].sql, /entity_type IN \('claim_perspective', 'state'\)/);
    assert.match(queries[0].sql, /NOT LIKE '\[%'/);
  });
});

describe('get_asset', () => {
  test('a tool: details, area, accountable person, actions, edits and recent observations as claims', async () => {
    rows = (sql) => {
      if (sql.includes('FROM tools t')) return [{
        type: 'tool', area: 'Tool Shed', accountable_person: 'Mae',
        fields: { name: 'Inverter', description: 'Growatt 5kW', serial_number: null, parent_structure_id: 'shed-1', created_at: '2026-01-01T00:00:00Z', image_url: 'photos/inv.jpg' },
      }];
      if (sql.includes('FROM state_links sl')) return [
        { observation_id: 'o-2', captured_at: '2026-11-02T00:00:00Z', captured_by: 'Mae', claim: 'Fan is loud', text_start: 'long note', has_photos: true, total: '12' },
        { observation_id: 'o-1', captured_at: '2026-11-01T00:00:00Z', captured_by: 'Mae', claim: null, text_start: 'Checked wiring', has_photos: false, total: '12' },
      ];
      if (sql.includes('FROM actions a')) return [{ action_id: 'a-1', title: 'Clean fan', status: 'in_progress', updated_at: '2026-11-03T00:00:00Z' }];
      if (sql.includes('FROM asset_history')) return [{ change_type: 'updated', field_changed: 'description', old_value: 'Growatt', new_value: 'Growatt 5kW', changed_at: '2026-11-03T00:00:00Z', changed_by: 'Mae' }];
      return [];
    };
    const client = await connect(['org-a', 'org-b']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'tool-1' } })).content[0].text);
    assert.deepStrictEqual(queries[0].params, ['tool-1', ['org-a', 'org-b']]);
    assert.strictEqual(reply.type, 'tool');
    assert.strictEqual(reply.description, 'Growatt 5kW');
    assert.strictEqual('serial_number' in reply, false);
    assert.strictEqual(reply.area, 'Tool Shed');
    assert.strictEqual(reply.area_id, 'shed-1');
    assert.strictEqual(reply.accountable_person, 'Mae');
    assert.match(reply.photo, /^https:\/\/.*\/photos\/inv\.jpg$/);
    assert.strictEqual(reply.actions[0].title, 'Clean fan');
    assert.strictEqual(reply.recent_edits[0].field_changed, 'description');
    assert.strictEqual(reply.observation_count, 12);
    assert.strictEqual(reply.recent_observations[0].claim, 'Fan is loud');
    assert.strictEqual('text_start' in reply.recent_observations[0], false);
    assert.strictEqual(reply.recent_observations[1].text_start, 'Checked wiring');
  });

  test('a tool shows who it is shared with', async () => {
    rows = (sql) => {
      if (sql.includes('FROM tools t')) return [{ type: 'tool', fields: { name: 'Fruit Picker' } }];
      if (sql.includes('FROM states sh')) return [{ organization: 'Local Group', note: 'For the harvest', shared_at: '2026-11-03T00:00:00Z' }];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'tool-1' } })).content[0].text);
    const share = queries.find((q) => q.sql.includes('FROM states sh'));
    assert.deepStrictEqual(share.params, [['org-a'], 'tool-1']);
    assert.match(share.sql, /'ends'/);
    assert.strictEqual(reply.shared_with[0].organization, 'Local Group');
    assert.strictEqual(reply.shared_with[0].note, 'For the harvest');
  });

  test('an asset that is not shared has no shared_with', async () => {
    rows = (sql) => (sql.includes('FROM tools t') ? [{ type: 'tool', fields: { name: 'Axe' } }] : []);
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'tool-2' } })).content[0].text);
    assert.strictEqual('shared_with' in reply, false);
  });

  test('a part shows quantities and recent stock changes', async () => {
    rows = (sql) => {
      if (sql.includes('FROM tools t')) return [{ type: 'part', fields: { name: 'Steel Wool', current_quantity: 3, minimum_quantity: 5, unit: 'kg', legacy_storage_vicinity: 'Shed' } }];
      if (sql.includes('FROM parts_history')) return [{ quantity_change: '-2.000', new_quantity: '3.000', change_reason: 'Used', changed_at: '2026-11-03T00:00:00Z', changed_by: 'Mae' }];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'part-1' } })).content[0].text);
    assert.strictEqual(reply.current_quantity, 3);
    assert.strictEqual(reply.storage_vicinity, 'Shed');
    assert.deepStrictEqual(reply.recent_stock_changes[0].quantity_change, -2);
    assert.strictEqual(reply.observation_count, 0);
    assert.strictEqual(queries.some((q) => q.sql.includes('FROM actions a')), false);
  });

  test('a part lists its metrics', async () => {
    rows = (sql) => {
      if (sql.includes('FROM tools t')) return [{ type: 'part', fields: { name: 'Darag Chicken' } }];
      if (sql.includes('FROM metrics')) return [{ metric_id: 'metric-eggs', entity_type: 'part', entity_id: 'part-1', tool_id: null, name: 'Eggs collected', unit: 'count', value_type: 'number', min_value: 0, max_value: null }];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'part-1' } })).content[0].text);
    assert.deepStrictEqual(reply.metrics, [{ metric_id: 'metric-eggs', name: 'Eggs collected', unit: 'count', value_type: 'number', min_value: 0, max_value: null }]);
  });

  test('an asset outside the caller orgs is not found', async () => {
    rows = [];
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'get_asset', arguments: { asset_id: 'x' } });
    assert.strictEqual(result.isError, true);
  });
});

describe('create_organization', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const role = (r) => (sql) => (sql.includes('SELECT role') && r ? [{ role: r }] : []);

  test('the first call creates nothing even when no similar name exists; create_anyway creates', async () => {
    rows = role('contributor');
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const first = await client.callTool({ name: 'create_organization', arguments: { name: 'Prince' } });
    assert.strictEqual(first.isError, undefined);
    assert.strictEqual(JSON.parse(first.content[0].text).created, false);
    assert.deepStrictEqual(invocations.map((i) => i.event.httpMethod), ['GET']);
    const result = await client.callTool({ name: 'create_organization', arguments: { name: 'Prince', create_anyway: true } });
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { created: true, organization_id: 'org-new', name: 'Prince' });
    assert.deepStrictEqual(invocations.map((i) => i.event.httpMethod), ['GET', 'POST']);
    assert.deepStrictEqual(JSON.parse(invocations[1].event.body), { name: 'Prince', seed_member: false });
  });

  test('similar names come back and nothing is created until create_anyway', async () => {
    rows = role('admin');
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const first = await client.callTool({ name: 'create_organization', arguments: { name: 'Prince Sand' } });
    assert.strictEqual(JSON.parse(first.content[0].text).created, false);
    assert.strictEqual(invocations.length, 1);
    const second = await client.callTool({ name: 'create_organization', arguments: { name: 'Prince Sand', create_anyway: true } });
    assert.strictEqual(JSON.parse(second.content[0].text).created, true);
    assert.strictEqual(invocations[1].event.httpMethod, 'POST');
  });

  test('refused for a viewer and for a read-only connection', async () => {
    rows = role('viewer');
    const viewer = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.strictEqual((await viewer.callTool({ name: 'create_organization', arguments: { name: 'Prince' } })).isError, true);
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'create_organization', arguments: { name: 'Prince' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('add_organization_member', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const person = { organization_id: 'org-a', user_id: 'u-1', cognito_user_id: 'c-1', full_name: 'Stefan', email: 'stefan@x.com', favorite_color: 'green', is_active: true };
  const db = ({ superadmin = true, org = { id: 'org-new', name: 'Capiz' }, members = [] } = {}) => (sql) =>
    sql.includes('COUNT(*)') ? [{ n: superadmin ? 2 : 1 }]
    : sql.includes('FROM organizations') ? (org ? [org] : [])
    : sql.includes('FROM organization_members WHERE lower(email)') ? members : [];
  const call = (client, args = {}) => client.callTool({ name: 'add_organization_member', arguments: { organization_id: 'org-new', email: 'Stefan@x.com', role: 'admin', ...args } });
  const inserts = () => queries.filter((q) => q.sql.includes('INSERT INTO organization_members'));

  test('adds an existing person with their name and ids copied from another membership', async () => {
    rows = db({ members: [person] });
    const client = await connect(['org-a', 'org-b'], 'Stefan', writer);
    const out = JSON.parse((await call(client)).content[0].text);
    assert.strictEqual(out.added, true);
    assert.deepStrictEqual(inserts()[0].params, ['org-new', 'u-1', 'c-1', 'admin', 'Stefan', 'stefan@x.com', 'green']);
    assert.strictEqual(invocations.length, 0);
  });

  test('invites someone with no account', async () => {
    rows = db();
    const client = await connect(['org-a', 'org-b'], 'Stefan', writer);
    const out = JSON.parse((await call(client, { email: 'new@x.com' })).content[0].text);
    assert.deepStrictEqual([out.added, out.invited, out.activation_email_sent], [true, true, true]);
    assert.strictEqual(inserts().length, 0);
    assert.strictEqual(invocations[0].functionName, 'cwf-organization-lambda');
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { email: 'new@x.com', organizationId: 'org-new', organizationName: 'Capiz', role: 'admin' });
  });

  test('changes nothing for someone already a member', async () => {
    rows = db({ members: [person, { ...person, organization_id: 'org-new' }] });
    const client = await connect(['org-a', 'org-b'], 'Stefan', writer);
    assert.strictEqual(JSON.parse((await call(client)).content[0].text).added, false);
    assert.strictEqual(inserts().length, 0);
  });

  test('refused for a non-superadmin, a read-only connection and an unknown organization', async () => {
    rows = db({ superadmin: false });
    assert.strictEqual((await call(await connect(['org-a'], 'Stefan', writer))).isError, true);
    rows = db();
    assert.strictEqual((await call(await connect(['org-a'], 'Stefan', { cognitoUserId: 'cognito-1' }))).isError, true);
    rows = db({ org: null });
    assert.strictEqual((await call(await connect(['org-a'], 'Stefan', writer))).isError, true);
    assert.strictEqual(inserts().length + invocations.length, 0);
  });
});

describe('list_organization_members and set_organization_member', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const db = ({ superadmin = true, member, admins = 2 } = {}) => (sql) =>
    sql.includes('COUNT(*) AS n FROM organization_members WHERE cognito_user_id') ? [{ n: superadmin ? 2 : 1 }]
    : sql.includes("role = 'admin' AND is_active = true") ? [{ n: admins }]
    : sql.includes('lower(email) = lower($2)') && sql.startsWith('\n            SELECT') ? []
    : sql.includes('SELECT cognito_user_id') ? (member ? [member] : [])
    : sql.includes('SELECT full_name, email') ? [{ full_name: 'Maria', email: 'm@x.com', role: 'viewer', is_active: false }] : [];
  const set = (client, args = {}) => client.callTool({ name: 'set_organization_member', arguments: { organization_id: 'org-new', email: 'm@x.com', ...args } });
  const updates = () => queries.filter((q) => q.sql.includes('UPDATE organization_members'));
  const maria = { cognito_user_id: 'c-2', role: 'viewer', is_active: true };

  test('lists members of any organization for a superadmin only', async () => {
    rows = db();
    const out = JSON.parse((await (await connect(['org-a'], 'S', writer)).callTool({ name: 'list_organization_members', arguments: { organization_id: 'org-new' } })).content[0].text);
    assert.strictEqual(out.members[0].email, 'm@x.com');
    rows = db({ superadmin: false });
    assert.strictEqual((await (await connect(['org-a'], 'S', writer)).callTool({ name: 'list_organization_members', arguments: { organization_id: 'org-new' } })).isError, true);
  });

  test('lists organizations for a superadmin only, narrowed by name', async () => {
    rows = (sql) => sql.includes('COUNT(*) AS n FROM organization_members WHERE cognito_user_id') ? [{ n: 2 }] : sql.includes('FROM organizations') ? [{ id: 'org-new', name: 'Capiz' }] : [];
    const out = JSON.parse((await (await connect(['org-a'], 'S', writer)).callTool({ name: 'list_organizations', arguments: { name: 'Cap' } })).content[0].text);
    assert.deepStrictEqual(out.organizations, [{ id: 'org-new', name: 'Capiz' }]);
    assert.deepStrictEqual(queries.at(-1).params, ['Cap']);
    rows = db({ superadmin: false });
    assert.strictEqual((await (await connect(['org-a'], 'S', writer)).callTool({ name: 'list_organizations', arguments: {} })).isError, true);
  });

  test('changes the role and reactivates', async () => {
    rows = db({ member: { ...maria, is_active: false } });
    const out = JSON.parse((await set(await connect(['org-a'], 'S', writer), { role: 'contributor', is_active: true })).content[0].text);
    assert.deepStrictEqual([out.role, out.is_active, out.changed], ['contributor', true, true]);
    assert.deepStrictEqual(updates()[0].params, ['org-new', 'm@x.com', 'contributor', true]);
  });

  test('refuses deactivating yourself, the last admin, an unknown person and a read-only connection', async () => {
    const client = await connect(['org-a'], 'S', writer);
    rows = db({ member: { ...maria, cognito_user_id: 'cognito-1' } });
    assert.strictEqual((await set(client, { is_active: false })).isError, true);
    rows = db({ member: { ...maria, role: 'admin' }, admins: 1 });
    assert.strictEqual((await set(client, { role: 'viewer' })).isError, true);
    rows = db({ member: undefined });
    assert.strictEqual((await set(client, { role: 'viewer' })).isError, true);
    rows = db({ member: maria });
    assert.strictEqual((await set(await connect(['org-a'], 'S', { cognitoUserId: 'cognito-1' }), { role: 'admin' })).isError, true);
    assert.strictEqual(updates().length, 0);
  });
});

describe('a vendor\'s parts', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const role = (r) => (sql) => (sql.includes('SELECT role') && r ? [{ role: r }] : []);

  test('create_asset adds a sellable part to the vendor organization, with no stock fields', async () => {
    rows = role('contributor');
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_asset', arguments: {
      type: 'part', name: 'Screened sand', unit: 'm3', cost_per_unit: 1800, description: 'Pit sand, per cubic meter', vendor_organization_id: 'org-prince',
    } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-core-lambda');
    assert.strictEqual(event.path, '/api/parts');
    assert.strictEqual(event.headers['X-Organization-Id'], undefined);
    assert.deepStrictEqual(JSON.parse(event.body), {
      name: 'Screened sand', unit: 'm3', cost_per_unit: 1800, description: 'Pit sand, per cubic meter', sellable: true, vendor_organization_id: 'org-prince',
    });
    assert.deepStrictEqual(queries.find((q) => q.sql.includes('SELECT role')).params, ['cognito-1', 'org-a']);
    assert.strictEqual(JSON.parse(result.content[0].text).vendor_organization_id, 'org-prince');
  });

  test('refused, with nothing created: a tool, stock fields, a viewer', async () => {
    const attempts = [
      [role('contributor'), { type: 'tool', name: 'Drill', vendor_organization_id: 'org-prince' }],
      [role('contributor'), { type: 'part', name: 'Sand', current_quantity: 3, vendor_organization_id: 'org-prince' }],
      [role('contributor'), { type: 'part', name: 'Sand', area_id: 'shed-1', vendor_organization_id: 'org-prince' }],
      [role('viewer'), { type: 'part', name: 'Sand', vendor_organization_id: 'org-prince' }],
    ];
    for (const [r, args] of attempts) {
      rows = r;
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      assert.strictEqual((await client.callTool({ name: 'create_asset', arguments: args })).isError, true, JSON.stringify(args));
    }
    assert.strictEqual(invocations.length, 0);
  });

  test('search_vendor_parts lists the vendor parts the caller\'s orgs added, with the listed price', async () => {
    rows = [{ id: 'part-1', name: 'Screened sand', description: null, unit: 'm3', cost_per_unit: '1800.00', vendor_organization_id: 'org-prince', vendor_name: 'Prince' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton');
    const result = await client.callTool({ name: 'search_vendor_parts', arguments: { vendor_organization_id: 'org-prince' } });
    assert.deepStrictEqual(queries[0].params.slice(0, 3), [['org-a', 'org-b'], 'org-prince', null]);
    assert.match(queries[0].sql, /created_by_organization_id = ANY/);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), [{
      part_id: 'part-1', name: 'Screened sand', unit: 'm3', listed_price_php: 1800, vendor: { organization_id: 'org-prince', name: 'Prince' },
    }]);
    assert.strictEqual((await client.callTool({ name: 'search_vendor_parts', arguments: {} })).isError, true);
  });

  test('purchases carry the part they were matched to, and search_prices shows it', async () => {
    rows = [{ id: 'fr-1', organization_id: 'org-a' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'set_financial_record_purchases', arguments: {
      financial_record_id: 'fr-1', purchases: [{ purchase_text: 'buhangin', quantity: 2, unit: 'cu.m', amount_php: 3600, part_id: 'part-1' }],
    } });
    assert.strictEqual(JSON.parse(invocations[0].event.body).purchases[0].part_id, 'part-1');
    assert.deepStrictEqual(JSON.parse(result.content[0].text).purchases[0].part, { part_id: 'part-1', name: 'Fine sand' });
  });
});

describe('create_asset and update_asset', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('update_asset concluded sets the status; it is refused for a part', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    rows = db('contributor', { asset: { type: 'tool', id: 'tool-1', organization_id: 'org-a' } });
    const result = await client.callTool({ name: 'update_asset', arguments: { asset_id: 'tool-1', concluded: true } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { status: 'concluded' });
    await client.callTool({ name: 'update_asset', arguments: { asset_id: 'tool-1', concluded: false } });
    assert.deepStrictEqual(JSON.parse(invocations[1].event.body), { status: 'available' });
    rows = db('contributor', { asset: { type: 'part', id: 'part-1', organization_id: 'org-a' } });
    const refused = await client.callTool({ name: 'update_asset', arguments: { asset_id: 'part-1', concluded: true } });
    assert.strictEqual(refused.isError, true);
    assert.strictEqual(invocations.length, 2);
  });
  const db = (role, extra = {}) => (sql) => {
    if (sql.includes('SELECT role')) return role ? [{ role }] : [];
    if (sql.includes('category = ANY')) return extra.area ? [{ id: extra.area }] : [];
    if (sql.includes('user_id IS NOT NULL')) return [{ user_id: 'user-mae', full_name: 'Mae Santos' }];
    if (sql.includes('UNION ALL')) return extra.asset ? [extra.asset] : [];
    return [];
  };

  test('creates a part in the primary org with its area and accountable person', async () => {
    rows = db('admin', { area: 'shed-1' });
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_asset', arguments: {
      type: 'part', name: 'Steel Wool', current_quantity: 4, unit: 'kg', area_id: 'shed-1', accountable_person: 'Mae',
    } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-core-lambda');
    assert.strictEqual(event.httpMethod, 'POST');
    assert.strictEqual(event.path, '/api/parts');
    assert.strictEqual(event.headers['X-Organization-Id'], undefined);
    assert.deepStrictEqual(JSON.parse(event.body), {
      name: 'Steel Wool', unit: 'kg', parent_structure_id: 'shed-1', accountable_person_id: 'user-mae', current_quantity: 4,
    });
    assert.deepStrictEqual(queries.find((q) => q.sql.includes('SELECT role')).params, ['cognito-1', 'org-a']);
  });

  test('refused, with nothing created: wrong-type fields, not an area, a contributor choosing who is accountable, a viewer, read-only', async () => {
    const attempts = [
      [db('admin'), { type: 'tool', name: 'Drill', unit: 'kg' }],
      [db('admin'), { type: 'part', name: 'Wool', serial_number: 'X1' }],
      [db('admin'), { type: 'tool', name: 'Drill', current_quantity: 1 }],
      [db('admin'), { type: 'tool', name: 'Drill', area_id: 'not-an-area' }],
      [db('contributor'), { type: 'tool', name: 'Drill', accountable_person: 'Mae' }],
      [db('viewer'), { type: 'tool', name: 'Drill' }],
    ];
    for (const [r, args] of attempts) {
      rows = r;
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      assert.strictEqual((await client.callTool({ name: 'create_asset', arguments: args })).isError, true, JSON.stringify(args));
    }
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'create_asset', arguments: { type: 'tool', name: 'Drill' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('update sends only the fields given, null clearing, in the asset org', async () => {
    rows = db('contributor', { asset: { type: 'tool', id: 'tool-1', organization_id: 'org-b' } });
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_asset', arguments: { asset_id: 'tool-1', description: 'Growatt 5kW', area_id: null } });
    assert.strictEqual(result.isError, undefined);
    const [{ event }] = invocations;
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.path, '/api/tools/tool-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { description: 'Growatt 5kW', parent_structure_id: null });
    assert.deepStrictEqual(JSON.parse(result.content[0].text).changed, ['description', 'area_id']);
  });

  test('remove_asset sets a tool to removed in its org; refused for a part, a non-admin, or an unknown asset', async () => {
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    rows = db('admin', { asset: { type: 'tool', id: 'tool-1', organization_id: 'org-b', name: 'Wrench', serial_number: 'SF071925WR01' } });
    const result = await client.callTool({ name: 'remove_asset', arguments: { asset_id: 'tool-1' } });
    assert.strictEqual(result.isError, undefined);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-core-lambda');
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.path, '/api/tools/tool-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { status: 'removed' });
    assert.strictEqual(JSON.parse(result.content[0].text).removed, true);
    rows = db('admin', { asset: { type: 'part', id: 'part-1', organization_id: 'org-a', name: 'Nylon' } });
    assert.strictEqual((await client.callTool({ name: 'remove_asset', arguments: { asset_id: 'part-1' } })).isError, true);
    rows = db('contributor', { asset: { type: 'tool', id: 'tool-1', organization_id: 'org-a', name: 'Wrench' } });
    assert.match((await client.callTool({ name: 'remove_asset', arguments: { asset_id: 'tool-1' } })).content[0].text, /Only admins/);
    rows = db('admin');
    assert.strictEqual((await client.callTool({ name: 'remove_asset', arguments: { asset_id: 'nope' } })).isError, true);
    assert.strictEqual(invocations.length, 1);
  });

  describe('delete_part and delete_parts', () => {
    const part = (id, history = 0, orders = 0, purchases = 0) => ({ id, organization_id: 'org-a', name: `Part ${id}`, history_count: String(history), order_count: String(orders), purchase_count: String(purchases) });
    const partsDb = (role, parts, admins = 2) => (sql) => {
      if (sql.includes('FROM parts p')) return parts;
      if (sql.includes('COUNT(*) AS n')) return [{ n: String(admins) }];
      if (sql.includes('SELECT role')) return [{ role }];
      return [];
    };
    const removals = () => queries.filter((q) => q.sql.includes('SET removed_at = COALESCE'));

    test('a part without history is deleted at once, through the core service in its org', async () => {
      rows = partsDb('admin', [part('part-1')], 1);
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      const result = await client.callTool({ name: 'delete_part', arguments: { part_id: 'part-1' } });
      assert.strictEqual(result.isError, undefined);
      const [{ functionName, event }] = invocations;
      assert.strictEqual(functionName, 'cwf-core-lambda');
      assert.strictEqual(event.httpMethod, 'DELETE');
      assert.strictEqual(event.path, '/api/parts/part-1');
      assert.strictEqual(event.headers['X-Organization-Id'], 'org-a');
      assert.strictEqual(JSON.parse(result.content[0].text).deleted, true);
      assert.strictEqual(removals().length, 0);
    });

    test('a part with stock changes, orders or purchases is removed without confirm, not deleted; non-admins and unknown parts are refused', async () => {
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      for (const p of [part('part-1', 3), part('part-1', 0, 1), part('part-1', 0, 0, 2)]) {
        queries.length = 0;
        rows = partsDb('admin', [p], 1);
        const out = JSON.parse((await client.callTool({ name: 'delete_part', arguments: { part_id: 'part-1' } })).content[0].text);
        assert.strictEqual(out.removed, true);
        assert.strictEqual(out.deleted, false);
        assert.match(out.note, /restore/i);
        assert.deepStrictEqual(removals().map((q) => q.params), [['part-1']]);
      }
      assert.strictEqual(invocations.length, 0);
      rows = partsDb('contributor', [part('part-2')], 1);
      assert.match((await client.callTool({ name: 'delete_part', arguments: { part_id: 'part-2' } })).content[0].text, /Only admins/);
      rows = partsDb('admin', [], 1);
      assert.strictEqual((await client.callTool({ name: 'delete_part', arguments: { part_id: 'nope' } })).isError, true);
      assert.strictEqual(invocations.length, 0);
    });

    test('a superadmin deletes in an org they are not a member of; others only in their own', async () => {
      const elsewhere = { ...part('part-9'), organization_id: 'org-z' };
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      rows = partsDb('admin', [elsewhere], 2);
      await client.callTool({ name: 'delete_part', arguments: { part_id: 'part-9' } });
      assert.strictEqual(invocations[0].event.headers['X-Organization-Id'], 'org-z');
      assert.strictEqual(queries.find((q) => q.sql.includes('FROM parts p')).params[1], null);
      queries.length = 0;
      rows = partsDb('admin', [], 1);
      await client.callTool({ name: 'delete_part', arguments: { part_id: 'part-9' } });
      assert.deepStrictEqual(queries.find((q) => q.sql.includes('FROM parts p')).params[1], ['org-a']);
      assert.strictEqual(invocations.length, 1);
    });

    test('the batch is superadmin only, needs no confirm, and reports each part as deleted or removed', async () => {
      const client = await connect(['org-a'], 'Stefan Hamilton', writer);
      rows = partsDb('admin', [part('part-1')], 1);
      const refused = await client.callTool({ name: 'delete_parts', arguments: { part_ids: ['part-1'] } });
      assert.match(refused.content[0].text, /superadmin/);
      rows = partsDb('admin', [part('part-1'), part('part-2', 2)]);
      const done = JSON.parse((await client.callTool({ name: 'delete_parts', arguments: { part_ids: ['part-1', 'part-2', 'gone'] } })).content[0].text);
      assert.deepStrictEqual(done.results.map((r) => [r.deleted, r.removed]), [[true, undefined], [false, true]]);
      assert.deepStrictEqual(done.not_found, ['gone']);
      assert.strictEqual(invocations.length, 1);
      assert.deepStrictEqual(removals().map((q) => q.params), [['part-2']]);
    });
  });

  test('update_asset removed: false restores a removed part; true or a tool is refused', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    rows = db('admin', { asset: { type: 'part', id: 'part-1', organization_id: 'org-a', name: 'Nylon' } });
    const result = await client.callTool({ name: 'update_asset', arguments: { asset_id: 'part-1', removed: false } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(queries.filter((q) => q.sql.includes('SET removed_at = NULL')).map((q) => q.params), [['part-1']]);
    assert.strictEqual(invocations.length, 0);
    assert.deepStrictEqual(JSON.parse(result.content[0].text).changed, ['restored']);
    assert.strictEqual((await client.callTool({ name: 'update_asset', arguments: { asset_id: 'part-1', removed: true } })).isError, true);
    rows = db('admin', { asset: { type: 'tool', id: 'tool-1', organization_id: 'org-a', name: 'Wrench' } });
    assert.strictEqual((await client.callTool({ name: 'update_asset', arguments: { asset_id: 'tool-1', removed: false } })).isError, true);
  });

  test('nothing to change, or an asset outside the caller orgs, changes nothing', async () => {
    rows = db('admin');
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.strictEqual((await client.callTool({ name: 'update_asset', arguments: { asset_id: 'tool-1' } })).isError, true);
    assert.strictEqual((await client.callTool({ name: 'update_asset', arguments: { asset_id: 'x', name: 'New' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('Systems', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('get_asset shows current and former Systems and components with dates, and rolls up their observations', async () => {
    rows = (sql) => {
      if (sql.includes('FROM tools t')) return [{ type: 'tool', fields: { name: 'Solar System', category: 'System' } }];
      if (sql.includes("p.entity_type = 'part_of' AND p.entity_id::text = $1")) return [
        { asset_id: 'inv-0', type: 'tool', name: 'Old Inverter', since: '2025-01-01T00:00:00Z', until: '2026-10-01T00:00:00Z' },
        { asset_id: 'inv-1', type: 'tool', name: 'Hybrid Inverter', since: '2026-10-01T00:00:00Z', until: null },
      ];
      if (sql.includes("m.entity_id::text = $1")) return [{ asset_id: 'elec-1', name: 'Electrical System', since: '2025-01-01T00:00:00Z', until: null }];
      if (sql.includes('WITH RECURSIVE members')) return [
        { observation_id: 'o-1', captured_at: '2026-09-02T00:00:00Z', captured_by: 'Mae', claim: 'Panel voltage at night', from_components: ['Old Inverter (former component)'], has_photos: false, total: '3' },
      ];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'solar-1' } })).content[0].text);
    assert.deepStrictEqual(reply.part_of.map((p) => p.name), ['Electrical System']);
    assert.strictEqual('formerly_part_of' in reply, false);
    assert.deepStrictEqual(reply.components.map((c) => [c.name, 'until' in c]), [['Hybrid Inverter', false]]);
    assert.strictEqual(reply.former_components[0].name, 'Old Inverter');
    assert.match(reply.former_components[0].until, /Oct 1, 2026/);
    assert.deepStrictEqual(reply.recent_observations[0].from_components, ['Old Inverter (former component)']);
    assert.strictEqual(reply.observation_count, 3);
    // Observations count only while each component was part of it.
    const rollup = queries.find((q) => q.sql.includes('WITH RECURSIVE members')).sql;
    assert.match(rollup, /s\.captured_at BETWEEN mb\.from_at AND mb\.to_at/);
    assert.match(rollup, /e\.entity_type = 'ends'/);
  });

  const linkDb = ({ category = 'System', above = ['solar-1'], current = [], only } = {}) => (sql) => {
    if (sql.includes('SELECT id::text AS id, name, category FROM tools')) return [{ id: 'solar-1', name: 'Solar System', category }];
    if (sql.includes('UNION ALL')) return [
      { type: 'tool', id: 'inv-1', name: 'Hybrid Inverter' },
      { type: 'part', id: 'bat-1', name: 'Battery' },
      { type: 'tool', id: 'elec-1', name: 'Electrical System' },
    ].filter((m) => !only || only.includes(m.id));
    if (sql.includes('WITH RECURSIVE up')) return above.map((id) => ({ id }));
    if (sql.includes("p.entity_type = 'part_of' AND p.entity_id::text = $1")) return current.map((member_id) => ({
      member_id, observation_id: `join-${member_id}`, organization_id: 'org-a', captured_at: '2026-01-01T00:00:00+08:00',
    }));
    return [];
  };

  test('link_assets records an observation per new component, linked to it and part_of the System', async () => {
    rows = linkDb({ above: ['solar-1', 'elec-1'], current: ['bat-1'] });
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'link_assets', arguments: {
      system_id: 'solar-1', member_ids: ['inv-1', 'bat-1', 'elec-1'], note: 'Installed 2025.',
    } })).content[0].text);
    assert.deepStrictEqual(reply.results.map((r) => r.result.split(':')[0]), ['linked', 'already part of it', 'not linked']);
    assert.strictEqual(invocations.length, 1);
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-states-lambda');
    assert.deepStrictEqual(JSON.parse(event.body), {
      state_text: 'Hybrid Inverter is part of Solar System. Installed 2025.',
      photos: [],
      links: [{ entity_type: 'tool', entity_id: 'inv-1' }, { entity_type: 'part_of', entity_id: 'solar-1' }],
    });
  });

  test('link_assets backdates new components, and re-dates ones already in it', async () => {
    rows = linkDb({ above: ['solar-1'], current: ['bat-1'], only: ['inv-1', 'bat-1'] });
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'link_assets', arguments: {
      system_id: 'solar-1', member_ids: ['inv-1', 'bat-1'], since: '2025-03-15',
    } })).content[0].text);
    assert.deepStrictEqual(reply.results.map((r) => r.result), ['linked, since 2025-03-15', 'already part of it; now since 2025-03-15']);
    const [created, redated] = invocations;
    assert.strictEqual(JSON.parse(created.event.body).captured_at, '2025-03-15T00:00:00+08:00');
    assert.strictEqual(redated.event.httpMethod, 'PUT');
    assert.strictEqual(redated.event.path, '/api/states/join-bat-1');
    assert.deepStrictEqual(JSON.parse(redated.event.body), { captured_at: '2025-03-15T00:00:00+08:00' });
  });

  test('link_assets leaves a component alone when it already joined that day, and refuses a future date', async () => {
    rows = linkDb({ above: ['solar-1'], current: ['bat-1'], only: ['bat-1'] });
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'link_assets', arguments: { system_id: 'solar-1', member_ids: ['bat-1'], since: '2026-01-01' } })).content[0].text);
    assert.deepStrictEqual(reply.results.map((r) => r.result), ['already part of it']);
    assert.strictEqual((await client.callTool({ name: 'link_assets', arguments: { system_id: 'solar-1', member_ids: ['inv-1'], since: '2999-01-01' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('link_assets refuses an asset that is not a System, or components not found', async () => {
    rows = linkDb({ category: 'Infrastructure' });
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.match((await client.callTool({ name: 'link_assets', arguments: { system_id: 'solar-1', member_ids: ['inv-1'] } })).content[0].text, /not a System/);
    rows = linkDb();
    assert.strictEqual((await client.callTool({ name: 'link_assets', arguments: { system_id: 'solar-1', member_ids: ['nope'] } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('unlink_assets backdates the end to the close of that day, but not before it joined', async () => {
    rows = [
      { observation_id: 'o-9', captured_at: '2025-03-15T00:00:00+08:00', type: 'tool', member_id: 'goat-1', name: 'Nanny', system: 'Goats' },
      { observation_id: 'o-8', captured_at: '2025-06-01T00:00:00+08:00', type: 'tool', member_id: 'goat-2', name: 'Billy', system: 'Goats' },
    ];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'unlink_assets', arguments: {
      system_id: 'goats-1', member_ids: ['goat-1', 'goat-2'], until: '2025-05-01', reason: 'Sold',
    } })).content[0].text);
    assert.deepStrictEqual(reply.results.map((r) => r.result.split(':')[0]), ['taken out', 'not taken out']);
    assert.strictEqual(invocations.length, 1);
    assert.strictEqual(JSON.parse(invocations[0].event.body).captured_at, '2025-05-01T23:59:59+08:00');
    assert.strictEqual((await client.callTool({ name: 'unlink_assets', arguments: { system_id: 'goats-1', member_ids: ['goat-1'], until: '2999-01-01' } })).isError, true);
  });

  test('unlink_assets ends the current membership with an observation on the component, deleting nothing', async () => {
    rows = [{ observation_id: 'o-9', type: 'tool', member_id: 'inv-0', name: 'Old Inverter', system: 'Solar System' }];
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'unlink_assets', arguments: {
      system_id: 'solar-1', member_ids: ['inv-0', 'bat-1'], reason: 'It showed panel voltage at night.',
    } })).content[0].text);
    assert.deepStrictEqual(reply.results.map((r) => r.result), ['taken out', 'is not part of it']);
    assert.match(queries[0].sql, /NOT EXISTS \(SELECT 1 FROM state_links e WHERE e\.entity_type = 'ends'/);
    const [{ event }] = invocations;
    assert.strictEqual(event.httpMethod, 'POST');
    assert.deepStrictEqual(JSON.parse(event.body), {
      state_text: 'Old Inverter removed from Solar System. It showed panel voltage at night.',
      photos: [],
      links: [{ entity_type: 'tool', entity_id: 'inv-0' }, { entity_type: 'ends', entity_id: 'o-9' }],
    });
  });
});

describe('experiences', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('create_experience from_action_id builds the legs from the existing state and later observations, open or closed; refused without one', async () => {
    const fromDb = (status, observations) => (sql) => {
      if (sql.includes('FROM actions a')) return [{ id: 'a-1', status, asset_id: null }];
      if (sql.includes('AS is_existing_state')) return observations;
      if (sql.includes('FROM states WHERE')) return [{ id: 'o-1' }, { id: 'o-2' }, { id: 'o-3' }, { id: 'a-1' }];
      return [];
    };
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    rows = fromDb('completed', [
      { id: 'o-0', captured_at: '2026-10-01T00:00:00Z', is_existing_state: false },
      { id: 'o-1', captured_at: '2026-10-02T00:00:00Z', is_existing_state: true },
      { id: 'o-2', captured_at: '2026-10-09T00:00:00Z', is_existing_state: false },
      { id: 'o-3', captured_at: '2026-10-16T00:00:00Z', is_existing_state: false },
    ]);
    const result = await client.callTool({ name: 'create_experience', arguments: { from_action_id: 'a-1' } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), {
      initial_state_ids: ['o-1'], action_ids: ['a-1'], final_state_ids: ['o-2', 'o-3'],
    });
    rows = fromDb('not_started', [{ id: 'o-1', captured_at: '2026-10-02T00:00:00Z', is_existing_state: true }]);
    assert.strictEqual((await client.callTool({ name: 'create_experience', arguments: { from_action_id: 'a-1' } })).isError, undefined);
    assert.deepStrictEqual(JSON.parse(invocations[1].event.body), { initial_state_ids: ['o-1'], action_ids: ['a-1'], final_state_ids: [] });
    rows = fromDb('completed', [{ id: 'o-2', captured_at: '2026-10-09T00:00:00Z', is_existing_state: false }]);
    assert.strictEqual((await client.callTool({ name: 'create_experience', arguments: { from_action_id: 'a-1' } })).isError, true);
    assert.strictEqual(invocations.length, 2);
  });

  test('get_experience gives each action\'s existing_state_ids', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ id: 'x-2', type: null, asset_id: null, asset: null, created_at: '2026-11-01T00:00:00Z', metadata: {}, written_by: 'Stefan' }];
      if (sql.includes('FROM experience_components ec')) return [{ component_type: 'action', action_id: 'a-1', title: 'Crimp cogon', status: 'completed' }];
      if (sql.includes("es.entity_type = 'existing_state'")) return [{ action_id: 'a-1', observation_id: 'o-1' }];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_experience', arguments: { experience_id: 'x-2' } })).content[0].text);
    assert.deepStrictEqual(reply.actions[0].existing_state_ids, ['o-1']);
  });

  test('search_experiences filters by asset, components and date, with a label per component', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ experience_id: 'x-1', type: 'tool', asset_id: 'pond-1', asset: 'Azolla Pond', created_at: '2026-11-01T00:00:00Z', written_by: 'Mae', total: '4' }];
      if (sql.includes('FROM experience_components ec')) return [
        { experience_id: 'x-1', component_type: 'initial_state', label: 'Pond 30% covered' },
        { experience_id: 'x-1', component_type: 'action', label: 'Added ash' },
        { experience_id: 'x-1', component_type: 'final_state', label: 'Pond 80% covered' },
      ];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'search_experiences', arguments: {
      asset_id: 'pond-1', observation_ids: ['o-1'], date_from: '2026-10-01', date_to: '2026-11-07',
    } })).content[0].text);
    assert.deepStrictEqual(queries[0].params, [['org-a'], 'pond-1', ['o-1'], [], '2026-10-01', '2026-11-07', 10]);
    assert.strictEqual(reply.total, 4);
    assert.deepStrictEqual(reply.experiences[0].asset, { asset_id: 'pond-1', type: 'tool', name: 'Azolla Pond' });
    assert.deepStrictEqual(reply.experiences[0].actions, ['Added ash']);
    assert.deepStrictEqual(reply.experiences[0].final_states, ['Pond 80% covered']);
  });

  test('get_experience shows each leg in order, with readings and the person\'s rewrite of an action claim', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ id: 'x-1', type: 'tool', asset_id: 'pond-1', asset: 'Azolla Pond', created_at: '2026-11-01T00:00:00Z', metadata: { action_claim_edits: { 'a-1': 'Spread 2 kg of ash' } }, written_by: 'Mae' }];
      if (sql.includes('FROM experience_components ec')) return [
        { component_type: 'initial_state', observation_id: 'o-1', captured_at: '2026-10-01T00:00:00Z', text: 'Thin cover', observation_claim: 'Pond 30% covered', has_photos: true },
        { component_type: 'action', action_id: 'a-1', title: 'Add ash', status: 'completed', completed_at: '2026-10-02T00:00:00Z', action_type: 'treatment', action_claim: 'Added ash' },
        { component_type: 'final_state', observation_id: 'o-2', captured_at: '2026-10-20T00:00:00Z', text: 'Thick cover', observation_claim: null, has_photos: false },
      ];
      if (sql.includes('FROM metric_snapshots')) return [{ observation_id: 'o-2', name: 'Coverage', value: '80', unit: '%' }];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_experience', arguments: { experience_id: 'x-1' } })).content[0].text);
    assert.strictEqual(reply.initial_states[0].claim, 'Pond 30% covered');
    assert.strictEqual(reply.actions[0].claim, 'Added ash');
    assert.strictEqual(reply.actions[0].claim_as_rewritten_here, 'Spread 2 kg of ash');
    assert.deepStrictEqual(reply.final_states[0].readings, [{ name: 'Coverage', value: '80', unit: '%' }]);
    assert.strictEqual('claim' in reply.final_states[0], false);
    assert.strictEqual(reply.link, 'https://stargazer-farm.com/experiences/x-1');
    rows = [];
    assert.strictEqual((await client.callTool({ name: 'get_experience', arguments: { experience_id: 'nope' } })).isError, true);
  });

  test('create_experience writes it up through the experiences service on the asset', async () => {
    rows = (sql) => {
      if (sql.includes("SELECT 'tool' AS type")) return [{ type: 'tool', id: 'pond-1', name: 'Azolla Pond' }];
      if (sql.includes('FROM states WHERE')) return [{ id: 'o-1' }, { id: 'a-1' }];
      return [];
    };
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_experience', arguments: { asset_id: 'pond-1', initial_state_ids: ['o-1'], action_ids: ['a-1'] } });
    assert.strictEqual(JSON.parse(result.content[0].text).experience_id, 'new-experience');
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-experiences-lambda');
    assert.strictEqual(event.path, '/api/experiences');
    assert.deepStrictEqual(JSON.parse(event.body), { entity_type: 'tool', entity_id: 'pond-1', initial_state_ids: ['o-1'], action_ids: ['a-1'], final_state_ids: [] });
  });

  test('create_experience refuses observations or actions outside the caller orgs, and a read-only connection', async () => {
    rows = (sql) => (sql.includes("SELECT 'tool' AS type") ? [{ type: 'tool', id: 'pond-1', name: 'Azolla Pond' }] : []);
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.match((await client.callTool({ name: 'create_experience', arguments: { asset_id: 'pond-1', final_state_ids: ['o-9'] } })).content[0].text, /o-9/);
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'create_experience', arguments: { asset_id: 'pond-1' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('update_experience sends only the legs given and claim rewrites, in the experience org', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ id: 'x-1', organization_id: 'org-b', action_ids: ['a-1'] }];
      if (sql.includes('FROM states WHERE')) return [{ id: 'o-2' }];
      return [];
    };
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'update_experience', arguments: {
      experience_id: 'x-1', final_state_ids: ['o-2'], action_claim_rewrites: { 'a-1': 'Spread 2 kg of ash' },
    } })).content[0].text);
    assert.deepStrictEqual(reply.changed, ['final_state_ids', 'action_claim_rewrites']);
    const [{ event }] = invocations;
    assert.strictEqual(event.httpMethod, 'PUT');
    assert.strictEqual(event.path, '/api/experiences/x-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(event.body), { final_state_ids: ['o-2'], action_claim_edits: { 'a-1': 'Spread 2 kg of ash' } });
  });

  test('update_experience refuses a rewrite of an action not in it, or nothing to change', async () => {
    rows = (sql) => (sql.includes('FROM experiences e') ? [{ id: 'x-1', organization_id: 'org-a', action_ids: ['a-1'] }] : []);
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.match((await client.callTool({ name: 'update_experience', arguments: { experience_id: 'x-1', action_claim_rewrites: { 'a-9': 'x' } } })).content[0].text, /a-9/);
    assert.strictEqual((await client.callTool({ name: 'update_experience', arguments: { experience_id: 'x-1' } })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('delete_experience deletes through the experiences service in its org; unknown ones are refused', async () => {
    rows = [{ id: 'x-1', organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'delete_experience', arguments: { experience_id: 'x-1' } });
    const [{ event }] = invocations;
    assert.strictEqual(event.httpMethod, 'DELETE');
    assert.strictEqual(event.path, '/api/experiences/x-1');
    assert.strictEqual(event.headers['X-Organization-Id'], 'org-b');
    rows = [];
    assert.strictEqual((await client.callTool({ name: 'delete_experience', arguments: { experience_id: 'nope' } })).isError, true);
    assert.strictEqual(invocations.length, 1);
  });

  test('create_experience needs no asset, and takes photos picked from its actions', async () => {
    rows = (sql) => {
      if (sql.includes('FROM states WHERE')) return [{ id: 'o-1' }, { id: 'a-1' }];
      if (sql.includes('FROM state_links sl JOIN state_photos')) return [{ action_id: 'a-1', photo_url: 'photos/stake.jpg' }];
      return [];
    };
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'create_experience', arguments: {
      initial_state_ids: ['o-1'], action_ids: ['a-1'], action_photos: { 'a-1': ['photos/stake.jpg'] },
    } })).content[0].text);
    assert.strictEqual(reply.asset, null);
    assert.strictEqual(queries.some((q) => q.sql.includes("SELECT 'tool' AS type")), false);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), {
      initial_state_ids: ['o-1'], action_ids: ['a-1'], final_state_ids: [], action_photo_inclusions: { 'a-1': ['photos/stake.jpg'] },
    });
  });

  test('photos can only be picked from an action in the experience, from its own observations', async () => {
    rows = (sql) => {
      if (sql.includes('FROM states WHERE')) return [{ id: 'a-1' }];
      if (sql.includes('FROM state_links sl JOIN state_photos')) return [{ action_id: 'a-1', photo_url: 'photos/stake.jpg' }];
      return [];
    };
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    assert.match((await client.callTool({ name: 'create_experience', arguments: { action_ids: ['a-1'], action_photos: { 'a-1': ['photos/other.jpg'] } } })).content[0].text, /other\.jpg/);
    assert.match((await client.callTool({ name: 'create_experience', arguments: { action_ids: ['a-1'], action_photos: { 'a-2': [] } } })).content[0].text, /not in it: a-2/);
    assert.strictEqual(invocations.length, 0);
  });

  test('get_experience lists each action\'s photos and whether they are included; no asset is shown as null', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ id: 'x-2', type: null, asset_id: null, asset: null, created_at: '2026-11-01T00:00:00Z', metadata: { action_photo_inclusions: { 'a-1': ['photos/stake.jpg'] } }, written_by: 'Stefan' }];
      if (sql.includes('FROM experience_components ec')) return [{ component_type: 'action', action_id: 'a-1', title: 'Spread gypsum by the stake', status: 'completed' }];
      if (sql.includes("sl.entity_type = 'action' AND sl.entity_id::text = ANY")) return [
        { action_id: 'a-1', observation_id: 'o-5', photo_url: 'photos/stake.jpg', photo_description: 'Stake at row 3', taken_at: '2026-10-05T01:30:00Z', gps_latitude: '10.123456', gps_longitude: '123.654321' },
        { action_id: 'a-1', observation_id: 'o-5', photo_url: 'photos/bag.jpg', photo_description: null },
      ];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_experience', arguments: { experience_id: 'x-2' } })).content[0].text);
    assert.strictEqual(reply.asset, null);
    assert.deepStrictEqual(reply.actions[0].photos, [
      { observation_id: 'o-5', photo_url: 'photos/stake.jpg', description: 'Stake at row 3', taken_at_manila: 'Oct 5, 2026, 9:30 AM PHT', gps: '10.123456,123.654321', included: true },
      { observation_id: 'o-5', photo_url: 'photos/bag.jpg', included: false },
    ]);
  });

  test('get_experience lists the assets linked directly, once each, and the days it covers', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ id: 'x-3', type: 'tool', asset_id: 'field-c3', asset: 'Cogon patch C3', created_at: '2026-11-01T00:00:00Z', metadata: {}, written_by: 'Stefan' }];
      if (sql.includes('FROM experience_components ec')) return [
        { component_type: 'initial_state', observation_id: 'o-1', captured_at: '2026-10-02T02:00:00Z', text: 'Cogon thick' },
        { component_type: 'action', action_id: 'a-1', title: 'Crimp cogon', status: 'completed', completed_at: '2026-10-03T04:00:00Z' },
        { component_type: 'final_state', observation_id: 'o-3', captured_at: '2026-10-20T02:00:00Z', text: 'Roots soft' },
      ];
      if (sql.includes('FROM actions ac')) return [
        { how: 'action asset', type: 'tool', id: 'field-c3', name: 'Cogon patch C3' },
        { how: 'tool used by an action', type: 'tool', id: 'crimper-1', name: 'Roller crimper' },
        { how: 'observation', type: 'part', id: 'manure-1', name: 'Chicken manure' },
      ];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_experience', arguments: { experience_id: 'x-3' } })).content[0].text);
    assert.deepStrictEqual(reply.linked_assets, [
      { asset_id: 'field-c3', type: 'tool', name: 'Cogon patch C3', linked_as: ['experience asset', 'action asset'] },
      { asset_id: 'crimper-1', type: 'tool', name: 'Roller crimper', linked_as: ['tool used by an action'] },
      { asset_id: 'manure-1', type: 'part', name: 'Chicken manure', linked_as: ['observation'] },
    ]);
    // Open until a person closes it, so it runs to today.
    assert.strictEqual(reply.span.from, '2026-10-02');
    assert.strictEqual(reply.span.open, true);
  });

  test('update_experience replaces an action\'s photo pick', async () => {
    rows = (sql) => {
      if (sql.includes('FROM experiences e')) return [{ id: 'x-2', organization_id: 'org-a', action_ids: ['a-1'] }];
      if (sql.includes('FROM state_links sl JOIN state_photos')) return [{ action_id: 'a-1', photo_url: 'photos/bag.jpg' }];
      return [];
    };
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const reply = JSON.parse((await client.callTool({ name: 'update_experience', arguments: { experience_id: 'x-2', action_photos: { 'a-1': ['photos/bag.jpg'] } } })).content[0].text);
    assert.deepStrictEqual(reply.changed, ['action_photos']);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { action_photo_inclusions: { 'a-1': ['photos/bag.jpg'] } });
  });

  test('get_asset lists its recent experiences and how many it has', async () => {
    rows = (sql) => {
      if (sql.includes('FROM tools t')) return [{ type: 'tool', fields: { name: 'Azolla Pond' } }];
      if (sql.includes('FROM experiences e')) return [{ experience_id: 'x-1', type: 'tool', asset_id: 'pond-1', asset: 'Azolla Pond', created_at: '2026-11-01T00:00:00Z', written_by: 'Mae', total: '5' }];
      return [];
    };
    const client = await connect(['org-a']);
    const reply = JSON.parse((await client.callTool({ name: 'get_asset', arguments: { asset_id: 'pond-1' } })).content[0].text);
    assert.strictEqual(reply.experience_count, 5);
    assert.strictEqual(reply.recent_experiences[0].experience_id, 'x-1');
    assert.strictEqual('asset' in reply.recent_experiences[0], false);
  });
});

describe('expectation models', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const pond = { id: 'tool-1', name: 'Azolla Pond', organization_id: 'org-b', accountable_person_id: 'user-1', role: 'contributor', user_id: 'user-1' };
  const coverageMetric = { metric_id: 'metric-1', tool_id: 'tool-1', name: 'Coverage %', unit: '%' };
  const proposal = {
    asset_id: 'tool-1', name: 'Azolla coverage', description: 'Covers the pond in about 3 weeks',
    anchor: '2026-09-01', time_step_days: 1, horizon_days: 30,
    variables: { coverage: { name: 'Coverage', unit: '%', distribution: 'normal', params: { mean: '100 / (1 + exp(-(t - 15) / 3))', sd: 5 }, min: 0, max: 100, metric_id: 'metric-1' } },
    rationale: 'Logistic growth from the farm\'s earlier ponds',
    evidence: { summary: '12 readings, Aug–Oct', observation_ids: ['obs-1'] },
  };
  // Answers set_model's checks in the order it asks them.
  const answers = ({ tool = pond, observations = [{ id: 'obs-1' }], versions = [] } = {}) => (sql) =>
    sql.includes('FROM tools t') ? [tool]
      : sql.includes('FROM metrics') ? [coverageMetric]
      : sql.includes('FROM states s JOIN state_links') ? observations
      : sql.includes('FROM state_space_models') ? versions
      : [];

  test('set_model saves the next version through the state-space service and links it to the tool', async () => {
    rows = answers({ versions: [{ version: '1' }] });
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'set_model', arguments: proposal });
    assert.strictEqual(result.isError, undefined, result.content[0].text);
    const [save, link] = invocations;
    assert.strictEqual(save.functionName, 'cwf-state-space-lambda');
    assert.strictEqual(save.event.path, '/api/state-space-models');
    assert.strictEqual(save.event.headers['X-Organization-Id'], 'org-b');
    const { model_definition: saved } = JSON.parse(save.event.body);
    assert.strictEqual(saved.kind, 'expectation');
    assert.deepStrictEqual(saved.model_metadata, { name: 'Azolla coverage', version: '2', author: 'Stefan Hamilton', description: 'Covers the pond in about 3 weeks' });
    assert.deepStrictEqual(saved.evidence, { summary: '12 readings, Aug–Oct', observation_ids: ['obs-1'], experience_ids: [] });
    assert.strictEqual(link.event.path, '/api/state-space-models/model-1/associations');
    assert.deepStrictEqual(JSON.parse(link.event.body), { entity_type: 'tool', entity_id: 'tool-1' });
    const reply = JSON.parse(result.content[0].text);
    assert.strictEqual(reply.version, '2');
    assert.strictEqual(reply.basis, 'farm readings');
    assert.strictEqual(reply.expected.coverage[0].date, '2026-09-01');
  });

  test('set_model is refused without someone accountable, for others, for evidence from elsewhere, and for formulas that do not run', async () => {
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const cases = [
      [answers({ tool: { ...pond, accountable_person_id: null } }), proposal, /No one is accountable/],
      [answers({ tool: { ...pond, user_id: 'user-2' } }), proposal, /Only the person accountable/],
      [answers({ observations: [] }), proposal, /Not evidence for this model: observation obs-1/],
      [answers(), { ...proposal, variables: { coverage: { ...proposal.variables.coverage, metric_id: 'metric-9' } } }, /Not metrics of Azolla Pond: metric-9/],
      [answers(), { ...proposal, variables: { coverage: { ...proposal.variables.coverage, params: { mean: 'grow(t)', sd: 5 } } } }, /can't be simulated/],
    ];
    for (const [answer, args, message] of cases) {
      rows = answer;
      const result = await client.callTool({ name: 'set_model', arguments: args });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, message);
    }
    assert.strictEqual(invocations.length, 0);
  });

  test('leadership can set a model for a tool someone else is accountable for; a read-only connection cannot', async () => {
    rows = answers({ tool: { ...pond, user_id: 'user-2', role: 'leadership' } });
    const client = await connect(['org-b'], 'Stefan Hamilton', writer);
    assert.strictEqual((await client.callTool({ name: 'set_model', arguments: proposal })).isError, undefined);
    invocations = [];
    const reader = await connect(['org-b'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'set_model', arguments: proposal })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('get_model judges each reading by the version in force when it was taken', async () => {
    const definition = (version, mean) => ({
      kind: 'expectation', model_metadata: { name: 'Azolla coverage', version, author: 'Stefan Hamilton', description: 'd' },
      anchor: '2026-09-01', time_step_days: 1, horizon_days: 30,
      variables: { coverage: { name: 'Coverage', distribution: 'normal', params: { mean, sd: 5 }, metric_id: 'metric-1' } },
      rationale: 'r', evidence: { summary: 's', observation_ids: [], experience_ids: [] },
    });
    rows = (sql) => sql.includes('FROM tools') ? [{ id: 'tool-1', name: 'Azolla Pond' }]
      : sql.includes('FROM state_space_models') ? [
        { id: 'm1', name: 'Azolla coverage', version: '1', model_definition: definition('1', 20), created_at: '2026-09-05T00:00:00Z' },
        { id: 'm2', name: 'Azolla coverage', version: '2', model_definition: definition('2', 60), created_at: '2026-09-20T00:00:00Z' },
      ]
      : sql.includes('FROM metric_snapshots') ? [
        { observation_id: 'o1', captured_at: '2026-09-02T00:00:00Z', value: '20', captured_by: 'Lester' },
        { observation_id: 'o2', captured_at: '2026-09-25T00:00:00Z', value: '21', captured_by: 'Lester' },
      ]
      : [];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const result = await client.callTool({ name: 'get_model', arguments: { asset_id: 'tool-1' } });
    const [model] = JSON.parse(result.content[0].text).models;
    assert.strictEqual(model.version, '2');
    assert.deepStrictEqual(model.versions.map((v) => v.version), ['1', '2']);
    assert.strictEqual(model.basis, 'borrowed (no farm readings cited)');
    const [before, after] = model.variables.coverage.readings;
    assert.match(before.note, /evidence, not a test/);
    assert.strictEqual(after.version, '2');
    assert.strictEqual(after.position, 'below the middle 80%');
    assert.ok(queries.every((q) => !q.sql.includes('organization_id') || JSON.stringify(q.params).includes('org-a')));
  });

  test('set_model saves inputs, and a formula can use them', async () => {
    rows = answers();
    const client = await connect(['org-b'], 'Stefan Hamilton', writer);
    const inputs = { area: { label: 'Area', unit: 'm²', value: 8, min: 8, max: 40000 } };
    const result = await client.callTool({ name: 'set_model', arguments: {
      ...proposal, inputs,
      variables: { ...proposal.variables, value: { name: 'Value/day', distribution: 'fixed', params: { value: 'coverage / 100 * area * 0.25' } } },
    } });
    assert.strictEqual(result.isError, undefined, result.content[0].text);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body).model_definition.inputs, inputs);
  });

  test('get_model without a tool lists the latest version of every model, within the caller orgs', async () => {
    rows = (sql) => sql.includes('FROM state_space_models') ? [{
      name: 'Azolla coverage', version: '2', created_at: '2026-11-08T08:05:00Z', tool_id: 'tool-1', tool: 'Azolla Pond',
      model_definition: {
        model_metadata: { description: 'Doubles about every 6 days' },
        variables: { coverage: { name: 'Coverage %' } },
        inputs: { area: { label: 'Area' } },
      },
    }] : [];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const reply = JSON.parse((await client.callTool({ name: 'get_model', arguments: {} })).content[0].text);
    assert.deepStrictEqual(reply.models, [{
      name: 'Azolla coverage', tool: 'Azolla Pond', tool_id: 'tool-1', version: '2', approved_at_manila: 'Nov 8, 2026, 4:05 PM PHT',
      description: 'Doubles about every 6 days', variables: ['Coverage %'], inputs: ['Area'],
    }]);
    assert.deepStrictEqual(queries[0].params, [['org-a']]);
  });

  test('get_metric_history lists readings oldest first and the tool\'s actions, within the caller orgs', async () => {
    rows = (sql) => sql.includes('FROM metrics m') ? [{ ...coverageMetric, entity_type: 'tool', tool_name: 'Azolla Pond', value_type: 'number', min_value: null }]
      : sql.includes('FROM metric_snapshots') ? [{ observation_id: 'o1', captured_at: '2026-09-02T00:00:00Z', value: '20', captured_by: 'Lester', claim: 'Pond a fifth covered' }]
      : sql.includes('FROM actions') ? [{ action_id: 'a1', title: 'Restock pond', status: 'completed', created_at: '2026-09-01T00:00:00Z', completed_at: null }]
      : [];
    const client = await connect(['org-a'], 'Stefan Hamilton');
    const reply = JSON.parse((await client.callTool({ name: 'get_metric_history', arguments: { metric_id: 'metric-1' } })).content[0].text);
    assert.deepStrictEqual(reply.metric, { metric_id: 'metric-1', name: 'Coverage %', tool: 'Azolla Pond', tool_id: 'tool-1', unit: '%', value_type: 'number' });
    assert.strictEqual(reply.readings[0].claim, 'Pond a fifth covered');
    assert.strictEqual(reply.actions[0].title, 'Restock pond');
    assert.match(queries.find((q) => q.sql.includes('FROM metric_snapshots')).sql, /ORDER BY s\.captured_at$/m);
    assert.ok(queries.every((q) => JSON.stringify(q.params).includes('org-a')));
  });
});

describe('create_metric', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const container = { id: 'tool-2', name: "Stefan's Azolla Container", organization_id: 'org-a' };
  const answers = ({ tool = container, role = 'contributor', metrics = [] } = {}) => (sql) =>
    sql.includes('FROM tools t') ? [tool] : sql.includes('SELECT role') ? [{ role }] : sql.includes('FROM metrics') ? metrics : [];
  const rootLength = { asset_id: 'tool-2', name: 'Root length', unit: 'cm', min_value: 0, details: 'Longest root of 5 fronds, measured with a ruler' };

  test('adds the metric through the metrics service on the tool', async () => {
    rows = answers();
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_metric', arguments: rootLength });
    const [{ functionName, event }] = invocations;
    assert.strictEqual(functionName, 'cwf-metrics-lambda');
    assert.strictEqual(event.path, '/api/tools/tool-2/metrics');
    assert.deepStrictEqual(event.pathParameters, { id: 'tool-2' });
    assert.deepStrictEqual(JSON.parse(event.body), { name: 'Root length', unit: 'cm', value_type: 'number', min_value: 0, details: 'Longest root of 5 fronds, measured with a ruler' });
    const reply = JSON.parse(result.content[0].text);
    assert.strictEqual(reply.metric_id, 'metric-new');
    assert.strictEqual(reply.min_value, 0);
    assert.strictEqual('max_value' in reply, false);
  });

  test('is refused for a tool in another org, a name it already has, a viewer, or a read-only connection', async () => {
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const cases = [
      [answers({ tool: { ...container, organization_id: 'org-b' } }), /another of your organizations/],
      [answers({ metrics: [{ metric_id: 'metric-1', name: 'root length' }] }), /already has a metric "root length"/],
      [answers({ role: 'viewer' }), /Only contributors/],
    ];
    for (const [answer, message] of cases) {
      rows = answer;
      const result = await client.callTool({ name: 'create_metric', arguments: rootLength });
      assert.strictEqual(result.isError, true);
      assert.match(result.content[0].text, message);
    }
    const reader = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    assert.strictEqual((await reader.callTool({ name: 'create_metric', arguments: rootLength })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });
});

describe('policies', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };

  test('list_policies reads the policies of the caller orgs, optionally by status', async () => {
    rows = [{ policy_id: 'policy-1', title: 'Fueling a vehicle', text: 'Record the meter.', status: 'active', organization: 'Stargazer Farm' }];
    const client = await connect(['org-a', 'org-b']);
    const result = await client.callTool({ name: 'list_policies', arguments: { status: 'active' } });
    assert.match(queries[0].sql, /p\.organization_id = ANY\(\$1::uuid\[\]\)/);
    assert.deepStrictEqual(queries[0].params, [['org-a', 'org-b'], 'active']);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), rows);
  });

  test('list_policies includes those shared with the caller orgs, marked and with whose they are', async () => {
    rows = [{ policy_id: 'p-1', title: 'Ours', organization: 'Stargazer Farm', shared_with_you: false }, { policy_id: 'p-2', title: 'Theirs', organization: 'Growers', shared_with_you: true }];
    const client = await connect(['org-a']);
    const [ours, theirs] = JSON.parse((await client.callTool({ name: 'list_policies', arguments: {} })).content[0].text);
    assert.match(queries[0].sql, /pl\.entity_type = 'policy'/);
    assert.match(queries[0].sql, /ended\.entity_type = 'ends'/);
    assert.ok(!('shared_with_you' in ours));
    assert.deepStrictEqual([theirs.organization, theirs.shared_with_you], ['Growers', true]);
  });

  test('list_policies shows what each policy rests on', async () => {
    rows = [{ policy_id: 'policy-1', title: 'Grease bearings', observations: [
      { observation_id: 'obs-1', captured_at: '2026-10-05T09:30:00Z', claim: 'The bearing seized.', text: 'bearing' },
      { observation_id: 'obs-2', captured_at: '2026-10-06T09:30:00Z', claim: null, text: 'Greased it' },
      { observation_id: 'obs-elsewhere', captured_at: null, claim: null, text: null },
    ], experience_ids: ['exp-1'] }];
    const client = await connect(['org-a']);
    const [policy] = JSON.parse((await client.callTool({ name: 'list_policies', arguments: {} })).content[0].text);
    assert.deepStrictEqual(policy.observations, [
      { observation_id: 'obs-1', captured_at_manila: 'Oct 5, 2026, 5:30 PM PHT', claim: 'The bearing seized.' },
      { observation_id: 'obs-2', captured_at_manila: 'Oct 6, 2026, 5:30 PM PHT', text_start: 'Greased it' },
      { observation_id: 'obs-elsewhere' },
    ]);
    assert.deepStrictEqual(policy.experience_ids, ['exp-1']);
  });

  test('create_policy saves it with its sources through the policies service', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_policy', arguments: {
      title: 'Grease bearings', state: 'A bearing is dry', text: 'Grease them monthly.', observation_ids: ['obs-1'], experience_ids: ['exp-1'],
    } });
    const create = invocations.find((i) => i.functionName === 'cwf-policies-lambda');
    assert.strictEqual(create.event.httpMethod, 'POST');
    assert.strictEqual(create.event.path, '/api/policies');
    assert.deepStrictEqual(JSON.parse(create.event.body), {
      title: 'Grease bearings', state: 'A bearing is dry', description_text: 'Grease them monthly.', observation_ids: ['obs-1'], experience_ids: ['exp-1'],
    });
    assert.deepStrictEqual(JSON.parse(result.content[0].text), {
      policy_id: 'policy-new', title: 'Grease bearings', text: 'Grease them monthly.', status: 'active',
      observation_ids: ['obs-1'], experience_ids: ['exp-1'],
    });
  });

  test('create_policy saves it in the organization given, and refuses one that is not theirs', async () => {
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const args = { title: 'Compost', state: 'Compost is planned', text: 'Turn it.' };
    await client.callTool({ name: 'create_policy', arguments: { ...args, organization_id: 'org-b' } });
    const create = invocations.find((i) => i.functionName === 'cwf-policies-lambda');
    assert.strictEqual(create.event.headers['X-Organization-Id'], 'org-b');
    assert.strictEqual(JSON.parse(create.event.body).organization_id, 'org-b');

    const before = invocations.length;
    const refused = await client.callTool({ name: 'create_policy', arguments: { ...args, organization_id: 'org-z' } });
    assert.strictEqual(refused.isError, true);
    assert.strictEqual(invocations.length, before);
  });

  test('reasoning is saved apart from the text, listed when there is one, and removed with empty text', async () => {
    const writerClient = await connect(['org-a'], 'Stefan Hamilton', writer);
    const created = await writerClient.callTool({ name: 'create_policy', arguments: { title: 'Treat our water', state_id: 'state-1', text: 'Add sulfites.', reasoning: 'Our water is not clean.' } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { title: 'Treat our water', description_text: 'Add sulfites.', state_id: 'state-1', reasoning: 'Our water is not clean.' });
    assert.strictEqual(JSON.parse(created.content[0].text).reasoning, 'Our water is not clean.');

    rows = [{ organization_id: 'org-a' }];
    await writerClient.callTool({ name: 'update_policy', arguments: { policy_id: 'policy-1', reasoning: '' } });
    assert.deepStrictEqual(JSON.parse(invocations[1].event.body), { reasoning: '' });

    rows = [{ policy_id: 'p-1', title: 'Treat our water', reasoning: 'Our water is not clean.' }, { policy_id: 'p-2', title: 'Grease bearings', reasoning: null }];
    const [first, second] = JSON.parse((await writerClient.callTool({ name: 'list_policies', arguments: {} })).content[0].text);
    assert.match(queries.at(-1).sql, /p\.reasoning/);
    assert.strictEqual(first.reasoning, 'Our water is not clean.');
    assert.ok(!('reasoning' in second));
  });

  test('create_policy needs a state or one to share, not both', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    for (const state of [{}, { state: 'A bearing is dry', state_id: 'state-1' }]) {
      const result = await client.callTool({ name: 'create_policy', arguments: { title: 'x', text: 'y', ...state } });
      assert.strictEqual(result.isError, true);
    }
    assert.strictEqual(invocations.length, 0);
  });

  test('list_policies gives each policy its state', async () => {
    rows = [{ policy_id: 'p-1', title: 'Wash berries', state_id: 'state-1', state: 'Wine berries were sorted' }, { policy_id: 'p-2', title: 'Older', state_id: null, state: null }];
    const client = await connect(['org-a']);
    const [first, second] = JSON.parse((await client.callTool({ name: 'list_policies', arguments: {} })).content[0].text);
    assert.strictEqual(first.state, 'Wine berries were sorted');
    assert.ok(!('state' in second));
  });

  test('update_policy sends only what changes, in the policy\'s org', async () => {
    rows = [{ organization_id: 'org-b' }];
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'update_policy', arguments: { policy_id: 'policy-1', status: 'deprecated', experience_ids: [] } });
    const update = invocations.find((i) => i.functionName === 'cwf-policies-lambda');
    assert.strictEqual(update.event.httpMethod, 'PUT');
    assert.strictEqual(update.event.path, '/api/policies/policy-1');
    assert.deepStrictEqual(update.event.pathParameters, { id: 'policy-1' });
    assert.strictEqual(update.event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(JSON.parse(update.event.body), { status: 'deprecated', experience_ids: [] });
  });

  test('create_policy and update_policy pass the assets the state is about to the policies service', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'create_policy', arguments: { title: 'Jackhammer', state: 'Someone borrows the jackhammer', text: 'Check the gear oil.', asset_ids: ['tool-1'] } });
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body).asset_ids, ['tool-1']);
    rows = [{ organization_id: 'org-a' }];
    await client.callTool({ name: 'update_policy', arguments: { policy_id: 'policy-1', asset_ids: [] } });
    assert.deepStrictEqual(JSON.parse(invocations[1].event.body), { asset_ids: [] });
  });

  test('update_policy leaves alone a policy outside the caller orgs', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_policy', arguments: { policy_id: 'policy-1', title: 'x' } });
    assert.strictEqual(result.isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('create_policy and update_policy are refused on a read-only connection', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1' });
    for (const [name, args] of [['create_policy', { title: 'x', text: 'y' }], ['update_policy', { policy_id: 'policy-1', title: 'x' }]]) {
      assert.strictEqual((await client.callTool({ name, arguments: args })).isError, true, name);
    }
    assert.strictEqual(invocations.length, 0);
  });
});

describe('get_planning_context', () => {
  let embedded;
  const embeddings = () => mock.method(BedrockRuntimeClient.prototype, 'send', async (command) => {
    embedded.push(JSON.parse(command.input.body).inputText);
    return { body: Buffer.from(JSON.stringify({ embedding: [0.1, 0.2] })) };
  });
  const at = '2026-10-05T09:30:00Z';
  const observation = (id, similarity) => ({ observation_id: id, claim: `claim ${id}`, captured_at: at, captured_by: 'Mae', similarity });
  const action = { action_id: 'act-1', title: 'Collect more eggs', status: 'not_started', policy: '<p>Check nests.</p>', asset_id: 'part-1',
    required_tools: [], required_stock: [] };
  const database = (sql) => {
    if (sql.includes('a.required_stock')) return [action];
    if (sql.includes('AS is_existing_state')) return [{ ...observation('own-1'), is_existing_state: true }];
    if (sql.includes('FROM action_policies')) return [{ policy_id: 'pol-1' }];
    if (sql.includes("SELECT 'tool' AS type, t.id::text")) return [{ type: 'part', asset_id: 'part-1', name: 'Darag Chicken', status: null, area: 'Chicken Coop', location: 'General' }];
    if (sql.includes('FROM policy p JOIN organizations')) return [{ policy_id: 'pol-1', title: 'Layers', text: 'Feed them.', reasoning: null, status: 'active', observations: [], experience_ids: [], total: '12' }];
    if (sql.includes('WITH RECURSIVE')) return [1, 2, 3, 4, 5, 6, 7].map((i) => observation(`asset-${i}`, 0.3));
    if (sql.includes('WITH ') && sql.includes('matches AS')) return [...[1, 2, 3, 4, 5, 6].map((i) => observation(`near-${i}`, 0.9 - i / 100)), observation('weak', 0.2)];
    if (sql.includes('a.required_tools::text[] &&')) return [{ action_id: 'act-asset' }];
    if (sql.includes("ue.entity_type = 'action_policy'")) return [{ action_id: 'act-near', similarity: 0.8 }, { action_id: 'act-weak', similarity: 0.1 }];
    if (sql.includes('LEFT JOIN LATERAL') && sql.includes('a.id::text = ANY($1::text[])')) {
      return ['act-asset', 'act-near'].map((id) => ({ action_id: id, title: id, status: 'completed', policy: '<p>Do it.</p>', observation_id: `after-${id}`, captured_at: at, claim: 'It worked.' }));
    }
    return [];
  };

  test('surfaces the action, policies, observations, past actions and assets, saying why', async () => {
    embedded = [];
    const restore = embeddings();
    rows = database;
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'get_planning_context', arguments: { action_id: 'act-1', searches: ['egg collection', 'laying hens feed'] } });
    restore.mock.restore();
    const context = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(embedded, ['egg collection', 'laying hens feed', 'claim own-1']);
    assert.strictEqual(context.action.plan, 'Check nests.');
    assert.strictEqual(context.action.observations[0].existing_state, true);
    assert.strictEqual(context.policies[0].linked_to_action, true);
    assert.strictEqual(context.active_policies_in_all, 12);
    const ids = context.observations.map((o) => o.observation_id);
    assert.strictEqual(ids.length, 10);
    assert.strictEqual(ids.filter((id) => id.startsWith('near-')).length, 5);
    assert.strictEqual(ids.filter((id) => id.startsWith('asset-')).length, 5);
    assert.ok(!ids.includes('weak'));
    assert.deepStrictEqual(context.observations[0].why, ['on Darag Chicken']);
    assert.match(context.observations[0].link, /observations\/edit\/asset-1$/);
    assert.deepStrictEqual(context.past_actions.map((a) => a.action_id), ['act-asset', 'act-near']);
    assert.strictEqual(context.past_actions[0].latest_observation.claim, 'It worked.');
    assert.strictEqual(context.assets[0].location, 'General');
    const policies = queries.find((q) => q.sql.includes('FROM policy p JOIN organizations'));
    assert.deepStrictEqual(policies.params.slice(0, 4), [['org-a'], 'active', ['pol-1'], 10]);
    // Ordered by state: each search, and how things are now
    assert.strictEqual(policies.params[4].length, 3);
    assert.match(policies.sql, /ue\.entity_type = 'state' AND ue\.entity_id = p\.state_id/);
    // What happened after comes only from the caller's orgs, even on a shared action
    const after = queries.find((q) => q.sql.includes('a.id::text = ANY($1::text[])'));
    assert.match(after.sql, /s\.organization_id = ANY\(\$2::uuid\[\]\)/);
    assert.deepStrictEqual(after.params[1], ['org-a']);
    // Read only: no service is called and nothing is written
    assert.strictEqual(invocations.length, 0);
    assert.ok(queries.every((q) => !/\b(INSERT|UPDATE|DELETE)\b/.test(q.sql)));
  });

  test('searches only observations with words, and shows rich text as plain text', async () => {
    embedded = [];
    const restore = embeddings();
    rows = (sql) => sql.includes('matches AS') ? [{ ...observation('html', 0.9), claim: null, text_start: '<p>The kids agreed.</p><p>We will check.</p>' }] : [];
    const client = await connect(['org-a']);
    const context = JSON.parse((await client.callTool({ name: 'get_planning_context', arguments: { description: 'Chickens' } })).content[0].text);
    restore.mock.restore();
    assert.strictEqual(context.observations[0].text_start, 'The kids agreed.\nWe will check.');
    assert.match(queries.find((q) => q.sql.includes('matches AS')).sql, /TRIM\(s\.state_text\)/);
  });

  test('plans from a description when there is no action yet, searching on it', async () => {
    embedded = [];
    const restore = embeddings();
    const client = await connect(['org-a']);
    const result = await client.callTool({ name: 'get_planning_context', arguments: { description: 'Wash bignay for wine' } });
    restore.mock.restore();
    const context = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(embedded, ['Wash bignay for wine']);
    assert.deepStrictEqual(context.action, { description: 'Wash bignay for wine' });
    assert.deepStrictEqual([context.policies, context.observations, context.past_actions, context.assets], [[], [], [], []]);
  });

  test('needs an action or a description, and an action in the caller orgs', async () => {
    const client = await connect(['org-a']);
    assert.strictEqual((await client.callTool({ name: 'get_planning_context', arguments: {} })).isError, true);
    assert.strictEqual(queries.length, 0);
    assert.strictEqual((await client.callTool({ name: 'get_planning_context', arguments: { action_id: 'elsewhere' } })).isError, true);
    assert.deepStrictEqual(queries[0].params, ['elsewhere', ['org-a']]);
  });
});

describe('policy links on actions', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const policy = (id, extra = {}) => ({ policy_id: id, title: id, status: 'active', linked: false, ...extra });
  const database = (policies, actionId = 'act-1') => (sql) => sql.includes('AS linked') ? policies
    : sql.includes('SELECT id, organization_id FROM actions') ? [{ id: actionId, organization_id: 'org-b' }] : [];
  const calls = (name) => invocations.filter((i) => i.functionName === name);

  test('create_action links the policies its plan draws on', async () => {
    rows = database([policy('pol-1')]);
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_action', arguments: { title: 'Collect eggs', policy_ids: ['pol-1'] } });
    const [link] = calls('cwf-policies-lambda');
    assert.strictEqual(link.event.path, '/api/actions/new-action/policies');
    assert.deepStrictEqual(JSON.parse(link.event.body), { policy_ids: ['pol-1'] });
    assert.deepStrictEqual(JSON.parse(result.content[0].text).policies, ['Title of pol-1']);
  });

  test('nothing is saved for a retired or unknown policy', async () => {
    for (const found of [[policy('pol-1', { status: 'deprecated' })], []]) {
      rows = database(found);
      const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
      for (const [name, args] of [['create_action', { title: 'x' }], ['update_action', { action_id: 'act-1', plan: 'New plan' }]]) {
        const result = await client.callTool({ name, arguments: { ...args, policy_ids: ['pol-1'] } });
        assert.strictEqual(result.isError, true, name);
      }
    }
    assert.strictEqual(invocations.length, 0);
  });

  test('update_action can change only the links, in the action\'s org, keeping a retired one it has', async () => {
    rows = database([policy('pol-1', { status: 'deprecated', linked: true })]);
    const client = await connect(['org-a', 'org-b'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'update_action', arguments: { action_id: 'act-1', policy_ids: ['pol-1'] } });
    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(calls('cwf-actions-lambda').length, 0);
    const [link] = calls('cwf-policies-lambda');
    assert.strictEqual(link.event.headers['X-Organization-Id'], 'org-b');
    assert.deepStrictEqual(queries.find((q) => q.sql.includes('AS linked')).params, [['pol-1'], 'org-b', 'act-1']);
    assert.deepStrictEqual(JSON.parse(result.content[0].text).changed, ['policy_ids']);
  });

  test('says when the plan was saved but the links were refused', async () => {
    rows = database([policy('pol-1')], 'refused');
    const client = await connect(['org-b'], 'Stefan Hamilton', writer);
    const result = JSON.parse((await client.callTool({ name: 'update_action', arguments: { action_id: 'refused', plan: 'New plan', policy_ids: ['pol-1'] } })).content[0].text);
    assert.match(result.policies_not_linked, /other changes were saved.*Not authorized/);
    assert.deepStrictEqual(result.changed, ['policy']);
  });

  test('links in a plan become clickable, web addresses only, and read back as links', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    await client.callTool({ name: 'create_action', arguments: { title: 'x',
      plan: 'Check the bins ([Nov 20](https://stargazer-farm.com/observations/edit/o-1)). See https://example.com/a. [no](javascript:alert(1)) <b>' } });
    const saved = JSON.parse(calls('cwf-actions-lambda')[0].event.body).policy;
    assert.strictEqual(saved, '<p>Check the bins (<a href="https://stargazer-farm.com/observations/edit/o-1">Nov 20</a>). '
      + 'See <a href="https://example.com/a">https://example.com/a</a>. [no](javascript:alert(1)) &lt;b&gt;</p>');
    rows = (sql) => sql.includes('a.required_stock') ? [{ action_id: 'act-1', title: 'x', status: 'not_started', policy: saved }] : [];
    const restore = mock.method(BedrockRuntimeClient.prototype, 'send', async () => ({ body: Buffer.from(JSON.stringify({ embedding: [0.1] })) }));
    const context = JSON.parse((await client.callTool({ name: 'get_planning_context', arguments: { action_id: 'act-1' } })).content[0].text);
    restore.mock.restore();
    assert.match(context.action.plan, /\[Nov 20\]\(https:\/\/stargazer-farm\.com\/observations\/edit\/o-1\)/);
    assert.match(context.action.plan, /See https:\/\/example\.com\/a\./);
    assert.deepStrictEqual(context.action.policy_ids, []);
  });
});


describe('offers', () => {
  const writer = { cognitoUserId: 'cognito-1', canWrite: true };
  const lookups = (sql) => sql.includes('FROM tools')
    ? [{ type: 'tool', id: 't1', name: 'Solar Panel' }]
    : sql.includes('FROM organizations') ? [{ id: 'org-pub', name: 'Public' }] : [];
  const args = { asset_id: 't1', kind: 'sale', price_php: 4200, description: 'Good condition', visible_to: ['public'] };

  test('create_offer makes the offer on the asset, then shares it to the named organization', async () => {
    rows = lookups;
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_offer', arguments: args });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(JSON.parse(result.content[0].text), { offer_id: 'offer-1', asset: 'Solar Panel', kind: 'sale', price_php: 4200, visible_to: ['Public'] });
    assert.deepStrictEqual(invocations.map((i) => i.event.path), ['/api/offers', '/api/shares']);
    assert.deepStrictEqual(JSON.parse(invocations[0].event.body), { entity_type: 'tool', entity_id: 't1', kind: 'sale', price: 4200, description: 'Good condition' });
    assert.strictEqual(JSON.parse(invocations[1].event.body).entity_type, 'state');
    assert.strictEqual(JSON.parse(invocations[1].event.body).entity_id, 'offer-1');
    assert.strictEqual(JSON.parse(invocations[1].event.body).target_org_id, 'org-pub');
  });

  test('create_offer saves nothing when an organization name is unknown', async () => {
    rows = (sql) => (sql.includes('FROM organizations') ? [] : lookups(sql));
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'create_offer', arguments: args });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /No organization named: public/);
    assert.strictEqual(invocations.length, 0);
  });

  test('create_offer is refused for a read-only connection', async () => {
    rows = lookups;
    const client = await connect(['org-a'], 'Stefan Hamilton', { cognitoUserId: 'cognito-1', canWrite: false });
    assert.strictEqual((await client.callTool({ name: 'create_offer', arguments: args })).isError, true);
    assert.strictEqual(invocations.length, 0);
  });

  test('list_offers only reads offers owned by the caller orgs', async () => {
    rows = [{ offer_id: 'offer-1', kind: 'sale', price_php: 4200 }];
    const client = await connect(['org-a', 'org-b']);
    const result = await client.callTool({ name: 'list_offers', arguments: {} });
    assert.strictEqual(JSON.parse(result.content[0].text)[0].offer_id, 'offer-1');
    assert.match(queries[0].sql, /s\.organization_id = ANY\(\$1::uuid\[\]\)/);
    assert.deepStrictEqual(queries[0].params, [['org-a', 'org-b'], null]);
  });

  test('withdraw_offer ends the offer through the core service', async () => {
    const client = await connect(['org-a'], 'Stefan Hamilton', writer);
    const result = await client.callTool({ name: 'withdraw_offer', arguments: { offer_id: 'offer-1' } });
    assert.strictEqual(result.isError, undefined);
    assert.deepStrictEqual(invocations.map((i) => [i.event.httpMethod, i.event.path]), [['DELETE', '/api/offers/offer-1']]);
  });
});
