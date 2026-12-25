// Store checkout with points: a buyer shows what they took, confirms the tally,
// and pays with Positive Sum points. A purchase is a bookkeeping state (one per
// selling organization) holding its items, with its photo; a person's
// points are what they earned less what these rows spent. Only a part paid in
// cash or GCash makes a financial record. See docs/specs/store-checkout.md.
// All SQL here is parameterized.
const { STATE_TYPES, stateText, parseState } = require('./positiveSumRules');
const { HttpError, invokeModel, withClient } = require('./reward');
const { loadRecords, orgPoints } = require('./positiveSum');

const CASH_METHODS = ['Cash', 'GCash'];
const REVIEW_ROLES = ['leadership', 'admin'];
const MAX_IMAGE_CHARS = 4_000_000; // base64; the app sends a picture of about 0.5 MB
const money = n => Math.round(n * 100) / 100;

const TALLY_PROMPT = `You are the friendly checkout at a small farm store. A buyer shows or tells you what they are taking. Keep the tally: match what they took to items in the store list.

- Return the whole tally as it now stands, not only what changed.
- Use only item ids from the list. quantity is in the item's unit.
- The photo is a first draft; what the buyer says corrects it.
- Ask, in reply, only about what you cannot tell (a weight, which of two similar items). Leave an item out until you know its quantity.
- If something is not in the list, say so.
- reply is one or two short, warm sentences. Do not mention points or prices; the screen shows them.

Call record_tally once.`;

const TALLY_TOOL = {
  name: 'record_tally',
  description: 'Record the tally and what to say to the buyer.',
  input_schema: {
    type: 'object',
    properties: {
      reply: { type: 'string' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { part_id: { type: 'string' }, quantity: { type: 'number' } },
          required: ['part_id', 'quantity'],
        },
      },
    },
    required: ['reply', 'items'],
  },
};

const ALLOWANCE_PROMPT = `A buyer at a community farm store does not have enough points for what they are taking. Points are earned by contributing. Decide how far below zero this person may go.

The principle: nobody damages the system. Judge from the value they generate for the group, their history at the store and their context. There is no fixed limit: someone who carries the system may go very far, someone you know little about should get little or nothing.

Call record_allowance once, with the most they may be below zero in total (0 for not at all) and one sentence saying why.`;

const ALLOWANCE_TOOL = {
  name: 'record_allowance',
  description: 'Record how far below zero this buyer may go.',
  input_schema: {
    type: 'object',
    properties: { allowed_below_zero: { type: 'number' }, reason: { type: 'string' } },
    required: ['allowed_below_zero', 'reason'],
  },
};

// The requested items as positive quantities of distinct parts.
function cleanItems(items) {
  const quantities = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const quantity = Number(item?.quantity);
    if (typeof item?.part_id !== 'string' || !(quantity > 0) || !Number.isFinite(quantity)) continue;
    quantities.set(item.part_id, (quantities.get(item.part_id) || 0) + quantity);
  }
  return [...quantities].map(([part_id, quantity]) => ({ part_id, quantity }));
}

// Items priced from the database and grouped by the organization selling them.
function priceByOrg(items, parts) {
  const orgs = new Map();
  for (const { part_id, quantity } of items) {
    const part = parts.find(p => p.id === part_id);
    if (!part) throw new HttpError(400, 'Something in the tally is not for sale here');
    const price = Number(part.cost_per_unit);
    if (part.cost_per_unit === null || !(price >= 0)) throw new HttpError(400, `${part.name} has no price yet`);
    const org = orgs.get(part.organization_id) || { organization_id: part.organization_id, items: [], total: 0 };
    const total = money(price * quantity);
    org.items.push({ part_id, name: part.name, unit: part.unit || '', quantity, price, total });
    org.total = money(org.total + total);
    orgs.set(part.organization_id, org);
  }
  return [...orgs.values()];
}

// How one organization's total is paid. With a cash method, points cover what
// the buyer has and cash the rest; otherwise all of it is points.
function split(total, balance, cashMethod) {
  const cash = cashMethod ? money(Math.max(0, total - Math.max(0, balance))) : 0;
  const points = money(total - cash);
  return { cash, points, below: money(Math.max(0, points - balance)) };
}

async function loadCatalog(client, orgIds, partIds = null, lock = false) {
  const { rows } = await client.query(
    `SELECT id::text AS id, organization_id::text AS organization_id, name, description, unit, cost_per_unit, current_quantity
       FROM parts
      WHERE organization_id = ANY($1::uuid[]) AND sellable = true AND removed_at IS NULL
        AND ($2::text[] IS NULL OR id::text = ANY($2::text[]))
      ORDER BY id ${lock ? 'FOR UPDATE' : ''}`,
    [orgIds, partIds]
  );
  return rows;
}

// Reads the photo and words into a tally. Saves nothing.
async function readTally(client, { body, orgIds }) {
  const image = typeof body.image === 'string' ? body.image : null;
  const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
  if (!image && !message) throw new HttpError(400, 'Show or say what you picked up');
  if (image && image.length > MAX_IMAGE_CHARS) throw new HttpError(413, 'That picture is too large');

  const catalog = await loadCatalog(client, orgIds);
  if (catalog.length === 0) throw new HttpError(409, 'Nothing is for sale yet');
  const context = [
    'Store list (id | name | unit | description):',
    ...catalog.map(p => `${p.id} | ${p.name} | ${p.unit || 'each'} | ${(p.description || '').replace(/\s+/g, ' ').slice(0, 120)}`),
    '',
    `Tally so far: ${JSON.stringify(cleanItems(body.items))}`,
    typeof body.last_reply === 'string' && `You last said: ${body.last_reply.slice(0, 500)}`,
    `The buyer says: ${message || '(nothing, they sent a photo)'}`,
  ].filter(Boolean).join('\n');
  const content = [
    ...(image ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }] : []),
    { type: 'text', text: context },
  ];
  const read = await invokeModel(content, { system: TALLY_PROMPT, tool: TALLY_TOOL, inference: { max_tokens: 2000, effort: 'low' } });

  const known = cleanItems(read.items).filter(i => catalog.some(p => p.id === i.part_id && p.cost_per_unit !== null));
  const priced = priceByOrg(known, catalog);
  return {
    reply: typeof read.reply === 'string' ? read.reply : '',
    items: priced.flatMap(o => o.items),
    total: money(priced.reduce((sum, o) => sum + o.total, 0)),
  };
}

async function judgeAllowance(client, { userId, orgId, balance, total }) {
  const { rows: [who] } = await client.query(
    `SELECT om.full_name, om.role, om.created_at, o.name AS organization
       FROM organization_members om JOIN organizations o ON o.id = om.organization_id
      WHERE om.cognito_user_id::text = $1
      ORDER BY (om.organization_id = $2) DESC LIMIT 1`,
    [userId, orgId]
  );
  const { rows: [work] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE COALESCE(state_text, '') NOT LIKE '{"type":"positive_sum.%') AS observations,
            (SELECT COUNT(*) FROM actions WHERE assigned_to::text = $1 AND status = 'completed') AS completed_actions
       FROM states WHERE captured_by::text = $1`,
    [userId]
  );
  const records = await loadRecords(client, [orgId]);
  const points = await orgPoints(client, userId, orgId, records);
  const purchases = records.purchases.filter(p => p.buyer === userId && !p.undone_at).length;
  try {
    const judged = await invokeModel([
      `Buyer: ${who?.full_name || 'unknown'}, ${who?.role || 'member'} of ${who?.organization || 'this organization'}, since ${who?.created_at ? new Date(who.created_at).toISOString().slice(0, 10) : 'unknown'}`,
      `Observations recorded: ${work.observations}. Actions completed: ${work.completed_actions}.`,
      `Points earned: ${points.earned}. Spent: ${points.spent}. Balance now: ${balance}. Earlier store purchases: ${purchases}.`,
      `This purchase: ${total} points.`,
    ].join('\n'), { system: ALLOWANCE_PROMPT, tool: ALLOWANCE_TOOL, inference: { max_tokens: 500, effort: 'low' } });
    return { allowed: Math.max(0, Number(judged.allowed_below_zero) || 0), reason: String(judged.reason || '') };
  } catch (error) {
    console.error('[CHECKOUT] allowance not judged:', error.message);
    return { allowed: 0, reason: 'Could not be judged' };
  }
}

// A part's stock goes down by what was taken (never below zero), with its
// history entry. Returns how much it actually went down.
async function moveStock(client, { partId, change, reason, userId }) {
  const { rows: [part] } = await client.query(
    'SELECT current_quantity, organization_id FROM parts WHERE id::text = $1 FOR UPDATE', [partId]
  );
  if (!part) return 0;
  const before = Number(part.current_quantity) || 0;
  const after = Math.max(0, before + change);
  await client.query('UPDATE parts SET current_quantity = $2, updated_at = NOW() WHERE id::text = $1', [partId, after]);
  await client.query(
    `INSERT INTO parts_history (part_id, change_type, old_quantity, new_quantity, quantity_change,
                                changed_by, change_reason, organization_id, changed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())`,
    [partId, change < 0 ? 'quantity_remove' : 'quantity_add', before, after, change, userId, reason, part.organization_id]
  );
  return Math.abs(after - before);
}

// The money part of a purchase: a sale (money in, a negative amount) with the
// action every record has.
async function recordCash(client, { orgId, userId, amount, method, description }) {
  const { rows: [record] } = await client.query(
    `INSERT INTO financial_records (organization_id, created_by, transaction_date, amount, payment_method, created_at, updated_at)
     VALUES ($1, $2, (NOW() AT TIME ZONE 'Asia/Manila')::date, $3, $4, NOW(), NOW())
     RETURNING id, transaction_date`,
    [orgId, userId, -amount, method]
  );
  const { rows: [state] } = await client.query(
    `INSERT INTO states (organization_id, state_text, captured_by, captured_at, created_at, updated_at)
     VALUES ($1, $2, $3, NOW(), NOW(), NOW()) RETURNING id`,
    [orgId, description, userId]
  );
  await client.query(`INSERT INTO state_links (state_id, entity_type, entity_id) VALUES ($1, 'financial_record', $2)`, [state.id, record.id]);
  const { rows: [action] } = await client.query(
    `INSERT INTO actions (id, organization_id, title, status, created_by, updated_by, assigned_to,
       participants, required_tools, attachments, created_at, updated_at, completed_at)
     VALUES (gen_random_uuid(), $1, $2, 'completed', $3, $3, $3, '{}'::uuid[], '{}'::text[], '{}'::text[], NOW(), NOW(), $4)
     RETURNING id`,
    [orgId, description.slice(0, 80), userId, record.transaction_date]
  );
  await client.query('UPDATE financial_records SET action_id = $1 WHERE id = $2', [action.id, record.id]);
  if (method === 'Cash') {
    await client.query(
      `WITH ordered_cash AS (
         SELECT id, -SUM(amount) OVER (ORDER BY transaction_date, created_at ROWS UNBOUNDED PRECEDING) AS running_balance
           FROM financial_records WHERE organization_id = $1 AND payment_method = 'Cash'
       )
       UPDATE financial_records fr SET balance_after = oc.running_balance FROM ordered_cash oc WHERE fr.id = oc.id`,
      [orgId]
    );
  }
  return record.id;
}

async function purchaseByCheckout(client, userId, checkoutId) {
  const { rows } = await client.query(
    `SELECT state_text FROM states
      WHERE captured_by::text = $1 AND state_text LIKE $2 AND state_text LIKE $3`,
    [userId, `${stateText(STATE_TYPES.PURCHASE, {}).slice(0, -1)}%`, `%"checkout_id":"${checkoutId}"%`]
  );
  return rows.map(r => parseState(r.state_text));
}

const done = rows => ({
  status: 'done',
  total: money(rows.reduce((sum, r) => sum + r.total, 0)),
  points: money(rows.reduce((sum, r) => sum + r.points, 0)),
  cash: money(rows.reduce((sum, r) => sum + r.cash, 0)),
});

// Makes the purchase. Returns { status: 'short' } when the points do not cover
// it and the buyer has to choose: cash, GCash, or a smaller tally.
async function confirm(client, { body, userId, orgIds }) {
  const checkoutId = String(body.checkout_id || '');
  if (!/^[0-9a-f-]{36}$/.test(checkoutId)) throw new HttpError(400, 'checkout_id is required');
  const cashMethod = body.cash_method || null;
  if (cashMethod && !CASH_METHODS.includes(cashMethod)) throw new HttpError(400, 'Pay the rest in Cash or GCash');
  const photoUrl = String(body.photo_url || '');
  if (!photoUrl.startsWith('https://')) throw new HttpError(400, 'Take a photo of what you are buying');
  const items = cleanItems(body.items);
  if (items.length === 0) throw new HttpError(400, 'The tally is empty');

  const earlier = await purchaseByCheckout(client, userId, checkoutId);
  if (earlier.length) return done(earlier);

  // Judged before the transaction, so no lock is held while the model thinks.
  const quoted = priceByOrg(items, await loadCatalog(client, orgIds, items.map(i => i.part_id)));
  const allowances = new Map();
  for (const org of quoted) {
    const { balance } = await orgPoints(client, userId, org.organization_id);
    if (split(org.total, balance, cashMethod).below > 0) {
      allowances.set(org.organization_id, await judgeAllowance(client, { userId, orgId: org.organization_id, balance, total: org.total }));
    }
  }

  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`checkout:${userId}`]);
    const again = await purchaseByCheckout(client, userId, checkoutId);
    if (again.length) {
      await client.query('ROLLBACK');
      return done(again);
    }

    const orgs = priceByOrg(items, await loadCatalog(client, orgIds, items.map(i => i.part_id), true));
    const short = [];
    for (const org of orgs) {
      const { balance } = await orgPoints(client, userId, org.organization_id);
      Object.assign(org, split(org.total, balance, cashMethod));
      const allowance = allowances.get(org.organization_id);
      if (org.below > (allowance?.allowed ?? 0)) {
        short.push(money(org.below - (allowance?.allowed ?? 0)));
      } else if (org.below > 0) {
        Object.assign(org, { allowance: allowance.allowed, allowance_reason: allowance.reason });
      }
    }
    if (short.length) {
      await client.query('ROLLBACK');
      return { status: 'short', short: money(short.reduce((a, b) => a + b, 0)) };
    }

    const saved = [];
    for (const org of orgs) {
      const summary = org.items.map(i => `${i.quantity} ${i.unit} ${i.name}`.replace(/\s+/g, ' ')).join(', ');
      for (const item of org.items) {
        item.stock_taken = await moveStock(client, { partId: item.part_id, change: -item.quantity, reason: 'Sari Sari Store checkout', userId });
      }
      const purchase = {
        checkout_id: checkoutId, items: org.items, total: org.total, points: org.points, cash: org.cash,
        cash_method: org.cash > 0 ? cashMethod : null,
        financial_record_id: org.cash > 0
          ? await recordCash(client, { orgId: org.organization_id, userId, amount: org.cash, method: cashMethod, description: `Sari Sari Store, paid part: ${summary}` })
          : null,
        ...(org.allowance !== undefined && { allowance: org.allowance, allowance_reason: org.allowance_reason }),
      };
      const { rows: [state] } = await client.query(
        `INSERT INTO states (organization_id, state_text, captured_by, captured_at)
         VALUES ($1, $2, $3, NOW()) RETURNING id`,
        [org.organization_id, stateText(STATE_TYPES.PURCHASE, purchase), userId]
      );
      await client.query('INSERT INTO state_photos (state_id, photo_url, photo_order) VALUES ($1, $2, 0)', [state.id, photoUrl]);
      saved.push(purchase);
    }
    await client.query('COMMIT');
    return done(saved);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

// The orgs whose purchases this person reviews.
async function reviewOrgs(client, userId) {
  const { rows } = await client.query(
    `SELECT organization_id::text AS id FROM organization_members
      WHERE cognito_user_id::text = $1 AND is_active = true AND role = ANY($2::text[])`,
    [userId, REVIEW_ROLES]
  );
  return rows.map(r => r.id);
}

async function listPurchases(client, { userId }) {
  const orgIds = await reviewOrgs(client, userId);
  if (orgIds.length === 0) return [];
  const { rows } = await client.query(
    `SELECT s.id, s.captured_at, s.state_text,
            (SELECT om.full_name FROM organization_members om
              WHERE om.cognito_user_id::text = s.captured_by::text AND om.full_name <> '' LIMIT 1) AS buyer,
            (SELECT sp.photo_url FROM state_photos sp WHERE sp.state_id = s.id ORDER BY sp.photo_order LIMIT 1) AS photo_url
       FROM states s
      WHERE s.organization_id = ANY($1::uuid[]) AND s.state_text LIKE $2
      ORDER BY s.captured_at DESC LIMIT 50`,
    [orgIds, `${stateText(STATE_TYPES.PURCHASE, {}).slice(0, -1)}%`]
  );
  return rows.map(({ state_text, ...row }) => ({ ...parseState(state_text), ...row }));
}

// Puts the stock and the points back. A cash record stays, for a person to
// correct in Finances.
async function undo(client, { userId, purchaseId }) {
  const orgIds = await reviewOrgs(client, userId);
  await client.query('BEGIN');
  try {
    const { rows: [row] } = await client.query(
      'SELECT state_text FROM states WHERE id = $1 AND organization_id = ANY($2::uuid[]) FOR UPDATE',
      [purchaseId, orgIds]
    );
    const purchase = row && parseState(row.state_text);
    if (purchase?.type !== STATE_TYPES.PURCHASE) throw new HttpError(404, 'Purchase not found');
    if (!purchase.undone_at) {
      for (const item of purchase.items) {
        if (item.stock_taken > 0) {
          await moveStock(client, { partId: item.part_id, change: item.stock_taken, reason: 'Sari Sari Store checkout undone', userId });
        }
      }
      const { type, ...data } = purchase;
      await client.query('UPDATE states SET state_text = $2, updated_at = NOW() WHERE id = $1',
        [purchaseId, stateText(STATE_TYPES.PURCHASE, { ...data, undone_at: new Date().toISOString(), undone_by: userId })]);
    }
    await client.query('COMMIT');
    return { cash_record_left: purchase.cash > 0 };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

// POST /positive-sum/checkout/read      — photo and words to a tally
// POST /positive-sum/checkout/confirm   — make the purchase
// GET  /positive-sum/purchases          — recent purchases, for leadership and admins
// POST /positive-sum/purchases/{id}/undo
async function handleCheckout({ httpMethod, path, body, userId, memberOrgIds, dbConfig }) {
  return withClient(dbConfig, async client => {
    // As in Positive Sum: a member organization's people take part in the parent's.
    const { rows: parents } = await client.query(
      'SELECT DISTINCT organization_id::text AS id FROM member_organizations WHERE member_organization_id = ANY($1::uuid[])',
      [memberOrgIds]
    );
    const orgIds = [...new Set([...memberOrgIds, ...parents.map(p => p.id)])];
    const undoRoute = path.match(/\/positive-sum\/purchases\/([0-9a-f-]{36})\/undo$/);

    if (httpMethod === 'POST' && path.endsWith('/positive-sum/checkout/read')) {
      return { statusCode: 200, data: await readTally(client, { body, orgIds }) };
    }
    if (httpMethod === 'POST' && path.endsWith('/positive-sum/checkout/confirm')) {
      return { statusCode: 200, data: await confirm(client, { body, userId, orgIds }) };
    }
    if (httpMethod === 'GET' && path.endsWith('/positive-sum/purchases')) {
      return { statusCode: 200, data: await listPurchases(client, { userId }) };
    }
    if (httpMethod === 'POST' && undoRoute) {
      return { statusCode: 200, data: await undo(client, { userId, purchaseId: undoRoute[1] }) };
    }
    throw new HttpError(404, 'Not found');
  });
}

module.exports = { handleCheckout, cleanItems, priceByOrg, split };
