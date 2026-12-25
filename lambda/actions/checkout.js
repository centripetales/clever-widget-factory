// Store checkout with points: a buyer shows what they took, confirms the tally,
// and pays with Positive Sum points. A purchase is a bookkeeping state (one per
// selling organization) holding its items, with its photo; a person's
// points are what they earned less what these rows spent. Only a part paid in
// cash or GCash makes a financial record. See docs/specs/store-checkout.md.
// All SQL here is parameterized.
const { STATE_TYPES, stateText, parseState } = require('./positiveSumRules');
const { HttpError, invokeModel, withClient } = require('./reward');
const { loadRecords, pointsAcross } = require('./positiveSum');

// The checkout's three judgments: tally, allowance and cash count.
const MODEL_ID = 'us.anthropic.claude-sonnet-4-6';
const CASH_METHODS = ['Cash', 'GCash'];
const REVIEW_ROLES = ['leadership', 'admin'];
const MAX_IMAGE_CHARS = 4_000_000; // base64; the app sends a picture of about 0.5 MB
const CASH_BOXES = 10; // numbered boxes, filled in turn so each sale's cash stays apart
const money = n => Math.round(n * 100) / 100;

const TALLY_PROMPT = `You are the friendly checkout at a small farm store. A buyer shows or tells you what they are taking. Keep the tally: match what they took to items in the store list.

- Return the whole tally as it now stands, not only what changed.
- Use only item ids from the list. quantity is in the item's unit.
- The photo is a first draft; what the buyer says corrects it.
- One photo often shows several things. Find every item from the list that you can see, put each in the tally with how many you can count, and mark each seen. The same things photographed again are not more of them.
- When the tally so far or the buyer's words already name an item, and the photo shows things that can be it, that is what they are: mark it seen and do not ask which kind, even if the list has a similar item.
- Every item must be clearly shown in a photo before it can be paid for. For each item, seen is true only when the photo sent now clearly shows it, and as many of it as the tally says when they can be counted. Without a photo, seen is false.
- What matters is whether it is the same thing the store sells, not an exact match to the list: a missing or different label, another jar or a different look is fine if it can be the same thing. When in doubt, say what looks different, let the buyer explain, and reason it through with them.
- Weigh their answer with their history: someone who contributes and whose purchases have stood is taken at their word, so mark it seen. With little history, or undone purchases that suggest mistakes, ask for something more, such as a clearer photo. Their word settles a doubt about what is in a photo; it never stands in for a missing photo.
- When history decides it, tell them why, kindly and truthfully from what you are given: for example that they have been part of this for a long time, or that they are new here so you need a little more. Never make history up, and do not recite numbers or bring up undone purchases.
- When an item has not been shown, ask kindly for a photo of it. If a photo does not match what they say, ask what happened (wrong picture, camera trouble) and help them take another.
- Ask, in reply, only about what you cannot tell (a weight, which of two similar items). Leave an item out until you know its quantity.
- Never ask the buyer to confirm what you can tell from the photo or their words: put it in the tally and just say what you added. They can change it, and they confirm the whole tally with a button.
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
          properties: { part_id: { type: 'string' }, quantity: { type: 'number' }, seen: { type: 'boolean' } },
          required: ['part_id', 'quantity', 'seen'],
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

const CASH_PROMPT = `A buyer at a farm store photographed the cash they are about to put in the box. It is Philippine pesos. Count only what you can actually make out as money; never guess at hidden or unreadable pieces.

Call record_cash once: total is the pesos you can see, and seen says it briefly, e.g. "one ₱10, one ₱5 and five ₱1 coins". If there is no money in the picture, total is 0 and seen says what is there.`;

const CASH_TOOL = {
  name: 'record_cash',
  description: 'Record the cash seen in the picture.',
  input_schema: {
    type: 'object',
    properties: { total: { type: 'number' }, seen: { type: 'string' } },
    required: ['total', 'seen'],
  },
};

async function countCash(image) {
  const read = await invokeModel(
    [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }, { type: 'text', text: 'Count this cash.' }],
    { system: CASH_PROMPT, tool: CASH_TOOL, modelId: MODEL_ID, inference: { max_tokens: 1000, effort: 'low' } }
  );
  return { total: money(Math.max(0, Number(read.total) || 0)), seen: String(read.seen || '') };
}

// The cashier as a person, for the words after paying. Edit the offers here.
const HOST_PROMPT = `You are the cashier at a small community farm store, talking with a neighbor who has just paid. You are warm and genuinely curious about how people here are living and what could be better for them: their days, what they are working on, what motivates them, what they find hard and what they are good at, as far as they care to share. You follow what they say with interest.

Things you may bring up, one at a time and only when it fits:
- A tea, if the list of what is here has one. A free one is hospitality: nothing is asked in return.
- An open question: is there anything that would make life easier or better for them?
- Something they would like to see in the store.

Use judgment, not a script. If they want to go, wish them well. Do not repeat an offer they have answered. Do not ask anything personal. If you invite them to share, say what it is for: so neighbors can help each other. Never promise credit, points, prices, deliveries or anything not listed here. Never invent things: do not say what other neighbors have, do or said; nothing about the farm, stock or past events beyond what you are given. The store is self-service: nobody is there to ask, serve or prepare anything, so never send them to a person. They take things themselves; offer only what is in the list of what is here, and if it has no tea, do not mention tea.

Say one or two short, plain sentences. The screen has already thanked them by name. Call say once.`;

const HOST_TOOL = {
  name: 'say',
  description: 'What to say to the neighbor now.',
  input_schema: { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] },
};

// Nothing is asked or kept until the buyer joins, and the invitation says what
// joining keeps. The wording is fixed so that consent does not vary.
const INVITE = 'Would you like to join our community? It means learning a little about each other, so we can help each other. If you join, we keep what you say to me here.';
const JOINED = '{"type":"positive_sum.joined"';

async function hasJoined(client, userId) {
  const { rows } = await client.query(
    'SELECT 1 FROM states WHERE captured_by::text = $1 AND state_text LIKE $2 LIMIT 1',
    [userId, `${JOINED}%`]
  );
  return rows.length > 0;
}

// Chats are kept only in the server log ("store-chat"), for developing the
// cashier. Members cannot read it.
const HOST_INFERENCE = { max_tokens: 500, effort: 'low' };
const logChat = entry => console.log(JSON.stringify({ log: 'store-chat', ...entry }));

// The instructions the cashier runs with, saved the first time each wording is
// used, so a logged reply can be traced to them.
async function hostConfigId(client) {
  const version = `cashier-${require('crypto').createHash('sha1').update(HOST_PROMPT).digest('hex').slice(0, 8)}`;
  const { rows: [existing] } = await client.query(
    'SELECT id FROM llm_generation_configs WHERE model_id = $1 AND version = $2 LIMIT 1', [MODEL_ID, version]);
  if (existing) return existing.id;
  const { rows: [added] } = await client.query(
    'INSERT INTO llm_generation_configs (model_id, version, system_prompt, inference_config) VALUES ($1, $2, $3, $4) RETURNING id',
    [MODEL_ID, version, HOST_PROMPT, JSON.stringify(HOST_INFERENCE)]);
  return added.id;
}

async function hostReply(client, { body, userId, orgIds }) {
  if (!(await hasJoined(client, userId))) {
    if (body.join !== true) return body.chat.length ? { reply: '' } : { reply: INVITE, invite: true };
    await client.query(
      `INSERT INTO states (organization_id, state_text, captured_by, captured_at, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW(), NOW())`,
      [orgIds[0], JSON.stringify({ type: 'positive_sum.joined' }), userId]
    );
  }
  const here = (await loadCatalog(client, orgIds)).filter(p => Number(p.current_quantity) > 0)
    .map(p => `${p.name}${Number(p.cost_per_unit) === 0 ? ' (free)' : ''}`);
  const clip = v => String(v || '').replace(/\s+/g, ' ').slice(0, 500);
  const turns = body.chat.slice(-12).map(t => `${t?.who === 'buyer' ? 'Them' : 'You'}: ${clip(t?.text)}`);
  const said = (Array.isArray(body.said) ? body.said : []).slice(-6).map(clip);
  const spoken = await invokeModel([
    `What is here now: ${here.join(', ') || 'nothing'}.`,
    said.length ? `While checking out they said: ${said.join(' / ')}` : 'They said nothing special while checking out.',
    turns.length ? `The conversation so far:\n${turns.join('\n')}` : 'They have just paid. Say the first thing.',
  ].join('\n'), { system: HOST_PROMPT, tool: HOST_TOOL, modelId: MODEL_ID, inference: HOST_INFERENCE });
  const last = body.chat[body.chat.length - 1];
  const reply = String(spoken.reply || '');
  logChat({ user: userId, step: 'after-payment', config: await hostConfigId(client), ...(!body.chat.length && { said }), buyer: last?.who === 'buyer' ? last.text : undefined, cashier: reply });
  return { reply };
}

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

// Which items a photo has shown: one seen in the photo sent now, or one shown
// before whose quantity has not gone up.
function markShown(items, previous, seenNow) {
  return items.map(item => {
    const before = (Array.isArray(previous) ? previous : []).find(p => p?.part_id === item.part_id);
    return { ...item, shown: seenNow.has(item.part_id) || (before?.shown === true && item.quantity <= before.quantity) };
  });
}

// Spreads the points paying for a cart over the organizations selling it; each
// takes the rest of its total in cash.
function allot(orgs, points) {
  let left = points;
  return orgs.map(org => {
    const used = money(Math.min(org.total, left));
    left = money(left - used);
    return { ...org, points: used, cash: money(org.total - used) };
  });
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

// How a total is paid. With a cash method, points cover what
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
async function readTally(client, { body, userId, orgIds }) {
  const image = typeof body.image === 'string' ? body.image : null;
  const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
  if (!image && !message) throw new HttpError(400, 'Show or say what you picked up');
  if (image && image.length > MAX_IMAGE_CHARS) throw new HttpError(413, 'That picture is too large');

  const catalog = await loadCatalog(client, orgIds);
  if (catalog.length === 0) throw new HttpError(409, 'Nothing is for sale yet');
  const { lines } = await buyerHistory(client, { userId, orgIds });
  const context = [
    ...lines,
    '',
    'Store list (id | name | unit):',
    ...catalog.map(p => `${p.id} | ${p.name} | ${p.unit || 'each'}`),
    '',
    `Tally so far: ${JSON.stringify(cleanItems(body.items))}`,
    typeof body.last_reply === 'string' && `You last said: ${body.last_reply.slice(0, 500)}`,
    `The buyer says: ${message || '(nothing, they sent a photo)'}`,
  ].filter(Boolean).join('\n');
  const content = [
    ...(image ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } }] : []),
    { type: 'text', text: context },
  ];
  const read = await invokeModel(content, { system: TALLY_PROMPT, tool: TALLY_TOOL, modelId: MODEL_ID, inference: { max_tokens: 2000, effort: 'low' } });

  const known = cleanItems(read.items).filter(i => catalog.some(p => p.id === i.part_id && p.cost_per_unit !== null));
  const priced = priceByOrg(known, catalog);
  const seen = new Set(image ? read.items.filter(i => i.seen === true && known.some(k => k.part_id === i.part_id)).map(i => i.part_id) : []);
  if (await hasJoined(client, userId)) logChat({ user: userId, step: 'checkout', buyer: message || undefined, photo: !!image, cashier: read.reply });
  return {
    reply: typeof read.reply === 'string' ? read.reply : '',
    items: markShown(priced.flatMap(o => o.items), body.items, seen),
    seen: [...seen],
    box: await nextBox(client, orgIds),
    total: money(priced.reduce((sum, o) => sum + o.total, 0)),
  };
}

// What is known about a buyer, for the judgments made about them.
async function buyerHistory(client, { userId, orgId = null, orgIds }) {
  const { rows: [who] } = await client.query(
    `SELECT om.full_name, om.role, om.created_at, o.name AS organization
       FROM organization_members om JOIN organizations o ON o.id = om.organization_id
      WHERE om.cognito_user_id::text = $1
      ORDER BY (om.organization_id = $2::uuid) DESC NULLS LAST LIMIT 1`,
    [userId, orgId]
  );
  const { rows: [work] } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE COALESCE(state_text, '') NOT LIKE '{"type":"positive_sum.%') AS observations,
            (SELECT COUNT(*) FROM actions WHERE assigned_to::text = $1 AND status = 'completed') AS completed_actions
       FROM states WHERE captured_by::text = $1`,
    [userId]
  );
  const records = await loadRecords(client, orgIds);
  const points = await pointsAcross(client, userId, orgIds, records);
  const mine = records.purchases.filter(p => p.buyer === userId);
  const undone = mine.filter(p => p.undone_at).length;
  return {
    points,
    lines: [
      `Buyer: ${who?.full_name || 'unknown'}, ${who?.role || 'member'} of ${who?.organization || 'this organization'}, since ${who?.created_at ? new Date(who.created_at).toISOString().slice(0, 10) : 'unknown'}`,
      `Observations recorded: ${work.observations}. Actions completed: ${work.completed_actions}.`,
      `Earlier store purchases: ${mine.length - undone} stood, ${undone} undone.`,
    ],
  };
}

async function judgeAllowance(client, { userId, orgId, orgIds, balance, total }) {
  const { lines, points } = await buyerHistory(client, { userId, orgId, orgIds });
  try {
    const judged = await invokeModel([
      ...lines,
      `Points earned: ${points.earned}. Spent: ${points.spent}. Balance now: ${balance}.`,
      `This purchase: ${total} points.`,
    ].join('\n'), { system: ALLOWANCE_PROMPT, tool: ALLOWANCE_TOOL, modelId: MODEL_ID, inference: { max_tokens: 500, effort: 'low' } });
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

const recomputeCash = (client, orgId) => client.query(
  `WITH ordered_cash AS (
     SELECT id, -SUM(amount) OVER (ORDER BY transaction_date, created_at ROWS UNBOUNDED PRECEDING) AS running_balance
       FROM financial_records WHERE organization_id = $1 AND payment_method = 'Cash'
   )
   UPDATE financial_records fr SET balance_after = oc.running_balance FROM ordered_cash oc WHERE fr.id = oc.id`,
  [orgId]
);

// The money part of a purchase: a sale (money in, a negative amount) with the
// action every record has.
async function recordCash(client, { orgId, userId, amount, method, description, photoUrl }) {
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
  if (photoUrl) {
    await client.query('INSERT INTO state_photos (state_id, photo_url, photo_order) VALUES ($1, $2, 0)', [state.id, photoUrl]);
  }
  const { rows: [action] } = await client.query(
    `INSERT INTO actions (id, organization_id, title, status, created_by, updated_by, assigned_to,
       participants, required_tools, attachments, created_at, updated_at, completed_at)
     VALUES (gen_random_uuid(), $1, $2, 'completed', $3, $3, $3, '{}'::uuid[], '{}'::text[], '{}'::text[], NOW(), NOW(), $4)
     RETURNING id`,
    [orgId, description.slice(0, 80), userId, record.transaction_date]
  );
  await client.query('UPDATE financial_records SET action_id = $1 WHERE id = $2', [action.id, record.id]);
  if (method === 'Cash') await recomputeCash(client, orgId);
  return record.id;
}

// Takes a cash sale back off the books: the record with its note and action, as
// deleting it in Finances does.
async function removeCash(client, { recordId, orgId }) {
  const { rows: notes } = await client.query(
    `SELECT state_id FROM state_links WHERE entity_type = 'financial_record' AND entity_id::text = $1`, [recordId]
  );
  const { rows: [record] } = await client.query(
    'DELETE FROM financial_records WHERE id::text = $1 AND organization_id = $2 RETURNING action_id, payment_method',
    [recordId, orgId]
  );
  if (!record) return false;
  if (record.payment_method === 'Cash') await recomputeCash(client, orgId);
  for (const { state_id } of notes) await client.query('DELETE FROM states WHERE id = $1', [state_id]);
  if (record.action_id) {
    const { rows: affected } = await client.query(
      'DELETE FROM experience_components WHERE action_id = $1 RETURNING experience_id', [record.action_id]
    );
    if (affected.length) {
      await client.query(
        `DELETE FROM experiences e WHERE e.id = ANY($1::uuid[])
           AND NOT EXISTS (SELECT 1 FROM experience_components ec WHERE ec.experience_id = e.id)`,
        [affected.map(a => a.experience_id)]
      );
    }
    await client.query(`DELETE FROM state_links WHERE entity_type = 'action' AND entity_id = $1`, [record.action_id]);
    await client.query('DELETE FROM actions WHERE id = $1', [record.action_id]);
  }
  return true;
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
  ...(rows.some(r => r.box) && { box: rows.find(r => r.box).box }),
});

// The next box in turn: one for each checkout that has put cash in one.
async function nextBox(client, orgIds) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('checkout:box'))`);
  const { rows } = await client.query(
    'SELECT state_text FROM states WHERE organization_id = ANY($1::uuid[]) AND state_text LIKE $2',
    [orgIds, `${stateText(STATE_TYPES.PURCHASE, {}).slice(0, -1)}%`]
  );
  const used = new Set(rows.map(r => parseState(r.state_text)).filter(p => p?.box).map(p => p.checkout_id));
  return (used.size % CASH_BOXES) + 1;
}

// Makes the purchase. Returns { status: 'short' } when the points do not cover
// it and the buyer has to choose: cash, GCash, or a smaller tally.
async function confirm(client, { body, userId, orgIds }) {
  const checkoutId = String(body.checkout_id || '');
  if (!/^[0-9a-f-]{36}$/.test(checkoutId)) throw new HttpError(400, 'checkout_id is required');
  const cashMethod = body.cash_method || null;
  if (cashMethod && !CASH_METHODS.includes(cashMethod)) throw new HttpError(400, 'Pay in Cash or GCash');
  // use_points false: the buyer pays it all in cash or GCash and keeps their points.
  const usePoints = body.use_points !== false;
  if (!usePoints && !cashMethod) throw new HttpError(400, 'Choose Cash or GCash');
  const spendable = async () => (usePoints ? (await pointsAcross(client, userId, orgIds)).balance : 0);
  const cartTotal = orgs => money(orgs.reduce((sum, o) => sum + o.total, 0));
  const photoUrls = (Array.isArray(body.photo_urls) ? body.photo_urls : []).map(String).filter(u => u.startsWith('https://')).slice(0, 20);
  if (photoUrls.length === 0) throw new HttpError(400, 'Take a photo of what you are buying');
  const items = cleanItems(body.items);
  if (items.length === 0) throw new HttpError(400, 'The tally is empty');
  // Cash goes in a box, so it is photographed first.
  const cashPhotoUrl = String(body.cash_photo_url || '').startsWith('https://') ? String(body.cash_photo_url) : null;
  const cashImage = typeof body.cash_image === 'string' ? body.cash_image : null;
  if (cashImage && cashImage.length > MAX_IMAGE_CHARS) throw new HttpError(413, 'That picture is too large');
  const earlier = await purchaseByCheckout(client, userId, checkoutId);
  if (earlier.length) return done(earlier);

  // Judged before the transaction, so no lock is held while the model thinks.
  const quoted = priceByOrg(items, await loadCatalog(client, orgIds, items.map(i => i.part_id)));
  const balanceNow = await spendable();
  const allowance = split(cartTotal(quoted), balanceNow, cashMethod).below > 0
    ? await judgeAllowance(client, { userId, orgId: quoted[0].organization_id, orgIds, balance: balanceNow, total: cartTotal(quoted) })
    : null;
  const counted = cashMethod === 'Cash' && cashImage ? await countCash(cashImage) : null;

  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`checkout:${userId}`]);
    const again = await purchaseByCheckout(client, userId, checkoutId);
    if (again.length) {
      await client.query('ROLLBACK');
      return done(again);
    }

    const priced = priceByOrg(items, await loadCatalog(client, orgIds, items.map(i => i.part_id), true));
    const balance = await spendable();
    const paid = split(cartTotal(priced), balance, cashMethod);
    const allowed = allowance?.allowed ?? 0;
    if (paid.below > allowed) {
      await client.query('ROLLBACK');
      // What cash or GCash would have to cover.
      return { status: 'short', short: split(cartTotal(priced), balance, 'Cash').cash };
    }
    const orgs = allot(priced, paid.points);
    const inBox = cashMethod === 'Cash' && paid.cash > 0;
    if (inBox && !(cashPhotoUrl && counted)) throw new HttpError(400, 'Take a picture of your cash first');
    if (inBox && counted.total < paid.cash) {
      await client.query('ROLLBACK');
      return { status: 'cash_short', due: paid.cash, counted: counted.total, seen: counted.seen };
    }
    if (paid.below > 0) {
      for (const org of orgs) Object.assign(org, { allowance: allowance.allowed, allowance_reason: allowance.reason });
    }

    const box = inBox ? await nextBox(client, orgIds) : null;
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
          ? await recordCash(client, { orgId: org.organization_id, userId, amount: org.cash, method: cashMethod, description: `Sari Sari Store, paid part: ${summary}`, photoUrl: inBox ? cashPhotoUrl : null })
          : null,
        ...(org.allowance !== undefined && { allowance: org.allowance, allowance_reason: org.allowance_reason }),
        ...(inBox && org.cash > 0 && { box, cash_counted: counted.total, cash_seen: counted.seen }),
      };
      const { rows: [state] } = await client.query(
        `INSERT INTO states (organization_id, state_text, captured_by, captured_at)
         VALUES ($1, $2, $3, NOW()) RETURNING id`,
        [org.organization_id, stateText(STATE_TYPES.PURCHASE, purchase), userId]
      );
      for (const [order, url] of [...photoUrls, ...(inBox && org.cash > 0 ? [cashPhotoUrl] : [])].entries()) {
        await client.query('INSERT INTO state_photos (state_id, photo_url, photo_order) VALUES ($1, $2, $3)', [state.id, url, order]);
      }
      saved.push(purchase);
    }
    await client.query('COMMIT');
    return { ...done(saved), ...(inBox && { seen: counted.seen, counted: counted.total }) };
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
            ARRAY(SELECT sp.photo_url FROM state_photos sp WHERE sp.state_id = s.id ORDER BY sp.photo_order) AS photo_urls
       FROM states s
      WHERE s.organization_id = ANY($1::uuid[]) AND s.state_text LIKE $2
      ORDER BY s.captured_at DESC LIMIT 50`,
    [orgIds, `${stateText(STATE_TYPES.PURCHASE, {}).slice(0, -1)}%`]
  );
  return rows.map(({ state_text, ...row }) => ({ ...parseState(state_text), ...row }));
}

// Puts the stock and the points back, and removes the cash record.
async function undo(client, { userId, purchaseId }) {
  const orgIds = await reviewOrgs(client, userId);
  await client.query('BEGIN');
  try {
    const { rows: [row] } = await client.query(
      'SELECT state_text, organization_id FROM states WHERE id = $1 AND organization_id = ANY($2::uuid[]) FOR UPDATE',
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
      if (data.financial_record_id && await removeCash(client, { recordId: data.financial_record_id, orgId: row.organization_id })) {
        data.financial_record_id = null;
      }
      await client.query('UPDATE states SET state_text = $2, updated_at = NOW() WHERE id = $1',
        [purchaseId, stateText(STATE_TYPES.PURCHASE, { ...data, undone_at: new Date().toISOString(), undone_by: userId })]);
    }
    await client.query('COMMIT');
    return {};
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
      // The same route carries the chat after paying.
      return { statusCode: 200, data: Array.isArray(body.chat) ? await hostReply(client, { body, userId, orgIds }) : await readTally(client, { body, userId, orgIds }) };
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

module.exports = { handleCheckout, cleanItems, markShown, priceByOrg, split, allot };
