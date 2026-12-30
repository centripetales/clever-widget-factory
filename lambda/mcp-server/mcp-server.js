import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { withDbClient } from './db.js';
import { generateEmbedding } from './embeddings.js';
import {
  createAction, updateAction, createObservation, updateObservation, planToHtml,
  createSnapshot, updateSnapshot, deleteSnapshot,
  changeStock, createAsset, updateAsset, deletePart,
  createExperience, updateExperience, deleteExperience,
  createModel, linkModel, createMetric, createEntityMetric, deleteObservation, deleteMetric, updateMetric, createFinancialRecord, updateFinancialRecord, deleteFinancialRecord,
  findSimilarOrganizations, createOrganization, inviteUser, saveFinancialRecordPurchases, getTransactionAction, createTransactionAction,
  createPolicy, updatePolicy, setActionPolicies, createOffer, shareOffer, withdrawOffer,
} from './actions.js';
import { simulate, summarize, expectedPath, expectedOn, compareReadings } from './expectations.js';
import { registerAlmanacTools } from './almanac.js';

const SIMILARITY_THRESHOLD = 0.45;
const DEFAULT_LIMIT = 10;
const MAX_PHOTOS_PER_REQUEST = 5;
const S3_BUCKET_URL = 'https://cwf-dev-assets.s3.us-west-2.amazonaws.com';
// Some photo_url values are bare S3 keys; resolve them as the app's getImageUrl does.
const photoUrl = (u) => /^https?:\/\//.test(u) ? u : `${S3_BUCKET_URL}/${u.replace(/^\//, '')}`;

// Photos can only be attached from our own bucket (a key, or a URL under it):
// the server fetches them, and the app's image pipeline expects them there.
// Returns the keys to store, or an error result naming what was refused.
async function bucketPhotoKeys(urls) {
  const keys = urls.map((u) => {
    const key = u.startsWith(`${S3_BUCKET_URL}/`) ? u.slice(S3_BUCKET_URL.length + 1) : u;
    return /^\w[\w.\-/ %()]*$/.test(key) && !key.includes('..') ? key : null;
  });
  const outside = urls.filter((_, i) => keys[i] === null);
  if (outside.length > 0) {
    return { error: { content: [{ type: 'text', text: `Photos must be in the CWF photo bucket (a key, or a URL under ${S3_BUCKET_URL}). Not accepted: ${outside.join(', ')}. Nothing was saved.` }], isError: true } };
  }
  const missing = [];
  for (const key of keys) {
    const res = await fetch(photoUrl(key), { method: 'HEAD' }).catch(() => null);
    if (!res?.ok) missing.push(key);
  }
  if (missing.length > 0) {
    return { error: { content: [{ type: 'text', text: `No photo found in the bucket for: ${missing.join(', ')}. Nothing was saved.` }], isError: true } };
  }
  return { keys };
}

// The DB stores captured_at as a UTC instant. Returning that raw and letting
// the model guess at a timezone is exactly the bug this project already got
// bitten by once this session (UTC read as if it were Asia/Manila local
// time) — format explicitly here instead of trusting the caller to convert.
function formatManilaTime(utcDate) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(utcDate)) + ' PHT';
}

// Same reasoning as formatManilaTime: the caller (an LLM) has no reliable
// way to know "today's date" in the farm's timezone, so relative date words
// must be resolved here against the server's own clock, not guessed by the
// model. Manila has no DST, so subtracting whole days in UTC millis is safe.
function manilaDateString(date) {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
}

function resolveRelativeDate(relative) {
  const now = new Date();
  const today = manilaDateString(now);
  const daysAgo = (n) => manilaDateString(new Date(now.getTime() - n * 24 * 60 * 60 * 1000));
  switch (relative) {
    case 'today': return { from: today, to: today };
    case 'yesterday': { const y = daysAgo(1); return { from: y, to: y }; }
    case 'last_7_days': return { from: daysAgo(6), to: today };
    case 'last_30_days': return { from: daysAgo(29), to: today };
    default: return { from: today, to: today };
  }
}

// Models reliably ignore prose instructions telling them to use `relative`
// instead of writing dates into `query` (observed directly in production
// logs — a call literally arrived as query: "yesterday recent July 31"
// despite the tool description explicitly saying not to do that). Rather
// than keep hoping the caller behaves, detect temporal language in the
// query text itself and route around it server-side.
const TEMPORAL_PATTERNS = [
  [/\byesterday\b/i, 'yesterday'],
  [/\btoday\b/i, 'today'],
  [/\b(this week|last 7 days|past week|past 7 days)\b/i, 'last_7_days'],
  [/\b(this month|last 30 days|past month|past 30 days)\b/i, 'last_30_days'],
];

function detectRelativeFromQueryText(text) {
  if (!text) return null;
  for (const [pattern, relative] of TEMPORAL_PATTERNS) {
    if (pattern.test(text)) return relative;
  }
  return null;
}

// Shared by every search tool: relative words win, then explicit dates, then
// temporal language caught in the query text (see TEMPORAL_PATTERNS).
function resolveWindow(toolName, { query, relative, date_from, date_to }) {
  let resolvedFrom = date_from;
  let resolvedTo = date_to;
  let effectiveRelative = relative;
  if (!effectiveRelative && !date_from && !date_to) {
    effectiveRelative = detectRelativeFromQueryText(query);
    if (effectiveRelative) {
      console.log(`${toolName}: detected temporal language in query text ("${query}") -> relative=${effectiveRelative}`);
    }
  }
  if (effectiveRelative) {
    const r = resolveRelativeDate(effectiveRelative);
    resolvedFrom = r.from;
    resolvedTo = r.to;
  }
  const isDateMode = Boolean(resolvedFrom || resolvedTo);
  return {
    resolvedFrom: resolvedFrom || resolvedTo,
    resolvedTo: resolvedTo || resolvedFrom,
    isDateMode,
  };
}

// Similarity search matches content, not questions: a query phrased like
// what was recorded finds it; the person's question often doesn't.
const QUERY_AS_CONTENT =
  'Similarity search matches content, not questions: rewrite the question as descriptive keywords or a ' +
  'short sample claim of what would have been recorded, e.g. "doe in heat, estrus, mating with buck" ' +
  'instead of "when were the goats last in heat?".';

const NEEDS_QUERY_OR_DATES = {
  content: [{ type: 'text', text: 'Either query (topical search) or relative/date_from/date_to (date-range lookup) is required.' }],
  isError: true,
};

// Same two-mode search inputs for actions and financial records as for claims.
const SEARCH_INPUTS = {
  query: z.string().optional().describe(`Topical search, as descriptive keywords or a short sample of what was recorded. ${QUERY_AS_CONTENT} Ignored if relative/date_from/date_to given.`),
  relative: z.enum(['today', 'yesterday', 'last_7_days', 'last_30_days']).optional().describe('Preferred over date_from/date_to for anything phrased relative to today — resolved server-side in the farm\'s timezone (Asia/Manila).'),
  date_from: z.string().optional().describe('Start date YYYY-MM-DD (Asia/Manila, inclusive), for an explicit non-relative date only. Ignored if relative is given.'),
  date_to: z.string().optional().describe('End date YYYY-MM-DD (Asia/Manila, inclusive). Defaults to date_from if omitted. Ignored if relative is given.'),
  limit: z.number().int().min(1).max(25).optional().describe('Max results to return, default 10'),
};

const TWO_MODES =
  'Two modes, like search_claims — pick one:\n' +
  '1. Topical search: give `query` only, ranked by semantic similarity. ' + QUERY_AS_CONTENT + ' Do NOT put dates in the query.\n' +
  '2. Date-range lookup: `relative` for anything relative to today, or `date_from`/`date_to` for a specific named date. Returns everything in the window, newest first.';

// Actions the app creates for a financial record (Positive Sum) duplicate the
// record and are hidden in the app too — same filter as lambda/actions.
const NOT_FROM_TRANSACTION = `(NOT EXISTS (SELECT 1 FROM financial_records fr WHERE fr.action_id = a.id) AND NOT EXISTS (
  SELECT 1 FROM state_links tl JOIN states ts ON ts.id = tl.state_id
  WHERE tl.entity_type = 'action' AND tl.entity_id = a.id
    AND ts.state_text LIKE '{"type":"positive_sum.transaction_context"%'
))`;

// The actions the caller can see, given their orgs as the SQL parameter `orgs`:
// their orgs' own, and the proposed collaborations of an org one of their orgs
// is a member of (Positive Sum) — same rule as lambda/actions.
const VISIBLE_ACTION = (orgs) => `(a.organization_id = ANY(${orgs}::uuid[]) OR (
  a.organization_id IN (SELECT mo.organization_id FROM member_organizations mo WHERE mo.member_organization_id = ANY(${orgs}::uuid[]))
  AND EXISTS (
    SELECT 1 FROM state_links pl JOIN states ps ON ps.id = pl.state_id
    WHERE pl.entity_type = 'action' AND pl.entity_id = a.id
      AND ps.state_text LIKE '{"type":"positive_sum.collaboration"%'
  )
))`;

// What an observation can be linked to through the connector — the same as
// the observation screen's Link Asset (assets) and linked action.
const LINK = z.object({
  entity_type: z.enum(['action', 'tool', 'part', 'organization', 'financial_record', 'existing_state']).describe(
    'financial_record: a note on that financial transaction (it shows under Notes on its page); ' +
    'existing_state: this observation is the action\'s existing state (how things were when it was taken); ' +
    'entity_id is the action'),
  entity_id: z.string(),
});

// An existing_state link points at an action and always comes with the
// ordinary action link. Returns the links to look up (existing_state as the
// action it points at) and the links to save.
function withExistingStates(links) {
  const lookup = links.map((l) => (l.entity_type === 'existing_state' ? { ...l, entity_type: 'action' } : l))
    .filter((l, i, all) => all.findIndex((o) => sameLink(o, l)) === i);
  const existing = links.filter((l) => l.entity_type === 'existing_state')
    .map(({ entity_type, entity_id }) => ({ entity_type, entity_id }));
  return { lookup, existing };
}

// The links that exist in the caller's orgs, with names for the reply.
async function findLinkTargets(client, links, orgIds) {
  if (links.length === 0) return [];
  return (await client.query(
    `SELECT 'action' AS entity_type, a.id::text AS entity_id, a.title AS name FROM actions a
       WHERE a.id::text = ANY($1::text[]) AND ${VISIBLE_ACTION('$2')}
     UNION ALL
     SELECT 'tool', id::text, name FROM tools WHERE id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])
     UNION ALL
     SELECT 'part', id::text, name FROM parts
       WHERE removed_at IS NULL AND id::text = ANY($1::text[]) AND (organization_id = ANY($2::uuid[]) OR created_by_organization_id = ANY($2::uuid[]))
     UNION ALL
     SELECT 'organization', id::text, name FROM organizations WHERE id::text = ANY($1::text[]) AND is_active
     UNION ALL
     SELECT 'financial_record', fr.id::text,
       left(COALESCE((SELECT ds.state_text FROM state_links dl JOIN states ds ON ds.id = dl.state_id
         WHERE dl.entity_id = fr.id AND dl.entity_type = 'financial_record' ORDER BY ds.created_at, ds.id LIMIT 1), 'financial transaction'), 80)
       FROM financial_records fr WHERE fr.id::text = ANY($1::text[]) AND fr.organization_id = ANY($2::uuid[])`,
    [links.map((l) => l.entity_id), orgIds]
  )).rows;
}

// Metric values for an observation of something with metrics (a tool, part,
// action or organization it is linked to), like the observation screen's
// Metrics section. search_assets lists a tool's or part's metrics; get_metric_history any metric's readings.
const METRIC_VALUES = z.array(z.object({
  metric_id: z.string(),
  value: z.union([z.string(), z.number()]).describe('The reading; a number unless the metric is text'),
})).describe('Metric values, for metrics of something the observation is linked to (search_assets lists a tool\'s or part\'s metrics)');

// A metric's free text, the Details box in the app.
const METRIC_DETAILS = 'Why it is tracked, how to measure it so readings are taken the same way, and how to read it: ' +
  'e.g. whether a day\'s readings add up (eggs collected), average (temperature) or the latest counts.';

// The active metrics of these tools in the caller's orgs.
async function findToolMetrics(client, toolIds, orgIds) {
  if (toolIds.length === 0) return [];
  return (await client.query(
    `SELECT metric_id::text AS metric_id, tool_id::text AS tool_id, name, unit, value_type, min_value, max_value, details
     FROM metrics
     WHERE tool_id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[]) AND active IS NOT FALSE
     ORDER BY created_at`,
    [toolIds, orgIds]
  )).rows;
}

// The active metrics of these entities ({ entity_type, entity_id }) in the caller's orgs.
async function findEntityMetrics(client, entities, orgIds) {
  if (entities.length === 0) return [];
  return (await client.query(
    `SELECT metric_id::text AS metric_id, entity_type, entity_id::text AS entity_id, tool_id::text AS tool_id, name, unit, value_type, min_value, max_value, details
     FROM metrics
     WHERE (entity_type, entity_id::text) IN (SELECT t, i FROM unnest($1::text[], $2::text[]) AS e(t, i))
       AND organization_id = ANY($3::uuid[]) AND active IS NOT FALSE
     ORDER BY created_at`,
    [entities.map((e) => e.entity_type), entities.map((e) => e.entity_id), orgIds]
  )).rows;
}

// An entity a metric or model can be about, if the caller's orgs can use it
// (a vendor's part is usable by the org that added it, any organization by anyone).
const ENTITY_QUERIES = {
  tool: 'SELECT id::text AS id, name, organization_id FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])',
  part: 'SELECT id::text AS id, name, organization_id FROM parts WHERE removed_at IS NULL AND id::text = $1 AND (organization_id = ANY($2::uuid[]) OR created_by_organization_id = ANY($2::uuid[]))',
  action: 'SELECT id::text AS id, title AS name, organization_id FROM actions WHERE id::text = $1 AND organization_id = ANY($2::uuid[])',
  state: "SELECT id::text AS id, left(coalesce(state_text, ''), 60) AS name, organization_id FROM states WHERE id::text = $1 AND organization_id = ANY($2::uuid[])",
  experience: "SELECT id::text AS id, 'experience of ' || entity_type AS name, organization_id FROM experiences WHERE id::text = $1 AND organization_id = ANY($2::uuid[])",
  organization: 'SELECT id::text AS id, name, id AS organization_id FROM organizations WHERE id::text = $1 AND is_active AND $2::uuid[] IS NOT NULL',
};
async function findEntity(client, entityType, entityId, orgIds) {
  const row = (await client.query(ENTITY_QUERIES[entityType], [entityId, orgIds])).rows[0];
  return row && { entity_type: entityType, ...row };
}

// One metric and what it is about (a tool, part, action, organization or state), in the caller's orgs.
async function findMetric(client, metricId, orgIds) {
  return (await client.query(
    `SELECT m.metric_id::text AS metric_id, m.name, m.unit, m.value_type, m.min_value, m.max_value, m.benchmark_value, m.details, m.organization_id, m.active,
            m.entity_type, m.entity_id::text AS entity_id, m.tool_id::text AS tool_id,
            COALESCE(t.name, p.name, a.title, o.name, left(s.state_text, 60)) AS tool_name
     FROM metrics m
     LEFT JOIN tools t ON m.entity_type = 'tool' AND t.id = m.entity_id
     LEFT JOIN parts p ON m.entity_type = 'part' AND p.id = m.entity_id
     LEFT JOIN actions a ON m.entity_type = 'action' AND a.id = m.entity_id
     LEFT JOIN organizations o ON m.entity_type = 'organization' AND o.id = m.entity_id
     LEFT JOIN states s ON m.entity_type = 'state' AND s.id = m.entity_id
     WHERE m.metric_id::text = $1 AND m.organization_id = ANY($2::uuid[])`,
    [metricId, orgIds]
  )).rows[0];
}

const describeMetric = (m) => ({
  metric_id: m.metric_id, name: m.name,
  ...(m.entity_type === 'tool'
    ? { tool: m.tool_name, tool_id: m.tool_id }
    : { entity: { type: m.entity_type, id: m.entity_id, name: m.tool_name } }),
  ...Object.fromEntries(['unit', 'value_type', 'min_value', 'max_value', 'benchmark_value', 'details'].filter((k) => m[k] !== null).map((k) => [k, m[k]])),
});

// Every reading of a metric, oldest first, with the observation's claim.
async function findReadings(client, metricId, orgIds) {
  return (await client.query(
    `SELECT s.id::text AS observation_id, s.captured_at, ms.value, COALESCE(NULLIF(om.full_name, ''), s.captured_by::text) AS captured_by, c.claim
     FROM metric_snapshots ms
     JOIN states s ON s.id = ms.state_id
     LEFT JOIN organization_members om ON s.captured_by::text = om.cognito_user_id::text AND s.organization_id = om.organization_id
     LEFT JOIN LATERAL (
       SELECT cp.content->>'content' AS claim FROM state_perspectives cp
       WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
     ) c ON true
     WHERE ms.metric_id::text = $1 AND s.organization_id = ANY($2::uuid[])
     ORDER BY s.captured_at`,
    [metricId, orgIds]
  )).rows;
}

const NOT_A_METRIC = (id) => ({
  content: [{ type: 'text', text: `No metric ${id} in your organizations — get_asset lists a tool's or part's metrics.` }],
  isError: true,
});

const refuse = (text) => ({ content: [{ type: 'text', text }], isError: true });

// SQL for "policy p is shared with one of these organizations, or with one they are
// members of": a share its own organization made and has not ended.
const POLICY_SHARED_WITH = (orgs) => `EXISTS (
       SELECT 1 FROM state_links pl
         JOIN states sh ON sh.id = pl.state_id AND sh.organization_id = p.organization_id
         JOIN state_links ol ON ol.state_id = pl.state_id AND ol.entity_type = 'organization'
        WHERE pl.entity_type = 'policy' AND pl.entity_id = p.id
          AND (ol.entity_id = ANY(${orgs}::uuid[])
            OR ol.entity_id IN (SELECT mo.organization_id FROM member_organizations mo WHERE mo.member_organization_id = ANY(${orgs}::uuid[])))
          AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = pl.state_id))`;

// The policies of these organizations with their state and what they rest on;
// an observation source outside them is listed by id only. With a limit: at
// most that many, those in `first` ahead of those whose state is closest to the
// `vectors`, then the most recently changed, each row giving the total. With
// `shared`, also those other organizations share with these.
async function findPolicies(client, orgIds, { status, limit, first, vectors, assetIds, shared } = {}) {
  const params = [orgIds, status || null];
  if (limit) params.push(first || [], limit, vectors || [], assetIds || []);
  return (await client.query(
    `SELECT p.id::text AS policy_id, p.title, p.description_text AS text, p.reasoning, p.status, o.name AS organization,${shared ? `
       NOT (p.organization_id = ANY($1::uuid[])) AS shared_with_you,` : ''}
       p.state_id::text AS state_id, (SELECT ds.state_text FROM states ds WHERE ds.id = p.state_id) AS state,
       (SELECT COALESCE(json_agg(json_build_object('observation_id', ps.state_id, 'captured_at', s.captured_at,
                 'claim', c.claim, 'text', LEFT(s.state_text, 300)) ORDER BY ps.created_at, ps.id), '[]')
        FROM policy_sources ps
        LEFT JOIN states s ON s.id = ps.state_id AND s.organization_id = ANY($1::uuid[])
        LEFT JOIN LATERAL (
          SELECT cp.content->>'content' AS claim FROM state_perspectives cp
          WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
        ) c ON true
        WHERE ps.policy_id = p.id AND ps.state_id IS NOT NULL) AS observations,
       ARRAY(SELECT ps.experience_id::text FROM policy_sources ps
        WHERE ps.policy_id = p.id AND ps.experience_id IS NOT NULL ORDER BY ps.created_at, ps.id) AS experience_ids,
       (SELECT COALESCE(json_agg(json_build_object('asset_id', al.entity_id::text, 'type', al.entity_type, 'name', COALESCE(at.name, ap.name))
                 ORDER BY COALESCE(at.name, ap.name)), '[]')
        FROM state_links al
        LEFT JOIN tools at ON al.entity_type = 'tool' AND at.id = al.entity_id
        LEFT JOIN parts ap ON al.entity_type = 'part' AND ap.id = al.entity_id
        WHERE al.state_id = p.state_id AND al.entity_type IN ('tool', 'part')) AS assets${limit ? `,
       COUNT(*) OVER () AS total` : ''}
     FROM policy p JOIN organizations o ON o.id = p.organization_id
     WHERE (p.organization_id = ANY($1::uuid[])${shared ? ` OR ${POLICY_SHARED_WITH('$1')}` : ''}) AND ($2::text IS NULL OR p.status = $2)
     ORDER BY ${limit ? `(p.id::text = ANY($3::text[])) DESC,
       EXISTS (SELECT 1 FROM state_links al WHERE al.state_id = p.state_id AND al.entity_type IN ('tool', 'part')
         AND al.entity_id::text = ANY($6::text[])) DESC,
       (SELECT MAX(1 - (ue.embedding <=> v::vector)) FROM unified_embeddings ue, unnest($5::text[]) AS v
         WHERE ue.entity_type = 'state' AND ue.entity_id = p.state_id) DESC NULLS LAST,
       p.updated_at DESC LIMIT $4` : 'o.name, p.title'}`,
    params
  )).rows;
}

// A row of findPolicies, leaving out what it does not have.
const describeFoundPolicy = ({ observations, experience_ids, reasoning, total, state_id, state, assets, shared_with_you, ...policy }) => ({
  ...policy,
  ...(shared_with_you && { shared_with_you }),
  ...(state_id && { state_id, state }),
  ...(assets?.length > 0 && { assets }),
  ...(reasoning && { reasoning }),
  ...(observations?.length > 0 && { observations: observations.map((o) => ({
    observation_id: o.observation_id,
    ...(o.captured_at && { captured_at_manila: formatManilaTime(o.captured_at) }),
    ...(o.claim ? { claim: o.claim } : o.text && { text_start: o.text }),
  })) }),
  ...(experience_ids?.length > 0 && { experience_ids }),
});

const POLICY_IDS = z.array(z.string()).optional();
const POLICY_IDS_HELP = 'The saved policies the plan draws on, including any it deliberately departs from (the plan says how)';
const PLAN_LINKS = 'links written as [label](https://…) become clickable';

// Why these policies cannot be linked to an action of this org, or null: each
// must be one of its policies, and a retired one only if already linked.
async function unlinkablePolicy(client, policyIds, orgId, actionId = null) {
  if (policyIds.length === 0) return null;
  const rows = (await client.query(
    `SELECT p.id::text AS policy_id, p.title, p.status,
            EXISTS (SELECT 1 FROM action_policies ap WHERE ap.policy_id = p.id AND ap.action_id::text = $3) AS linked
     FROM policy p WHERE p.id::text = ANY($1::text[]) AND p.organization_id = $2`,
    [policyIds, orgId, actionId]
  )).rows;
  const missing = policyIds.find((id) => !rows.some((r) => r.policy_id === id));
  if (missing) return `No policy ${missing} in the action's organization — find it with list_policies.`;
  const retired = rows.find((r) => r.status === 'deprecated' && !r.linked);
  return retired ? `"${retired.title}" is retired, so it cannot be newly linked.` : null;
}

// A saved policy as the policies service answers with it.
const describePolicy = (p) => ({
  policy_id: p.id, title: p.title, text: p.description_text, ...(p.reasoning && { reasoning: p.reasoning }),
  ...(p.state_id && { state_id: p.state_id, state: p.state }), status: p.status,
  observation_ids: p.observation_ids, experience_ids: p.experience_ids,
});

// Saves each value through the snapshots service, as the app does after the
// observation itself: updates a reading already there, adds a new one, and a
// blank value removes it. Each metric reports its own result.
async function saveMetrics({ cognitoUserId, orgId, observationId, metrics, known, existing = [] }) {
  const results = [];
  for (const { metric_id, value } of metrics) {
    const name = known.find((m) => m.metric_id === metric_id).name;
    const text = String(value).trim();
    const snapshot = existing.find((s) => s.metric_id === metric_id);
    try {
      if (snapshot && text === '') await deleteSnapshot({ cognitoUserId, orgId, snapshotId: snapshot.snapshot_id });
      else if (snapshot) await updateSnapshot({ cognitoUserId, orgId, snapshotId: snapshot.snapshot_id, value: text });
      else if (text !== '') await createSnapshot({ cognitoUserId, orgId, observationId, metricId: metric_id, value: text });
      results.push({ metric: name, value: text || null, result: 'saved' });
    } catch (err) {
      results.push({ metric: name, value: text, result: `not saved: ${err.message}` });
    }
  }
  return results;
}

const unknownMetrics = (ids) => ({
  content: [{ type: 'text', text: `These metric_ids are not metrics of anything the observation is linked to: ${ids.join(', ')}. search_assets lists each tool's and part's metrics.` }],
  isError: true,
});

const sameLink = (a, b) => a.entity_type === b.entity_type && String(a.entity_id) === String(b.entity_id);

const notFound = (missing) => ({
  content: [{ type: 'text', text: `Not found in your organizations: ${missing.map((l) => `${l.entity_type} ${l.entity_id}`).join(', ')} — check the ids with search_actions / search_assets.` }],
  isError: true,
});

// A day a membership started or ended, in the farm's calendar; recorded as
// the start (joined) or end (left) of that day, Asia/Manila.
const MEMBERSHIP_DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date, YYYY-MM-DD');
const dayStart = (day) => `${day}T00:00:00+08:00`;
const dayEnd = (day) => `${day}T23:59:59+08:00`;

const PHOTO_URLS = z.array(z.string()).max(50)
  .describe('Photos already in the CWF photo bucket: S3 keys, or URLs under the bucket. Other links are refused.');

const CAPTURED_AT = z.string().datetime({ offset: true })
  .describe('When it was observed, ISO 8601 with offset, e.g. 2026-11-02T08:30:00+08:00. Leave out for now.');

// Turns people's names into the member user_ids the app stores, within one
// org; throws with the member list when a name matches no one or several.
async function memberResolver(orgId, names) {
  const members = names.filter(Boolean).length === 0 ? [] : await withDbClient(async (client) => (await client.query(
    `SELECT user_id::text AS user_id, full_name FROM organization_members
     WHERE organization_id = $1 AND is_active = true AND user_id IS NOT NULL`,
    [orgId]
  )).rows);
  return (name) => {
    const exact = members.filter((m) => m.full_name?.trim().toLowerCase() === name.trim().toLowerCase());
    const partial = members.filter((m) => m.full_name?.toLowerCase().includes(name.trim().toLowerCase()));
    const found = exact.length === 1 ? exact : partial;
    if (found.length === 1) return found[0].user_id;
    throw new Error(found.length === 0
      ? `No active member named "${name}". Members: ${members.map((m) => m.full_name).join(', ')}`
      : `"${name}" matches ${found.map((m) => m.full_name).join(', ')} — ask which one.`);
  };
}

const NOT_A_MEMBER = {
  content: [{ type: 'text', text: 'You are not an active member of any CWF organization, so there is no farm data to show.' }],
  isError: true,
};

// Assets (tools and parts) as the app's forms have them. Container,
// Infrastructure and Field tools are areas other assets can be in; a System
// is made of other assets (and Systems), linked by part_of observations.
const TOOL_CATEGORIES = ['Hand Tools', 'Electric Tool', 'Other', 'Container', 'Infrastructure', 'Biological', 'Field', 'System'];
const AREA_CATEGORIES = ['Container', 'Infrastructure', 'Field'];
const PART_ONLY = ['minimum_quantity', 'unit', 'cost_per_unit', 'sellable'];
const TOOL_ONLY = ['category', 'serial_number'];
const ASSET_FIELDS = {
  description: z.string().nullable().optional().describe('What it is: brand, model, size, condition'),
  category: z.enum(TOOL_CATEGORIES).nullable().optional().describe('Tools only. Container, Infrastructure or Field makes it an area other assets can be in; System makes it something other assets are part of (link_assets)'),
  serial_number: z.string().nullable().optional().describe('Tools only. What is written on it or its marker (a stake, a number painted on a tree); unique among tools in use'),
  area_id: z.string().nullable().optional().describe('The area it is in: the asset_id of a Container, Infrastructure or Field tool (search_assets)'),
  storage_location: z.string().nullable().optional().describe('Where exactly within the area, e.g. "top shelf, left"'),
  accountable_person: z.string().nullable().optional().describe('Name of the person accountable for it; only leadership and admins can set it, as in the app'),
  minimum_quantity: z.number().min(0).nullable().optional().describe('Parts only. Below this it shows as low stock'),
  unit: z.string().optional().describe('Parts only, e.g. "pieces", "kg", "liters"'),
  cost_per_unit: z.number().min(0).nullable().optional().describe('Parts only, in pesos'),
  sellable: z.boolean().optional().describe('Parts only. Whether it is sold'),
};
const ASSET_LINK = (id) => `https://stargazer-farm.com/combined-assets/${id}/details`;

// The caller's role in an org; the app lets contributors, leadership and
// admins add and edit assets, and only leadership and admins choose who is
// accountable.
async function memberRole(cognitoUserId, orgId) {
  return withDbClient(async (client) => (await client.query(
    `SELECT role FROM organization_members WHERE cognito_user_id::text = $1 AND organization_id = $2 AND is_active = true`,
    [cognitoUserId, orgId]
  )).rows[0]?.role);
}

// The parts among these ids, in these orgs (any org when null: a superadmin), with how much history
// each has (stock changes, orders and purchase lines: a part with any is removed, not deleted).
async function partsWithHistory(ids, orgIds) {
  return withDbClient(async (client) => (await client.query(
    `SELECT p.id::text AS id, p.organization_id, p.name, p.removed_at,
            (SELECT COUNT(*) FROM parts_history h WHERE h.part_id = p.id) AS history_count,
            (SELECT COUNT(*) FROM parts_orders o WHERE o.part_id = p.id) AS order_count,
            (SELECT COUNT(*) FROM financial_record_items f WHERE f.part_id = p.id) AS purchase_count
     FROM parts p WHERE p.id::text = ANY($1::text[]) AND ($2::uuid[] IS NULL OR p.organization_id = ANY($2::uuid[]))`,
    [ids, orgIds]
  )).rows);
}

// One page of a listing, with where it stands: total is every match, not just this page.
function pageOf(items, total, page, size, key) {
  return { page, page_size: size, total: Number(total), has_more: page * size < Number(total), [key]: items };
}

// Superadmin: an active admin in more than one organization (the same signal
// the experiences service uses).
async function isSuperadmin(cognitoUserId) {
  return withDbClient(async (client) => Number((await client.query(
    `SELECT COUNT(*) AS n FROM organization_members WHERE cognito_user_id::text = $1 AND role = 'admin' AND is_active = true`,
    [cognitoUserId]
  )).rows[0]?.n) > 1);
}

// Moves an action, and the observations that belong only to it, to another
// organization. Whatever else is attached belongs to the old organization
// (people, assets, policies, expenses, observations about other things), so
// the move is refused, naming it, until that is cleared. Returns { refused }
// or { moved_observations }.
async function moveActionToOrg({ actionId, toOrgId }) {
  return withDbClient(async (client) => {
    const action = (await client.query(
      `SELECT assigned_to, participants, asset_id, required_tools, required_stock FROM actions WHERE id::text = $1`,
      [actionId]
    )).rows[0];
    const has = (v) => (Array.isArray(v) ? v.length > 0 : v != null && v !== '' && !(typeof v === 'object' && Object.keys(v).length === 0));
    // People can come along when they are already members of the target organization.
    const people = [action.assigned_to, ...(action.participants || [])].filter(has).map(String);
    const members = people.length === 0 ? [] : (await client.query(
      `SELECT cognito_user_id::text AS id FROM organization_members WHERE organization_id::text = $1 AND cognito_user_id::text = ANY($2::text[])`,
      [toOrgId, people]
    )).rows.map((r) => r.id);
    const strangers = people.filter((id) => !members.includes(id));
    const attached = [
      strangers.length > 0 && 'an assignee or participants who are not members of the target organization', has(action.asset_id) && 'an asset',
      has(action.required_tools) && 'required tools', has(action.required_stock) && 'required stock',
    ].filter(Boolean);
    if ((await client.query(`SELECT 1 FROM action_policies WHERE action_id::text = $1 LIMIT 1`, [actionId])).rows.length > 0) attached.push('linked policies');
    if ((await client.query(`SELECT 1 FROM financial_records WHERE action_id::text = $1 LIMIT 1`, [actionId])).rows.length > 0) attached.push('an expense');
    const own = (await client.query(
      `SELECT sl.state_id::text AS id,
              EXISTS (SELECT 1 FROM state_links o WHERE o.state_id = sl.state_id
                        AND NOT (o.entity_type IN ('action', 'existing_state') AND o.entity_id::text = $1)) AS shared
       FROM state_links sl WHERE sl.entity_type IN ('action', 'existing_state') AND sl.entity_id::text = $1
       GROUP BY sl.state_id`,
      [actionId]
    )).rows;
    if (own.some((s) => s.shared)) attached.push('observations that are also about something else');
    if (attached.length > 0) {
      return { refused: `Not moved: the action has ${attached.join(', ')} in its current organization. Clear or move those first (update_action with them cleared), then move it.` };
    }
    const stateIds = own.map((s) => s.id);
    await client.query('BEGIN');
    try {
      await client.query(`UPDATE actions SET organization_id = $2 WHERE id::text = $1`, [actionId, toOrgId]);
      if (stateIds.length > 0) await client.query(`UPDATE states SET organization_id = $2 WHERE id::text = ANY($1::text[])`, [stateIds, toOrgId]);
      await client.query(
        `UPDATE unified_embeddings SET organization_id = $3
         WHERE (entity_type = 'action' AND entity_id::text = $1) OR (entity_type = 'state' AND entity_id::text = ANY($2::text[]))`,
        [actionId, stateIds, toOrgId]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
    return { moved_observations: stateIds.length };
  });
}

// The fields given, as the parts and tools service takes them, in one org.
// Throws when a field doesn't fit the type, the area isn't one, or the
// caller may not do this.
async function assetChanges({ type, fields, orgId, cognitoUserId }) {
  const wrong = Object.keys(fields).filter((k) => fields[k] !== undefined && (type === 'tool' ? PART_ONLY : TOOL_ONLY).includes(k));
  if (wrong.length > 0) throw new Error(`${wrong.join(', ')} ${wrong.length === 1 ? 'is' : 'are'} not for a ${type}.`);
  const role = await memberRole(cognitoUserId, orgId);
  if (!['contributor', 'leadership', 'admin'].includes(role)) throw new Error('Only contributors, leadership and admins can add or edit assets.');
  const { area_id, accountable_person, ...rest } = fields;
  const changes = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  if (area_id) {
    const area = await withDbClient(async (client) => (await client.query(
      `SELECT id FROM tools WHERE id::text = $1 AND organization_id = $2 AND category = ANY($3::text[]) AND status::text NOT IN ('removed', 'concluded')`,
      [area_id, orgId, AREA_CATEGORIES]
    )).rows[0]);
    if (!area) throw new Error(`${area_id} is not an area in this organization (a Container, Infrastructure or Field tool).`);
  }
  if (area_id !== undefined) changes.parent_structure_id = area_id;
  if (accountable_person !== undefined) {
    if (!['leadership', 'admin'].includes(role)) throw new Error('Only leadership and admins can choose who is accountable.');
    changes.accountable_person_id = accountable_person ? (await memberResolver(orgId, [accountable_person]))(accountable_person) : null;
  }
  return changes;
}

// The Systems an asset is part of, and the assets it is made of: each a
// part_of observation linked to the System (part_of) and the member (tool or
// part), from when it was recorded until a later observation ends it (an
// 'ends' link to it). Ended ones are kept as former.
const ENDED_AT = (startRef) => `LEFT JOIN LATERAL (
  SELECT es.captured_at FROM state_links e JOIN states es ON es.id = e.state_id
  WHERE e.entity_type = 'ends' AND e.entity_id = ${startRef}
  ORDER BY es.captured_at LIMIT 1
) ended ON true`;

// What your organizations share out: a state linking the tool or part to
// another organization, until a later observation ends it (an 'ends' link),
// as the app's sharing does. $1 is the caller's organizations.
const SHARES_FROM = `FROM states sh
  JOIN state_links ent ON ent.state_id = sh.id AND ent.entity_type IN ('tool', 'part')
  JOIN state_links tgt ON tgt.state_id = sh.id AND tgt.entity_type = 'organization'
  JOIN organizations o ON o.id::text = tgt.entity_id::text
  WHERE sh.organization_id = ANY($1::uuid[]) AND sh.organization_id::text <> tgt.entity_id::text
    AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = sh.id)`;

async function findMemberships(client, assetId, orgIds) {
  const parents = (await client.query(
    `SELECT DISTINCT t.id::text AS asset_id, t.name, js.captured_at AS since, ended.captured_at AS until
     FROM state_links m
     JOIN state_links p ON p.state_id = m.state_id AND p.entity_type = 'part_of'
     JOIN states js ON js.id = m.state_id AND js.organization_id = ANY($2::uuid[])
     JOIN tools t ON t.id = p.entity_id
     ${ENDED_AT('js.id')}
     WHERE m.entity_type IN ('tool', 'part') AND m.entity_id::text = $1
     ORDER BY since`,
    [assetId, orgIds]
  )).rows;
  const children = (await client.query(
    `SELECT DISTINCT m.entity_id::text AS asset_id, m.entity_type AS type, COALESCE(t.name, pt.name) AS name,
            js.captured_at AS since, ended.captured_at AS until
     FROM state_links p
     JOIN state_links m ON m.state_id = p.state_id AND m.entity_type IN ('tool', 'part')
     JOIN states js ON js.id = p.state_id AND js.organization_id = ANY($2::uuid[])
     LEFT JOIN tools t ON m.entity_type = 'tool' AND t.id = m.entity_id
     LEFT JOIN parts pt ON m.entity_type = 'part' AND pt.id = m.entity_id
     ${ENDED_AT('js.id')}
     WHERE p.entity_type = 'part_of' AND p.entity_id::text = $1
     ORDER BY since`,
    [assetId, orgIds]
  )).rows;
  const dated = ({ since, until, ...rest }) => ({
    ...rest, since: formatManilaTime(since), ...(until && { until: formatManilaTime(until) }),
  });
  return {
    partOf: parents.filter((r) => !r.until).map(dated),
    formerlyPartOf: parents.filter((r) => r.until).map(dated),
    components: children.filter((r) => !r.until).map(dated),
    formerComponents: children.filter((r) => r.until).map(dated),
  };
}

// Experiences: a write-up on one tool or part of initial states, actions
// and final states (S → A → S'), each pointing at an existing observation or
// action. Any leg may be empty. The write-up holds no text of its own.
const LEGS = { initial_state: 'initial_states', action: 'actions', final_state: 'final_states' };
const LEG_ORDER = `CASE ec.component_type WHEN 'initial_state' THEN 1 WHEN 'action' THEN 2 ELSE 3 END`;

// Summaries of the experiences matching the filters, newest first, each
// with a short label per component (claim, start of the note, or action
// title), and how many match in all.
async function findExperiences(client, { orgIds, assetId, observationIds, actionIds, from, to, limit }) {
  const params = [orgIds];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const where = ['e.organization_id = ANY($1::uuid[])'];
  if (assetId) where.push(`e.entity_id::text = ${add(assetId)}`);
  if (observationIds?.length || actionIds?.length) {
    where.push(`EXISTS (SELECT 1 FROM experience_components fc WHERE fc.experience_id = e.id
      AND (fc.state_id::text = ANY(${add(observationIds || [])}::text[]) OR fc.action_id::text = ANY(${add(actionIds || [])}::text[])))`);
  }
  if (from) {
    where.push(`e.created_at >= (${add(from)}::date::timestamp AT TIME ZONE 'Asia/Manila')
      AND e.created_at < ((${add(to)}::date + 1)::timestamp AT TIME ZONE 'Asia/Manila')`);
  }
  const experiences = (await client.query(
    `SELECT e.id::text AS experience_id, e.entity_type AS type, e.entity_id::text AS asset_id,
            COALESCE(t.name, p.name) AS asset, e.created_at, e.closed_at, om.full_name AS written_by,
            COUNT(*) OVER () AS total
     FROM experiences e
     LEFT JOIN tools t ON e.entity_type = 'tool' AND t.id = e.entity_id
     LEFT JOIN parts p ON e.entity_type = 'part' AND p.id = e.entity_id
     LEFT JOIN organization_members om ON om.id = e.created_by
     WHERE ${where.join(' AND ')}
     ORDER BY e.created_at DESC
     LIMIT ${add(limit)}`,
    params
  )).rows;
  if (experiences.length === 0) return { total: 0, experiences: [] };
  const components = (await client.query(
    `SELECT ec.experience_id::text AS experience_id, ec.component_type,
            COALESCE(c.claim, LEFT(s.state_text, 150), a.title) AS label
     FROM experience_components ec
     LEFT JOIN states s ON s.id = ec.state_id
     LEFT JOIN actions a ON a.id = ec.action_id
     LEFT JOIN LATERAL (
       SELECT cp.content->>'content' AS claim FROM state_perspectives cp
       WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
     ) c ON true
     WHERE ec.experience_id::text = ANY($1::text[])
     ORDER BY ${LEG_ORDER}, COALESCE(s.captured_at, a.completed_at, ec.created_at)`,
    [experiences.map((e) => e.experience_id)]
  )).rows;
  return {
    total: Number(experiences[0].total),
    experiences: experiences.map(({ total, created_at, closed_at, type, asset_id, asset, ...e }) => {
      const mine = components.filter((c) => c.experience_id === e.experience_id);
      return {
        ...e,
        asset: asset_id ? { asset_id, type, name: asset } : null,
        written_at_manila: formatManilaTime(created_at),
        open: !closed_at,
        ...Object.fromEntries(Object.entries(LEGS).map(([type, leg]) => [leg, mine.filter((c) => c.component_type === type).map((c) => c.label)])),
      };
    }),
  };
}

// The observations and actions that exist in the caller's orgs, of those given.
async function missingComponents(client, { observationIds, actionIds }, orgIds) {
  const found = (await client.query(
    `SELECT id::text AS id FROM states WHERE id::text = ANY($1::text[]) AND organization_id = ANY($3::uuid[])
       AND ${NOT_A_POLICY_STATE('states')}
     UNION ALL
     SELECT id::text FROM actions WHERE id::text = ANY($2::text[]) AND organization_id = ANY($3::uuid[])`,
    [observationIds, actionIds, orgIds]
  )).rows.map((r) => r.id);
  return [...observationIds, ...actionIds].filter((id) => !found.includes(id));
}

const NOT_AN_EXPERIENCE = (id) => ({
  content: [{ type: 'text', text: `No experience ${id} in your organizations — find it with search_experiences.` }],
  isError: true,
});

// An asset and, when it is a System, everything it is made of at any depth,
// each with the window it was part of it (members.from_at..to_at; former
// marks one that has left). assetRef/orgsRef are the SQL for the asset id
// (text) and the caller's orgs.
const MEMBERS_CTE = (assetRef, orgsRef) => `members(id, from_at, to_at, former) AS (
  SELECT ${assetRef}::text, '-infinity'::timestamptz, 'infinity'::timestamptz, false
  UNION
  SELECT m.entity_id::text, GREATEST(members.from_at, js.captured_at::timestamptz),
         LEAST(members.to_at, COALESCE(ended.captured_at::timestamptz, 'infinity'::timestamptz)),
         members.former OR ended.captured_at IS NOT NULL
  FROM members
  JOIN state_links p ON p.entity_type = 'part_of' AND p.entity_id::text = members.id
  JOIN state_links m ON m.state_id = p.state_id AND m.entity_type IN ('tool', 'part')
  JOIN states js ON js.id = p.state_id AND js.organization_id = ANY(${orgsRef}::uuid[])
  ${ENDED_AT('js.id')}
)`;
// An observation on one of those members while it was one.
const ON_MEMBERS = (state) => `EXISTS (SELECT 1 FROM state_links al JOIN members mb ON mb.id = al.entity_id::text
  WHERE al.state_id = ${state}.id AND al.entity_type IN ('tool', 'part') AND ${state}.captured_at BETWEEN mb.from_at AND mb.to_at)`;
// A state a policy points to: the situation it applies in, not something seen.
const NOT_A_POLICY_STATE = (state) => `NOT EXISTS (SELECT 1 FROM policy sp WHERE sp.state_id = ${state}.id)`;
// A person's observation, not a policy's state or a record the app keeps as a
// state (Positive Sum records, [summary]/[photo_analysis] write-ups, quiz answers).
const IS_OBSERVATION = (state) => `${NOT_A_POLICY_STATE(state)}
  AND COALESCE(${state}.state_text, '') NOT LIKE '{"type":"positive_sum.%'
  AND COALESCE(${state}.state_text, '') NOT LIKE '[%'
  AND NOT EXISTS (SELECT 1 FROM state_links lo WHERE lo.state_id = ${state}.id AND lo.entity_type = 'learning_objective')`;

const NOT_AN_ASSET = (id) => ({
  content: [{ type: 'text', text: `No tool or part ${id} in your organizations — find it with search_assets.` }],
  isError: true,
});

// When a photo was taken and where, from its own metadata (EXIF, the file,
// or the phone when it was uploaded), as far as they are known.
const PHOTO_METADATA = (photoUrlRef) => `LEFT JOIN LATERAL (
  SELECT pme.captured_at AS taken_at, pme.gps_latitude, pme.gps_longitude
  FROM photo_metadata_extractions pme WHERE pme.photo_url = ${photoUrlRef}
  ORDER BY pme.updated_at DESC NULLS LAST LIMIT 1
) pm ON true`;
const photoTakenWhere = (p) => ({
  ...(p.taken_at && { taken_at_manila: formatManilaTime(p.taken_at) }),
  ...(p.gps_latitude != null && p.gps_longitude != null && { gps: `${Number(p.gps_latitude)},${Number(p.gps_longitude)}` }),
});

// Planning context: how many of each kind get_planning_context surfaces.
const PLANNING = { policies: 10, observations: 10, observationsOnAssets: 5, actions: 5, actionsOnAssets: 3, experiences: 3, assets: 10 };

const OBSERVATION_LINK = (id) => `https://stargazer-farm.com/observations/edit/${id}`;
const ACTION_PAGE = (id) => `https://stargazer-farm.com/actions/${id}`;

const plainText = (html) => (html || '')
  .replace(/<a\b[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => (label === href ? href : `[${label}](${href})`))
  .replace(/<\/(p|li|h\d)>|<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/\n\s*\n+/g, '\n').trim();

const OBSERVATION_COLUMNS = `s.id::text AS observation_id, s.captured_at, c.claim, LEFT(s.state_text, 300) AS text_start,
  COALESCE(NULLIF(om.full_name, ''), s.captured_by::text) AS captured_by`;
const OBSERVATION_JOINS = `LEFT JOIN LATERAL (
    SELECT cp.content->>'content' AS claim FROM state_perspectives cp
    WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
  ) c ON true
  LEFT JOIN organization_members om ON s.captured_by::text = om.cognito_user_id::text AND s.organization_id = om.organization_id`;

// An observation with something said in it: a claim or its own note (photos
// alone give nothing to show).
const HAS_WORDS = (state) => `(COALESCE(TRIM(${state}.state_text), '') <> '' OR EXISTS (SELECT 1 FROM state_perspectives wp
  WHERE wp.state_id = ${state}.id AND wp.perspective_type = 'CLAIM' AND wp.status = 'SUCCESS'))`;

const describeObservation = (o) => ({
  observation_id: o.observation_id,
  ...(o.claim ? { claim: plainText(o.claim) } : o.text_start && { text_start: plainText(o.text_start) }),
  captured_at_manila: formatManilaTime(o.captured_at),
  captured_by: o.captured_by,
  link: OBSERVATION_LINK(o.observation_id),
});

// The action being planned, with its latest observations (its existing state
// first) and the policies it already links.
async function findPlannedAction(client, actionId, orgIds) {
  const action = (await client.query(
    `SELECT a.id::text AS action_id, a.title, a.status, a.description, a.expected_state, a.policy,
            a.asset_id::text AS asset_id, a.required_tools::text[] AS required_tools, a.required_stock,
            (SELECT om.full_name FROM organization_members om
              WHERE om.user_id::text = a.assigned_to::text AND om.organization_id = a.organization_id LIMIT 1) AS assigned_to,
            (SELECT string_agg(om.full_name, ', ') FROM organization_members om
              WHERE om.user_id::text = ANY(a.participants::text[]) AND om.organization_id = a.organization_id) AS participants
     FROM actions a
     WHERE a.id::text = $1 AND ${VISIBLE_ACTION('$2')}`,
    [actionId, orgIds]
  )).rows[0];
  if (!action) return null;
  const observations = (await client.query(
    `SELECT ${OBSERVATION_COLUMNS},
            EXISTS (SELECT 1 FROM state_links es WHERE es.state_id = s.id AND es.entity_type = 'existing_state' AND es.entity_id::text = $1) AS is_existing_state
     FROM states s ${OBSERVATION_JOINS}
     WHERE s.organization_id = ANY($2::uuid[]) AND ${IS_OBSERVATION('s')}
       AND EXISTS (SELECT 1 FROM state_links al WHERE al.state_id = s.id AND al.entity_type = 'action' AND al.entity_id::text = $1)
     ORDER BY is_existing_state DESC, s.captured_at DESC
     LIMIT 6`,
    [actionId, orgIds]
  )).rows;
  const policyIds = (await client.query(
    `SELECT policy_id::text AS policy_id FROM action_policies WHERE action_id::text = $1`, [actionId]
  )).rows.map((r) => r.policy_id);
  return { ...action, observations, policyIds };
}

async function findPlanningAssets(client, assetIds, orgIds) {
  if (assetIds.length === 0) return [];
  return (await client.query(
    `SELECT 'tool' AS type, t.id::text AS asset_id, t.name, t.status::text AS status, area.name AS area,
            COALESCE(NULLIF(t.actual_location, ''), NULLIF(t.storage_location, ''), NULLIF(t.legacy_storage_vicinity, '')) AS location
     FROM tools t LEFT JOIN tools area ON area.id = t.parent_structure_id
     WHERE t.id::text = ANY($1::text[]) AND t.organization_id = ANY($2::uuid[])
     UNION ALL
     SELECT 'part', p.id::text, p.name, NULL, area.name,
            COALESCE(NULLIF(p.storage_location, ''), NULLIF(p.storage_vicinity, ''), NULLIF(p.legacy_storage_vicinity, ''))
     FROM parts p LEFT JOIN tools area ON area.id = p.parent_structure_id
     WHERE p.removed_at IS NULL AND p.id::text = ANY($1::text[]) AND p.organization_id = ANY($2::uuid[])`,
    [assetIds, orgIds]
  )).rows;
}

// Keeps each thing found once, with every reason it surfaced and its closest match.
function collect(found, id, row, why, similarity = 0) {
  const entry = found.get(id) || { row, why: new Set(), similarity: 0, onAsset: false };
  entry.why.add(why);
  entry.similarity = Math.max(entry.similarity, similarity);
  found.set(id, entry);
  return entry;
}

// Those on the assets first, up to their share, then the closest others, then
// any more on the assets while there is room.
function choose(found, limit, assetShare) {
  const ranked = [...found.values()].sort((a, b) => b.similarity - a.similarity);
  const onAssets = ranked.filter((e) => e.onAsset);
  const chosen = onAssets.slice(0, assetShare);
  for (const entry of [...ranked.filter((e) => !e.onAsset), ...onAssets.slice(assetShare)]) {
    if (chosen.length < limit) chosen.push(entry);
  }
  return chosen;
}

// Observations by anyone in the caller's orgs: on the assets (a System's
// components included) and closest to the searches, leaving out the action's own.
async function findPlanningObservations(client, { orgIds, assets, searches, vectors, actionId }) {
  const found = new Map();
  const query = async (assetId, vector) => {
    const params = [orgIds, vector, actionId];
    if (assetId) params.push(assetId);
    return (await client.query(
      `WITH ${assetId ? `RECURSIVE ${MEMBERS_CTE('$4', '$1')},` : ''}
       matches AS (
         SELECT s.id AS state_id, MAX(1 - (ue.embedding <=> $2::vector)) AS similarity
         FROM unified_embeddings ue
         LEFT JOIN state_perspectives cp ON ue.entity_type = 'claim_perspective' AND cp.id = ue.entity_id
         JOIN states s ON s.id = COALESCE(cp.state_id, ue.entity_id)
         WHERE ue.organization_id = ANY($1::uuid[]) AND ue.entity_type IN ('claim_perspective', 'state')
           AND ${IS_OBSERVATION('s')} AND ${HAS_WORDS('s')}
           AND NOT EXISTS (SELECT 1 FROM state_links own WHERE own.state_id = s.id AND own.entity_type = 'action' AND own.entity_id::text = $3)
           ${assetId ? `AND ${ON_MEMBERS('s')}` : ''}
         GROUP BY s.id
         ORDER BY similarity DESC
         LIMIT ${PLANNING.observations}
       )
       SELECT m.similarity, ${OBSERVATION_COLUMNS}
       FROM matches m JOIN states s ON s.id = m.state_id ${OBSERVATION_JOINS}
       ORDER BY m.similarity DESC`,
      params
    )).rows;
  };
  for (const [i, vector] of vectors.entries()) {
    for (const asset of assets) {
      for (const row of await query(asset.asset_id, vector)) {
        collect(found, row.observation_id, row, `on ${asset.name}`, Number(row.similarity)).onAsset = true;
      }
    }
    for (const row of await query(null, vector)) {
      if (Number(row.similarity) > SIMILARITY_THRESHOLD) {
        collect(found, row.observation_id, row, `matches "${searches[i]}"`, Number(row.similarity));
      }
    }
  }
  return choose(found, PLANNING.observations, PLANNING.observationsOnAssets)
    .map(({ row, why }) => ({ ...describeObservation(row), why: [...why] }));
}

// Other actions on the same assets or close to the searches, each with its
// latest observation: what happened after.
async function findPlanningActions(client, { orgIds, assets, searches, vectors, actionId }) {
  const found = new Map();
  if (assets.length > 0) {
    const rows = (await client.query(
      `SELECT a.id::text AS action_id FROM actions a
       WHERE (a.asset_id::text = ANY($1::text[]) OR a.required_tools::text[] && $1::text[])
         AND ${VISIBLE_ACTION('$2')} AND ${NOT_FROM_TRANSACTION} AND a.id::text IS DISTINCT FROM $3
       ORDER BY COALESCE(a.completed_at, a.updated_at) DESC
       LIMIT ${PLANNING.actions}`,
      [assets.map((a) => a.asset_id), orgIds, actionId]
    )).rows;
    for (const row of rows) collect(found, row.action_id, row, 'on the same asset').onAsset = true;
  }
  for (const [i, vector] of vectors.entries()) {
    const rows = (await client.query(
      `SELECT a.id::text AS action_id, 1 - (ue.embedding <=> $1::vector) AS similarity
       FROM unified_embeddings ue
       JOIN actions a ON a.id = ue.entity_id
       WHERE ue.entity_type = 'action_policy' AND ${VISIBLE_ACTION('$2')} AND ${NOT_FROM_TRANSACTION} AND a.id::text IS DISTINCT FROM $3
       ORDER BY ue.embedding <=> $1::vector
       LIMIT ${PLANNING.actions}`,
      [vector, orgIds, actionId]
    )).rows;
    for (const row of rows) {
      if (Number(row.similarity) > SIMILARITY_THRESHOLD) {
        collect(found, row.action_id, row, `matches "${searches[i]}"`, Number(row.similarity));
      }
    }
  }
  const chosen = choose(found, PLANNING.actions, PLANNING.actionsOnAssets);
  if (chosen.length === 0) return [];
  const details = (await client.query(
    `SELECT a.id::text AS action_id, a.title, a.status, a.policy, a.expected_state, a.completed_at,
            lo.observation_id, lo.captured_at, lo.claim, lo.text_start, lo.captured_by
     FROM actions a
     LEFT JOIN LATERAL (
       SELECT ${OBSERVATION_COLUMNS}
       FROM state_links sl JOIN states s ON s.id = sl.state_id ${OBSERVATION_JOINS}
       WHERE sl.entity_type = 'action' AND sl.entity_id = a.id AND s.organization_id = ANY($2::uuid[])
         AND ${IS_OBSERVATION('s')} AND ${HAS_WORDS('s')}
       ORDER BY s.captured_at DESC
       LIMIT 1
     ) lo ON true
     WHERE a.id::text = ANY($1::text[])`,
    [chosen.map(({ row }) => row.action_id), orgIds]
  )).rows;
  return chosen.map(({ row, why }) => {
    const a = details.find((d) => d.action_id === row.action_id);
    if (!a) return null;
    const plan = plainText(a.policy);
    return {
      action_id: a.action_id, title: a.title, status: a.status,
      ...(a.completed_at && { completed_at_manila: formatManilaTime(a.completed_at) }),
      ...(a.expected_state && { expected_state: a.expected_state }),
      ...(plan && { plan: plan.length > 400 ? `${plan.slice(0, 400)}…` : plan }),
      ...(a.observation_id && { latest_observation: describeObservation(a) }),
      why: [...why],
      link: ACTION_PAGE(a.action_id),
    };
  }).filter(Boolean);
}

// accessibleOrgIds, callerName, cognitoUserId and canWrite come from the
// authenticated caller (see orgs.js, auth.js); every query is limited to
// accessibleOrgIds.
function create({ accessibleOrgIds, callerName, cognitoUserId, canWrite = false }) {
  const server = new McpServer(
    { name: 'cwf-observations', version: '1.0.0' },
    {
      capabilities: { tools: {} },
      instructions: callerName
        ? `You are talking with ${callerName}. Everyone's work is visible here; filter by person when the conversation is about one person.`
        : undefined,
    }
  );

  server.registerTool(
    'search_claims',
    {
      title: 'Search observation claims',
      description:
        'Search farm observation claims — dense, self-contained summaries of ' +
        'what each observation asserts (not the raw field note or photos). ' +
        'Observations get one whatever they are linked to; older ones may not have one, and are matched ' +
        'and shown by their own text instead (text in place of claim). Give asset_id (from search_assets) ' +
        'to search one asset\'s observations; for a System that includes everything it is made of (e.g. each ' +
        'goat in Goats), from while each was part of it.\n\n' +
        'Two modes, and they don\'t combine well — pick one:\n' +
        '1. Topical search: give `query` only. Ranks by semantic similarity. ' + QUERY_AS_CONTENT + ' ' +
        'Do NOT put dates or "yesterday"/"this week" in the query text — ' +
        'similarity search cannot match on time, only on content.\n' +
        '2. Date-range lookup ("what happened yesterday/this week/on July 31"): ' +
        'use `relative` for anything relative to today ("yesterday", "today", ' +
        '"last_7_days", "last_30_days") — the server resolves the actual date ' +
        'using its own clock in the farm\'s timezone (Asia/Manila), since you ' +
        'don\'t reliably know today\'s date there. Only use `date_from`/`date_to` ' +
        '(YYYY-MM-DD) for an explicit, specific date the user names (e.g. "July 31" ' +
        'when it isn\'t relative to today). This mode ignores semantic ranking and ' +
        'returns everything in the window chronologically; `query` is not needed.',
      inputSchema: {
        query: z.string().optional().describe(`Topical search, as descriptive keywords or a short sample claim, e.g. "cogon suppression" or "doe in heat, estrus, mating with buck". ${QUERY_AS_CONTENT} Ignored if relative/date_from/date_to given.`),
        relative: z.enum(['today', 'yesterday', 'last_7_days', 'last_30_days']).optional().describe('Preferred over date_from/date_to for anything phrased relative to today — resolved server-side against the farm\'s actual timezone, not the caller\'s guess at today\'s date.'),
        date_from: z.string().optional().describe('Start date YYYY-MM-DD (Asia/Manila calendar date, inclusive), for an explicit non-relative date only. Ignored if relative is given.'),
        date_to: z.string().optional().describe('End date YYYY-MM-DD (Asia/Manila calendar date, inclusive). Defaults to date_from if omitted. Ignored if relative is given.'),
        limit: z.number().int().min(1).max(25).optional().describe('Max results to return, default 10'),
        asset_id: z.string().optional().describe('Only observations on this tool or part — for a System, on it or anything it is made of'),
      },
    },
    async ({ query, relative, date_from, date_to, limit, asset_id }) => {
      console.log('search_claims called with:', JSON.stringify({ query, relative, date_from, date_to, limit, asset_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      const effectiveLimit = limit || DEFAULT_LIMIT;

      const { resolvedFrom, resolvedTo, isDateMode } = resolveWindow('search_claims', { query, relative, date_from, date_to });
      if (!isDateMode && !query) return NEEDS_QUERY_OR_DATES;

      try {
        const results = await withDbClient(async (client) => {
          // Each observation once: its claim when it has one, else the start
          // of its own note — older observations often have no claim.
          const columns = `
              s.id as state_id,
              c.claim as claim_text,
              LEFT(s.state_text, 300) as text_start,
              s.captured_at,
              COALESCE(NULLIF(om.full_name, ''), s.captured_by::text) as captured_by_name,
              EXISTS(SELECT 1 FROM state_photos sp2 WHERE sp2.state_id = s.id) as has_photos,
              (
                SELECT string_agg(sl.entity_type || ':' || sl.entity_id::text, ', ')
                FROM state_links sl WHERE sl.state_id = s.id
              ) as links`;
          const joins = `
            LEFT JOIN LATERAL (
              SELECT cp.content->>'content' AS claim FROM state_perspectives cp
              WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
            ) c ON true
            LEFT JOIN organization_members om
              ON s.captured_by::text = om.cognito_user_id::text AND s.organization_id = om.organization_id`;
          if (isDateMode) {
            const sql = `
              WITH RECURSIVE ${MEMBERS_CTE('$5', '$1')}
              SELECT 1 as similarity, ${columns}
              FROM states s ${joins}
              WHERE s.organization_id = ANY($1::uuid[])
                AND s.captured_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Manila')
                AND s.captured_at < (($3::date + 1)::timestamp AT TIME ZONE 'Asia/Manila')
                AND ${IS_OBSERVATION('s')}
                AND ($5::text IS NULL OR ${ON_MEMBERS('s')})
              ORDER BY s.captured_at DESC
              LIMIT $4
            `;
            const res = await client.query(sql, [accessibleOrgIds, resolvedFrom, resolvedTo, effectiveLimit, asset_id || null]);
            return res.rows;
          }

          // Ranked on the claim and on the observation's own text, whichever
          // is closer.
          const queryEmbedding = await generateEmbedding(query);
          const embeddingStr = `[${queryEmbedding.join(',')}]`;
          const sql = `
            WITH RECURSIVE ${MEMBERS_CTE('$5', '$2')},
            query_vector AS (SELECT $1::vector AS vec),
            matches AS (
              SELECT s.id AS state_id, MAX(1 - (ue.embedding <=> (SELECT vec FROM query_vector))) AS similarity
              FROM unified_embeddings ue
              LEFT JOIN state_perspectives cp ON ue.entity_type = 'claim_perspective' AND cp.id = ue.entity_id
              JOIN states s ON s.id = COALESCE(cp.state_id, ue.entity_id)
              WHERE ue.organization_id = ANY($2::uuid[]) AND ue.entity_type IN ('claim_perspective', 'state')
                AND ${IS_OBSERVATION('s')}
                AND ($5::text IS NULL OR ${ON_MEMBERS('s')})
              GROUP BY s.id
              ORDER BY similarity DESC
              LIMIT $3
            )
            SELECT m.similarity, ${columns}
            FROM matches m
            JOIN states s ON s.id = m.state_id ${joins}
            WHERE m.similarity > $4
            ORDER BY m.similarity DESC
          `;
          const res = await client.query(sql, [embeddingStr, accessibleOrgIds, effectiveLimit, SIMILARITY_THRESHOLD, asset_id || null]);
          return res.rows;
        });

        console.log(`search_claims: isDateMode=${isDateMode} resolved(${resolvedFrom},${resolvedTo}) -> ${results.length} results`);

        if (results.length === 0) {
          const msg = isDateMode
            ? 'No observations in that date range.'
            : 'Nothing matched that query above the similarity threshold — try other words, or a date range.';
          return { content: [{ type: 'text', text: msg }] };
        }

        const formatted = results.map((r) => ({
          observation_id: r.state_id,
          similarity: isDateMode ? undefined : Number(r.similarity.toFixed(3)),
          ...(r.claim_text ? { claim: r.claim_text } : { text: r.text_start }),
          captured_at_manila: formatManilaTime(r.captured_at),
          captured_by: r.captured_by_name,
          links: r.links || null,
          has_photos: r.has_photos,
        }));

        return {
          content: [{ type: 'text', text: JSON.stringify(formatted, null, 2) }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error searching claims: ${err.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'get_observation_photos',
    {
      title: 'Get photos for an observation',
      description:
        'Fetch and display the photos attached to a specific observation, given ' +
        'an observation_id from search_claims, search_actions or ' +
        'search_financial_records. Returns actual inline ' +
        'images, not links. Farm photo storage is a public S3 bucket, fetched ' +
        'server-side and returned as image content. Each photo comes with its photo_url ' +
        'and, when known, when it was taken and its GPS position (latitude,longitude) — ' +
        'the photo\'s own date can differ from the observation\'s, e.g. when it was uploaded later.',
      inputSchema: {
        observation_id: z.string().describe('An observation_id (state id) from a search result'),
      },
    },
    async ({ observation_id }) => {
      console.log('get_observation_photos called with:', observation_id);
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const photos = await withDbClient(async (client) => {
          const res = await client.query(
            `SELECT sp.photo_url, sp.photo_description, pm.taken_at, pm.gps_latitude, pm.gps_longitude
             FROM state_photos sp
             JOIN states s ON s.id = sp.state_id
             ${PHOTO_METADATA('sp.photo_url')}
             WHERE sp.state_id = $1
               AND s.organization_id = ANY($3::uuid[])
             ORDER BY sp.photo_order
             LIMIT $2`,
            [observation_id, MAX_PHOTOS_PER_REQUEST, accessibleOrgIds]
          );
          return res.rows;
        });

        if (photos.length === 0) {
          return { content: [{ type: 'text', text: 'No photos are attached to this observation.' }] };
        }

        const content = [];
        for (const photo of photos) {
          try {
            const url = photoUrl(photo.photo_url);
            const response = await fetch(url);
            if (!response.ok) {
              content.push({ type: 'text', text: `Could not fetch photo (HTTP ${response.status}): ${url}` });
              continue;
            }
            const mimeType = response.headers.get('content-type') || 'image/jpeg';
            const buffer = Buffer.from(await response.arrayBuffer());
            content.push({ type: 'image', data: buffer.toString('base64'), mimeType });
            // The photo_url names it, e.g. to pick it for an experience.
            const { taken_at_manila, gps } = photoTakenWhere(photo);
            content.push({ type: 'text', text: [
              `photo_url: ${photo.photo_url}`,
              taken_at_manila && `taken: ${taken_at_manila}`,
              gps && `gps: ${gps}`,
              photo.photo_description,
            ].filter(Boolean).join('\n') });
          } catch (fetchErr) {
            content.push({ type: 'text', text: `Failed to fetch photo: ${fetchErr.message}` });
          }
        }

        return { content };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error fetching photos: ${err.message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'search_actions',
    {
      title: 'Search actions',
      description:
        'Search farm actions — work that was planned or done: title, status, who it is ' +
        'assigned to and who took part, the asset it is on, when it was created and ' +
        'completed, and its latest observation (date and claim) to show where it stands. ' +
        'Each result lists observation_ids; pass one to get_observation_photos to see its photos. ' +
        'existing_state_ids are the observations that are its existing state (how things were when it was taken).\n\n' +
        'Three ways to search — pick one:\n' +
        '1. List: give only `status` and/or `person` to get every matching action, most recently ' +
        'active first, e.g. status ["not_started","in_progress"] for what is open when planning a day. ' +
        'Listed actions leave out plan and expected_state; search by topic for those.\n' +
        '2. Topical search: give `query`, ranked by semantic similarity. Do NOT put dates in the query.\n' +
        '3. Date-range lookup: `relative` or `date_from`/`date_to` for actions created or completed in the window.\n' +
        '`status` and `person` also narrow modes 2 and 3. Status external_proposal is a Positive Sum offer.',
      inputSchema: {
        ...SEARCH_INPUTS,
        status: z.array(z.enum(['not_started', 'in_progress', 'completed', 'external_proposal'])).optional().describe('Only actions with one of these statuses.'),
        person: z.string().optional().describe('Only actions assigned to, or with as a participant, someone whose name contains this.'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results, default 10 (100 when listing by status/person)'),
      },
    },
    async ({ query, relative, date_from, date_to, limit, status, person }) => {
      console.log('search_actions called with:', JSON.stringify({ query, relative, date_from, date_to, limit, status, person }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      const { resolvedFrom, resolvedTo, isDateMode } = resolveWindow('search_actions', { query, relative, date_from, date_to });
      const isListMode = !isDateMode && !query && Boolean(status?.length || person);
      if (!isDateMode && !query && !isListMode) return NEEDS_QUERY_OR_DATES;
      const effectiveLimit = limit || (isListMode ? 100 : DEFAULT_LIMIT);

      const params = [accessibleOrgIds];
      const add = (value) => { params.push(value); return `$${params.length}`; };
      const where = [VISIBLE_ACTION('$1'), NOT_FROM_TRANSACTION];
      if (status?.length) where.push(`a.status::text = ANY(${add(status)}::text[])`);
      if (person) {
        where.push(`EXISTS (SELECT 1 FROM organization_members om
          WHERE om.organization_id = a.organization_id AND om.full_name ILIKE '%' || ${add(person)} || '%'
            AND (om.user_id::text = a.assigned_to::text OR om.user_id::text = ANY(a.participants::text[])))`);
      }

      // The latest observation skips Positive Sum's own records (JSON states).
      const columns = `
        a.id, a.title, a.policy, a.expected_state, a.status, a.created_at, a.completed_at,
        t.name AS asset_name,
        lo.captured_at AS latest_observation_at, lo.claim AS latest_observation_claim,
        (SELECT om.full_name FROM organization_members om
          WHERE om.user_id::text = a.assigned_to::text AND om.organization_id = a.organization_id LIMIT 1) AS assigned_to_name,
        (SELECT string_agg(om.full_name, ', ') FROM organization_members om
          WHERE om.user_id::text = ANY(a.participants::text[]) AND om.organization_id = a.organization_id) AS participant_names,
        (SELECT array_agg(sl.state_id ORDER BY s.captured_at) FROM state_links sl JOIN states s ON s.id = sl.state_id
          WHERE sl.entity_type = 'action' AND sl.entity_id = a.id) AS observation_ids,
        (SELECT array_agg(es.state_id) FROM state_links es
          WHERE es.entity_type = 'existing_state' AND es.entity_id = a.id) AS existing_state_ids`;
      const joins = `
        LEFT JOIN tools t ON t.id = a.asset_id
        LEFT JOIN LATERAL (
          SELECT s.captured_at, cp.content->>'content' AS claim
          FROM state_links sl
          JOIN states s ON s.id = sl.state_id
          LEFT JOIN state_perspectives cp ON cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS'
          WHERE sl.entity_type = 'action' AND sl.entity_id = a.id
            AND COALESCE(s.state_text, '') NOT LIKE '{"type":"positive_sum.%'
          ORDER BY s.captured_at DESC
          LIMIT 1
        ) lo ON true`;

      try {
        const results = await withDbClient(async (client) => {
          if (isListMode) {
            const res = await client.query(
              `SELECT ${columns}
               FROM actions a ${joins}
               WHERE ${where.join(' AND ')}
               ORDER BY COALESCE(lo.captured_at, a.updated_at) DESC
               LIMIT ${add(effectiveLimit)}`,
              params
            );
            return res.rows;
          }

          if (isDateMode) {
            const from = add(resolvedFrom);
            const to = add(resolvedTo);
            const res = await client.query(
              `SELECT ${columns}
               FROM actions a ${joins}
               WHERE ${where.join(' AND ')}
                 AND (
                   (a.created_at >= (${from}::date::timestamp AT TIME ZONE 'Asia/Manila')
                     AND a.created_at < ((${to}::date + 1)::timestamp AT TIME ZONE 'Asia/Manila'))
                   OR (a.completed_at >= (${from}::date::timestamp AT TIME ZONE 'Asia/Manila')
                     AND a.completed_at < ((${to}::date + 1)::timestamp AT TIME ZONE 'Asia/Manila'))
                 )
               ORDER BY COALESCE(a.completed_at, a.created_at) DESC
               LIMIT ${add(effectiveLimit)}`,
              params
            );
            return res.rows;
          }

          const vector = add(`[${(await generateEmbedding(query)).join(',')}]`);
          const res = await client.query(
            `WITH matches AS (
               SELECT ue.entity_id, 1 - (ue.embedding <=> ${vector}::vector) AS similarity
               FROM unified_embeddings ue
               JOIN actions a ON a.id = ue.entity_id
               WHERE ue.entity_type = 'action_policy' AND ${VISIBLE_ACTION('$1')}
               ORDER BY ue.embedding <=> ${vector}::vector
               LIMIT ${add(effectiveLimit)}
             )
             SELECT m.similarity, ${columns}
             FROM matches m
             JOIN actions a ON a.id = m.entity_id ${joins}
             WHERE ${where.join(' AND ')}
               AND m.similarity > ${add(SIMILARITY_THRESHOLD)}
             ORDER BY m.similarity DESC`,
            params
          );
          return res.rows;
        });

        console.log(`search_actions: mode=${isListMode ? 'list' : isDateMode ? 'date' : 'topic'} resolved(${resolvedFrom},${resolvedTo}) -> ${results.length} results`);
        if (results.length === 0) {
          return { content: [{ type: 'text', text: isListMode ? 'No actions match that status/person.' : isDateMode ? 'No actions were created or completed in that date range.' : 'No actions matched that query above the similarity threshold — try a broader query.' }] };
        }

        const formatted = results.map((r) => ({
          action_id: r.id,
          similarity: r.similarity === undefined ? undefined : Number(r.similarity.toFixed(3)),
          title: r.title,
          status: r.status,
          plan: isListMode ? undefined : r.policy,
          expected_state: isListMode ? undefined : r.expected_state,
          asset: r.asset_name,
          assigned_to: r.assigned_to_name,
          participants: r.participant_names,
          created_at_manila: formatManilaTime(r.created_at),
          completed_at_manila: r.completed_at ? formatManilaTime(r.completed_at) : null,
          latest_observation: r.latest_observation_at
            ? { at_manila: formatManilaTime(r.latest_observation_at), claim: r.latest_observation_claim }
            : null,
          observation_ids: r.observation_ids || [],
          existing_state_ids: r.existing_state_ids || [],
        }));
        return { content: [{ type: 'text', text: JSON.stringify(formatted, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error searching actions: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'search_financial_records',
    {
      title: 'Search financial records',
      description:
        'Search farm financial records: transaction date, amount in pesos, payment method, ' +
        'description and who recorded it. Records are mixed: direction "out" is money paid ' +
        'out (an expense), "in" is money received (income, or a reload of that payment ' +
        'method). A Credit record is a sale not yet paid in cash and shows what is still owed; ' +
        'records with payment_for are payments on such a sale, so leave them out when totalling sales. Each result has an observation_id for its description; pass it to ' +
        'get_observation_photos to see any receipt photos.\n\n' + TWO_MODES,
      inputSchema: SEARCH_INPUTS,
    },
    async ({ query, relative, date_from, date_to, limit }) => {
      console.log('search_financial_records called with:', JSON.stringify({ query, relative, date_from, date_to, limit }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      const { resolvedFrom, resolvedTo, isDateMode } = resolveWindow('search_financial_records', { query, relative, date_from, date_to });
      if (!isDateMode && !query) return NEEDS_QUERY_OR_DATES;
      const effectiveLimit = limit || DEFAULT_LIMIT;

      // A record's description is its first linked observation (same rule as
      // lambda/financial-records).
      const columns = `
        fr.id, fr.transaction_date::text AS transaction_date, fr.amount, fr.payment_method,
        fr.vendor_organization_id::text AS vendor_organization_id, fr.action_id::text AS action_id,
        fr.payment_for::text AS payment_for,
        (SELECT -SUM(p.amount) FROM financial_records p WHERE p.payment_for = fr.id) AS amount_paid,
        (SELECT vo.name FROM organizations vo WHERE vo.id = fr.vendor_organization_id) AS vendor_name,
        d.id AS description_state_id, d.state_text AS description,
        (SELECT om.full_name FROM organization_members om
          WHERE om.cognito_user_id::text = fr.created_by::text AND om.organization_id = fr.organization_id LIMIT 1) AS recorded_by`;
      const descriptionJoin = `
        LEFT JOIN LATERAL (
          SELECT ds.id, ds.state_text FROM state_links sl JOIN states ds ON ds.id = sl.state_id
          WHERE sl.entity_id = fr.id AND sl.entity_type = 'financial_record'
          ORDER BY ds.created_at, ds.id LIMIT 1
        ) d ON true`;

      try {
        const results = await withDbClient(async (client) => {
          if (isDateMode) {
            const res = await client.query(
              `SELECT ${columns}
               FROM financial_records fr ${descriptionJoin}
               WHERE fr.organization_id = ANY($1::uuid[])
                 AND fr.transaction_date >= $2::date AND fr.transaction_date <= $3::date
               ORDER BY fr.transaction_date DESC, fr.created_at DESC
               LIMIT $4`,
              [accessibleOrgIds, resolvedFrom, resolvedTo, effectiveLimit]
            );
            return res.rows;
          }

          const embeddingStr = `[${(await generateEmbedding(query)).join(',')}]`;
          const res = await client.query(
            `WITH matches AS (
               SELECT entity_id, 1 - (embedding <=> $1::vector) AS similarity
               FROM unified_embeddings
               WHERE organization_id = ANY($2::uuid[]) AND entity_type = 'financial_record'
               ORDER BY embedding <=> $1::vector
               LIMIT $3
             )
             SELECT m.similarity, ${columns}
             FROM matches m
             JOIN financial_records fr ON fr.id = m.entity_id ${descriptionJoin}
             WHERE fr.organization_id = ANY($2::uuid[])
               AND m.similarity > $4
             ORDER BY m.similarity DESC`,
            [embeddingStr, accessibleOrgIds, effectiveLimit, SIMILARITY_THRESHOLD]
          );
          return res.rows;
        });

        console.log(`search_financial_records: isDateMode=${isDateMode} resolved(${resolvedFrom},${resolvedTo}) -> ${results.length} results`);
        if (results.length === 0) {
          return { content: [{ type: 'text', text: isDateMode ? 'No financial records in that date range.' : 'No financial records matched that query above the similarity threshold — try a broader query.' }] };
        }

        const formatted = results.map((r) => {
          const amount = Number(r.amount);
          return {
            financial_record_id: r.id,
            link: `https://stargazer-farm.com/financial-records/${r.id}`,
            similarity: isDateMode ? undefined : Number(r.similarity.toFixed(3)),
            transaction_date: r.transaction_date,
            direction: amount < 0 ? 'in' : 'out',
            amount_php: Math.abs(amount),
            payment_method: r.payment_method,
            ...(r.payment_for && { payment_for: r.payment_for }),
            ...(r.payment_method === 'Credit' && {
              paid_php: Number(r.amount_paid || 0),
              still_owed_php: Math.max(Math.round((Math.abs(amount) - Number(r.amount_paid || 0)) * 100) / 100, 0),
              ...(Number(r.amount_paid || 0) > Math.abs(amount) && { overpaid_php: Math.round((Number(r.amount_paid) - Math.abs(amount)) * 100) / 100 }),
            }),
            ...(r.action_id && { action_id: r.action_id }),
            ...(r.vendor_organization_id && { vendor: { organization_id: r.vendor_organization_id, name: r.vendor_name } }),
            description: r.description,
            observation_id: r.description_state_id,
            recorded_by: r.recorded_by,
          };
        });
        return { content: [{ type: 'text', text: JSON.stringify(formatted, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error searching financial records: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'create_financial_record',
    {
      title: 'Submit an expense',
      description:
        'Record an expense (money paid out) or a sale/addition (money in, as a negative amount) in CWF. Receipt photos cannot be attached. ' +
        'Before calling this, read the expense back to the person (date, amount, payment ' +
        'method, description) and only call it once they say yes.',
      inputSchema: {
        transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date paid, YYYY-MM-DD in farm time (Asia/Manila)'),
        amount_php: z.number().refine((n) => n !== 0, 'Amount cannot be zero').describe('Amount in pesos: positive for money paid out, negative for money coming in (a sale or addition)'),
        payment_method: z.enum(['Cash', 'SCash', 'GCash', 'Wise', 'Credit']).describe('How it was paid. Credit means a sale the customer has not paid for yet (a negative amount)'),
        payment_for: z.string().optional().describe('Only for a payment on a Credit sale: that sale\'s financial_record_id. The payment is its own record, a negative amount on the method received. More than is owed is accepted and shows as overpaid, so say so when reading it back'),
        description: z.string().min(1).describe('What it was for, e.g. "Rice bran for the azolla ponds"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ transaction_date, amount_php, payment_method, description, payment_for }) => {
      console.log('create_financial_record called with:', JSON.stringify({ transaction_date, amount_php, payment_method }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow submitting expenses.' }],
          isError: true,
        };
      }

      try {
        const created = await createFinancialRecord({
          cognitoUserId,
          record: { transaction_date, amount: amount_php, payment_method, description, ...(payment_for && { payment_for }) },
        });
        console.log('create_financial_record: created', created.id);
        return {
          content: [{ type: 'text', text: JSON.stringify({
            financial_record_id: created.id,
            link: `https://stargazer-farm.com/financial-records/${created.id}`,
            transaction_date,
            amount_php,
            payment_method,
            ...(payment_for && { payment_for }),
            description: created.description,
          }, null, 2) }],
        };
      } catch (err) {
        console.log('create_financial_record failed:', err.message);
        return { content: [{ type: 'text', text: `Could not submit the expense: ${err.message}` }], isError: true };
      }
    }
  );

  const NOT_A_FINANCIAL_RECORD = (id) => ({
    content: [{ type: 'text', text: `No financial record ${id} in your organizations — check the id with search_financial_records.` }],
    isError: true,
  });
  const findFinancialRecord = (id) => withDbClient(async (client) => (await client.query(
    `SELECT fr.id::text AS id, fr.organization_id, fr.transaction_date::text AS transaction_date, fr.amount, fr.payment_method,
       fr.vendor_organization_id::text AS vendor_organization_id, fr.action_id::text AS action_id,
       (SELECT vo.name FROM organizations vo WHERE vo.id = fr.vendor_organization_id) AS vendor_name,
       (SELECT ds.state_text FROM state_links sl JOIN states ds ON ds.id = sl.state_id
         WHERE sl.entity_id = fr.id AND sl.entity_type = 'financial_record'
         ORDER BY ds.created_at, ds.id LIMIT 1) AS description
     FROM financial_records fr WHERE fr.id::text = $1 AND fr.organization_id = ANY($2::uuid[])`,
    [id, accessibleOrgIds]
  )).rows[0]);

  server.registerTool(
    'update_financial_record',
    {
      title: 'Edit an expense',
      description:
        'Change an expense recorded in CWF. Only the fields given change. Only whoever recorded it, ' +
        'or an admin, can edit it. Find the financial_record_id with search_financial_records. ' +
        'Before calling this, read back what will change (old and new values) and only call it once the person says yes.',
      inputSchema: {
        financial_record_id: z.string(),
        transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Date paid, YYYY-MM-DD in farm time (Asia/Manila)'),
        amount_php: z.number().refine((n) => n !== 0, 'Amount cannot be zero').optional().describe('Amount in pesos: positive for money paid out, negative for money coming in (a sale or addition)'),
        payment_method: z.enum(['Cash', 'SCash', 'GCash', 'Wise', 'Credit']).optional(),
        description: z.string().min(1).optional().describe('What it was for'),
        vendor_organization_id: z.string().nullable().optional().describe('The organization it was paid to, e.g. the seller. Its id comes from create_organization, which lists organizations with similar names without creating one; null clears it'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ financial_record_id, transaction_date, amount_php, payment_method, description, vendor_organization_id }) => {
      console.log('update_financial_record called with:', JSON.stringify({ financial_record_id, transaction_date, amount_php, payment_method }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing expenses.' }],
          isError: true,
        };
      }
      const changes = {
        ...(transaction_date !== undefined && { transaction_date }),
        ...(amount_php !== undefined && { amount: amount_php }),
        ...(payment_method !== undefined && { payment_method }),
        ...(description !== undefined && { description }),
        ...(vendor_organization_id !== undefined && { vendor_organization_id }),
      };
      if (Object.keys(changes).length === 0) {
        return { content: [{ type: 'text', text: 'Nothing to change — give at least one of transaction_date, amount_php, payment_method, description, vendor_organization_id.' }], isError: true };
      }
      try {
        const record = await findFinancialRecord(financial_record_id);
        if (!record) return NOT_A_FINANCIAL_RECORD(financial_record_id);
        const updated = await updateFinancialRecord({ cognitoUserId, orgId: record.organization_id, recordId: record.id, changes });
        console.log('update_financial_record: updated', record.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          financial_record_id: record.id,
          link: `https://stargazer-farm.com/financial-records/${record.id}`,
          transaction_date: String(updated.transaction_date).slice(0, 10),
          amount_php: Number(updated.amount),
          payment_method: updated.payment_method,
          description: updated.description,
          vendor_organization_id: updated.vendor_organization_id ?? null,
        }, null, 2) }] };
      } catch (err) {
        console.log('update_financial_record failed:', err.message);
        return { content: [{ type: 'text', text: `Could not edit the expense: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'delete_financial_record',
    {
      title: 'Delete an expense',
      description:
        'Delete a financial record, with its description, as the app\'s delete does. Only whoever recorded it, ' +
        'or an admin, can delete it. This cannot be undone, so it takes two calls: the first, without ' +
        'confirm, deletes nothing and returns the record; show it to the person and, only once they say ' +
        'yes, call again with confirm: true.',
      inputSchema: {
        financial_record_id: z.string(),
        confirm: z.boolean().optional().describe('true only after the person has said yes to deleting the record the first call returned'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ financial_record_id, confirm }) => {
      console.log('delete_financial_record called with:', JSON.stringify({ financial_record_id, confirm }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow deleting expenses.' }],
          isError: true,
        };
      }
      try {
        const record = await findFinancialRecord(financial_record_id);
        if (!record) return NOT_A_FINANCIAL_RECORD(financial_record_id);
        if (confirm !== true) {
          return { content: [{ type: 'text', text: JSON.stringify({
            deleted: false,
            will_delete: {
              financial_record_id: record.id,
              transaction_date: record.transaction_date,
              amount_php: Math.abs(Number(record.amount)),
              direction: Number(record.amount) < 0 ? 'in' : 'out',
              payment_method: record.payment_method,
              description: record.description,
            },
            next: 'Nothing has been deleted. Show this record to the person; only if they say yes, call again with confirm: true.',
          }, null, 2) }] };
        }
        await deleteFinancialRecord({ cognitoUserId, orgId: record.organization_id, recordId: record.id });
        console.log('delete_financial_record: deleted', record.id);
        return { content: [{ type: 'text', text: JSON.stringify({ financial_record_id: record.id, deleted: true }, null, 2) }] };
      } catch (err) {
        console.log('delete_financial_record failed:', err.message);
        return { content: [{ type: 'text', text: `Could not delete the expense: ${err.message}` }], isError: true };
      }
    }
  );

  // `a` is the reward flow's summary (action and other organization), present once
  // rewards have been started; the action itself is the record's, from the start.
  const TRANSACTION_ACTION = (r, a, purchases = []) => {
    const vendor = a?.other_org ?? (r.vendor_organization_id && { id: r.vendor_organization_id, name: r.vendor_name });
    const actionId = a?.action_id ?? r.action_id;
    return {
      financial_record_id: r.id,
      action_id: actionId,
      action_link: `https://stargazer-farm.com/actions/${actionId}`,
      vendor: vendor ? { organization_id: vendor.id, name: vendor.name } : null,
      rewards_started: !!a,
      purchases: purchases.map(formatPurchase),
    };
  };
  // The expense's purchases with the part each was matched to.
  const findRecordPurchases = (recordId) => withDbClient(async (client) => (await client.query(
    `SELECT i.id::text AS id, i.financial_record_id::text AS financial_record_id, i.purchase_text, i.quantity, i.unit, i.amount, i.unit_price,
            i.part_id::text AS part_id, (SELECT pp.name FROM parts pp WHERE pp.id = i.part_id) AS part_name
     FROM financial_record_purchases i
     WHERE i.financial_record_id::text = $1 AND i.organization_id = ANY($2::uuid[]) ORDER BY i.created_at, i.id`,
    [recordId, accessibleOrgIds]
  )).rows);

  server.registerTool(
    'get_transaction_action',
    {
      title: 'Get the action behind an expense',
      description:
        'An expense is an action with inputs (money, stock, hours) and outputs (the new state). Every expense has its ' +
        'action, made with it: this gives its id, the organization it was paid to and the expense\'s purchases with ' +
        'the vendor part each was matched to (set_financial_record_purchases), and whether its rewards have been started ' +
        '(create_transaction_action, or the app\'s Rewards section; the action exists either way). Observations linked ' +
        'to the action (add_observation) are its next states, e.g. photos and readings of what arrived; link each to ' +
        'the action and to the vendor parts below. The action is also the action of an experience about the ' +
        'purchase (create_experience). Find the financial_record_id with search_financial_records.',
      inputSchema: { financial_record_id: z.string() },
    },
    async ({ financial_record_id }) => {
      console.log('get_transaction_action called with:', JSON.stringify({ financial_record_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const record = await findFinancialRecord(financial_record_id);
        if (!record) return NOT_A_FINANCIAL_RECORD(financial_record_id);
        const started = await getTransactionAction({ cognitoUserId, orgId: record.organization_id, recordId: record.id });
        if (!started && !record.action_id) return { content: [{ type: 'text', text: 'This expense has no action (it predates them). create_transaction_action makes one.' }] };
        return { content: [{ type: 'text', text: JSON.stringify(TRANSACTION_ACTION(record, started, await findRecordPurchases(record.id)), null, 2) }] };
      } catch (err) {
        console.log('get_transaction_action failed:', err.message);
        return { content: [{ type: 'text', text: `Could not get the expense's action: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'create_transaction_action',
    {
      title: 'Start the rewards for an expense',
      description:
        'Start the Positive Sum rewards for an expense\'s action (what each side gained, and the options they ' +
        'had otherwise), as the app\'s Rewards section does. Every expense already has its action (get_transaction_action), ' +
        'so this is not needed to follow what arrived or to write up an experience. The rewards name the vendor, so ' +
        'the expense needs its vendor first (update_financial_record vendor_organization_id). It starts the rewards ' +
        'build in the background (an AI run), so call it only when asked or when the purchase is worth ' +
        'weighing that way. Calling it again returns the same action. Say what it will do and only call this ' +
        'once the person says yes.',
      inputSchema: { financial_record_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ financial_record_id }) => {
      console.log('create_transaction_action called with:', JSON.stringify({ financial_record_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow making actions.' }],
          isError: true,
        };
      }
      try {
        const record = await findFinancialRecord(financial_record_id);
        if (!record) return NOT_A_FINANCIAL_RECORD(financial_record_id);
        if (!record.vendor_organization_id) {
          return refuse('This expense has no vendor yet. Set it with update_financial_record (vendor_organization_id; create_organization finds or adds the organization), then try again.');
        }
        const action = await createTransactionAction({
          cognitoUserId, orgId: record.organization_id, recordId: record.id, otherOrgId: record.vendor_organization_id,
        });
        console.log('create_transaction_action: action', action.action_id, 'for', record.id);
        return { content: [{ type: 'text', text: JSON.stringify(TRANSACTION_ACTION(record, action, await findRecordPurchases(record.id)), null, 2) }] };
      } catch (err) {
        console.log('create_transaction_action failed:', err.message);
        return { content: [{ type: 'text', text: `Could not make the expense's action: ${err.message}` }], isError: true };
      }
    }
  );

  const PURCHASE_INPUT = z.object({
    id: z.string().optional().describe('An existing purchase of this record, from search_prices; leave out for a new one'),
    purchase_text: z.string().min(1).describe('The purchase as written on the receipt, in its own words, e.g. "fine sand"; not standardized'),
    quantity: z.number().positive().optional().describe('How many, e.g. 6. Leave out for a cost with no quantity, such as delivery'),
    unit: z.string().optional().describe('As written: bag, sack, truck, kg…'),
    amount_php: z.number().describe('The line total in pesos, as on the receipt'),
    unit_price_php: z.number().min(0).optional().describe('The price per unit as printed on the receipt; worked out from amount and quantity when left out'),
    part_id: z.string().nullable().optional().describe('The vendor\'s part this line is, from search_vendor_parts (or create_asset with vendor_organization_id); your standardization of the line, while purchase_text stays as written. Leave out when not matched'),
  });

  server.registerTool(
    'set_financial_record_purchases',
    {
      title: 'Save the purchases of an expense',
      description:
        'Save what an expense bought, line by line, so prices can be searched and compared (search_prices). ' +
        'The purchases given are the record\'s whole list: those with an id are updated, those without are added, and ' +
        'its other purchases are removed. Read the receipt photo (get_observation_photos), keep the purchase words as ' +
        'written, and keep anything unclear out of the purchases. A shared cost such as delivery is its own purchase with no ' +
        'quantity. A discount is a purchase with a negative amount. After saving, write a note on the transaction ' +
        '(add_observation linked to it as financial_record) saying it was read by Claude from the receipt photo and what ' +
        'was unclear or assumed: illegible lines, units guessed, a vendor not on the receipt, a cut-off page, and whether ' +
        'the purchases add up to the total. It is a reading, not a fact, and the person\'s own description stays theirs. ' +
        'Read the purchases and the note back to the person and only call this once they say yes.',
      inputSchema: {
        financial_record_id: z.string().describe('From search_financial_records'),
        purchases: z.array(PURCHASE_INPUT).describe('All the record\'s purchases'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ financial_record_id, purchases }) => {
      console.log('set_financial_record_purchases called with:', JSON.stringify({ financial_record_id, count: purchases.length }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow saving purchases.' }],
          isError: true,
        };
      }
      try {
        const record = await findFinancialRecord(financial_record_id);
        if (!record) return NOT_A_FINANCIAL_RECORD(financial_record_id);
        const saved = await saveFinancialRecordPurchases({
          cognitoUserId, orgId: record.organization_id, recordId: record.id,
          purchases: purchases.map(({ amount_php, unit_price_php, ...rest }) => ({
            ...rest, amount: amount_php, ...(unit_price_php !== undefined && { unit_price: unit_price_php }),
          })),
        });
        console.log('set_financial_record_purchases: saved', saved.length, 'purchases for', record.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          financial_record_id: record.id,
          link: `https://stargazer-farm.com/financial-records/${record.id}`,
          purchases: saved.map(formatPurchase),
        }, null, 2) }] };
      } catch (err) {
        console.log('set_financial_record_purchases failed:', err.message);
        return { content: [{ type: 'text', text: `Could not save the purchases: ${err.message}` }], isError: true };
      }
    }
  );

  const formatPurchase = (r) => ({
    purchase_id: r.id,
    financial_record_id: r.financial_record_id,
    ...(r.transaction_date && { transaction_date: String(r.transaction_date).slice(0, 10) }),
    ...(r.vendor_organization_id && { vendor: { organization_id: r.vendor_organization_id, name: r.vendor_name } }),
    ...(r.part_id && { part: { part_id: r.part_id, name: r.part_name } }),
    purchase_text: r.purchase_text,
    quantity: r.quantity === null ? null : Number(r.quantity),
    unit: r.unit,
    amount_php: Number(r.amount),
    unit_price_php: r.unit_price === null ? null : Number(r.unit_price),
    ...(r.similarity !== undefined && { similarity: Number(Number(r.similarity).toFixed(3)) }),
  });

  server.registerTool(
    'search_prices',
    {
      title: 'Search prices paid',
      description:
        'Search the purchases of expenses: what was bought, quantity, unit, amount and price per unit, with ' +
        'the date of the expense. Matches by meaning, so "sand" finds "buhangin". Prices are as the receipt ' +
        'states them, in the unit written (bag, truck…); converting units for a comparison is yours to do, ' +
        'saying the assumption. Or pass financial_record_id to list one expense\'s purchases. Purchases exist only ' +
        'for expenses someone has saved them for (set_financial_record_purchases).',
      inputSchema: {
        query: z.string().optional().describe('Descriptive keywords for the purchase, e.g. "sand" or "cement bags"'),
        financial_record_id: z.string().optional().describe('List the purchases of this expense instead of searching'),
        limit: z.number().int().min(1).max(25).optional().describe('Max results, default 10'),
      },
    },
    async ({ query, financial_record_id, limit }) => {
      console.log('search_prices called with:', JSON.stringify({ query, financial_record_id, limit }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!query && !financial_record_id) {
        return { content: [{ type: 'text', text: 'Give a query to search, or a financial_record_id to list one expense\'s purchases.' }], isError: true };
      }
      const columns = `i.id::text AS id, i.financial_record_id::text AS financial_record_id, fr.transaction_date::text AS transaction_date,
        fr.vendor_organization_id::text AS vendor_organization_id,
        (SELECT vo.name FROM organizations vo WHERE vo.id = fr.vendor_organization_id) AS vendor_name,
        i.part_id::text AS part_id, (SELECT pp.name FROM parts pp WHERE pp.id = i.part_id) AS part_name,
        i.purchase_text, i.quantity, i.unit, i.amount, i.unit_price`;
      try {
        const results = await withDbClient(async (client) => {
          if (financial_record_id) {
            return (await client.query(
              `SELECT ${columns} FROM financial_record_purchases i JOIN financial_records fr ON fr.id = i.financial_record_id
               WHERE i.financial_record_id::text = $1 AND i.organization_id = ANY($2::uuid[]) ORDER BY i.created_at, i.id`,
              [financial_record_id, accessibleOrgIds]
            )).rows;
          }
          const embeddingStr = `[${(await generateEmbedding(query)).join(',')}]`;
          return (await client.query(
            `WITH matches AS (
               SELECT entity_id, 1 - (embedding <=> $1::vector) AS similarity
               FROM unified_embeddings
               WHERE organization_id = ANY($2::uuid[]) AND entity_type = 'financial_record_purchase'
               ORDER BY embedding <=> $1::vector
               LIMIT $3
             )
             SELECT m.similarity, ${columns}
             FROM matches m
             JOIN financial_record_purchases i ON i.id = m.entity_id
             JOIN financial_records fr ON fr.id = i.financial_record_id
             WHERE i.organization_id = ANY($2::uuid[]) AND m.similarity > $4
             ORDER BY fr.transaction_date DESC`,
            [embeddingStr, accessibleOrgIds, limit || DEFAULT_LIMIT, SIMILARITY_THRESHOLD]
          )).rows;
        });
        console.log(`search_prices: ${results.length} results`);
        if (results.length === 0) {
          return { content: [{ type: 'text', text: financial_record_id ? 'That expense has no saved purchases.' : 'No purchases matched above the similarity threshold. Purchases exist only for expenses that have had them saved, so try a broader query, or search_financial_records for the expense.' }] };
        }
        return { content: [{ type: 'text', text: JSON.stringify(results.map(formatPurchase), null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error searching prices: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'list_policies',
    {
      title: 'List policies',
      description:
        'The saved policies of your organizations, and those other organizations share with them ' +
        '(shared_with_you: to read only, their own organization edits them): title, state (the situation it applies in), text (what ' +
        'to do and why), reasoning (the assumptions and estimates behind it, when shared), status (active, ' +
        'or deprecated for retired ones), whose it is, and its sources, the observations and experiences it ' +
        'rests on (get_experience opens an experience; get_observation_photos shows an observation\'s ' +
        'photos), and the tools or parts its state is about, when it has any. A policy is the usual choice in its state: action plans draw on it and may deviate from ' +
        'it. Read them all and pick the relevant ones yourself. Show a person the text; give the reasoning ' +
        'when they ask or when today\'s situation may not match it. Reasoning often holds what is ' +
        'particular to this place: where it differs from what you know in general, say so and ask rather ' +
        'than setting the policy aside.',
      inputSchema: {
        status: z.enum(['active', 'deprecated']).optional().describe('Only policies with this status'),
      },
    },
    async ({ status }) => {
      console.log('list_policies called with:', JSON.stringify({ status }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const policies = await withDbClient(async (client) => findPolicies(client, accessibleOrgIds, { status, shared: true }));
        console.log(`list_policies: -> ${policies.length} policies`);
        if (policies.length === 0) return { content: [{ type: 'text', text: 'No saved policies.' }] };
        return { content: [{ type: 'text', text: JSON.stringify(policies.map(describeFoundPolicy), null, 2) }] };
      } catch (err) {
        console.log('list_policies failed:', err.message);
        return refuse(`Could not list the policies: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'create_policy',
    {
      title: 'Create a policy',
      description:
        'Save a new policy, in the caller\'s primary organization unless organization_id is given: in a state, do this, because. state is the situation it ' +
        'applies in, e.g. "Wine berries were sorted". text is one short sentence with what to do and why, ' +
        'e.g. "Wash berries before freezing to prevent juice loss when washing." (longer only for steps ' +
        'that are needed, such as a recipe). reasoning holds the assumptions and estimates behind it: ' +
        'invite the person to share them, record what they share or a source you read, never a reason you ' +
        'worked out, and leave it out if they have none to add. When the state is about particular tools or ' +
        'parts, give them as asset_ids, with a state for each, e.g. "Someone borrows the jackhammer". For another choice in a state a policy ' +
        'already has, give that state_id instead of state, so the two can be compared. Name a specific ' +
        'asset, person or date only if the rule is really about that one. A policy is how the organization ' +
        'works: it is active as soon as it is saved. Something still being tried, or how one particular ' +
        'action will be done, is not a policy: that goes in the action\'s plan (create_action, ' +
        'update_action). The text says what the person means by the rule; do not work one out from ' +
        'observations on your own. Link what it rests on when they point to it: the observation it came ' +
        'from (search_claims) or an experience that shows it done well (search_experiences); a policy ' +
        'needs none. Call list_policies first so the same rule is not saved twice. Read the title, state, ' +
        'text, reasoning and sources back to the person and only call this once they say yes.',
      inputSchema: {
        title: z.string().min(1).describe('Short name for the rule, e.g. "Fueling a vehicle"'),
        state: z.string().min(1).optional().describe('The situation it applies in; give this or state_id'),
        state_id: z.string().optional().describe('The state_id of an existing policy (list_policies), to share its state'),
        text: z.string().min(1).describe('What to do and why, in one short sentence; plain text'),
        reasoning: z.string().optional().describe('The assumptions and estimates behind it, as the person shares them, e.g. what is particular to this place, or the practice and source it comes from; plain text'),
        observation_ids: z.array(z.string()).optional().describe('Observations the policy rests on'),
        experience_ids: z.array(z.string()).optional().describe('Experiences the policy rests on'),
        asset_ids: z.array(z.string()).optional().describe('The tools or parts (search_assets) its state is about, e.g. the jackhammer for "Someone borrows the jackhammer"; the links belong to the state, so policies sharing it share them'),
        organization_id: z.string().optional().describe('The organization it belongs to, one where the caller is an admin or leadership; leave out for their primary one'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, state, state_id, text, reasoning, observation_ids, experience_ids, asset_ids, organization_id }) => {
      console.log('create_policy called with:', JSON.stringify({ title, state_id, observation_ids, experience_ids, asset_ids, organization_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow creating policies.');
      }
      if (organization_id && !accessibleOrgIds.includes(organization_id)) {
        return refuse(`You are not a member of organization ${organization_id}. Nothing was created.`);
      }
      if (!state === !state_id) return refuse('Give either state, the situation the policy applies in, or the state_id of one to share.');
      try {
        const created = await createPolicy({ cognitoUserId, orgId: organization_id, policy: {
          title, description_text: text, ...(state ? { state } : { state_id }), ...(reasoning && { reasoning }),
          ...(observation_ids && { observation_ids }), ...(experience_ids && { experience_ids }),
          ...(asset_ids && { asset_ids }), ...(organization_id && { organization_id }),
        } });
        console.log('create_policy: created', created.id);
        return { content: [{ type: 'text', text: JSON.stringify(describePolicy(created), null, 2) }] };
      } catch (err) {
        console.log('create_policy failed:', err.message);
        return refuse(`Could not create the policy: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'update_policy',
    {
      title: 'Edit a policy',
      description:
        'Change a saved policy. Only the fields given change. state is the situation it applies in (new ' +
        'words for a state other policies share apply to this one only); state_id moves it to another ' +
        'policy\'s state. reasoning holds the assumptions and estimates behind it: record what the person ' +
        'shares or a source you read. observation_ids and experience_ids each replace that whole list of ' +
        'sources, so start from the current ones (list_policies) when adding or removing one; asset_ids ' +
        'does the same for the tools and parts its state is about, and those links belong to the state. Once action ' +
        'plans draw on a policy, change its text only to fix the wording: when the practice itself changes, ' +
        'create a new policy with the same state_id and set this one deprecated. A policy is retired that ' +
        'way, never deleted. Read the change back to the person and only call this once they say yes.',
      inputSchema: {
        policy_id: z.string().describe('The policy_id from list_policies or create_policy'),
        title: z.string().min(1).optional().describe('New title'),
        state: z.string().min(1).optional().describe('New words for the situation it applies in'),
        state_id: z.string().optional().describe('The state_id of another policy, to share its state'),
        text: z.string().min(1).optional().describe('New text; plain text'),
        reasoning: z.string().optional().describe('New reasoning; plain text, empty to remove it'),
        status: z.enum(['active', 'deprecated']).optional().describe('deprecated retires it; active brings it back'),
        observation_ids: z.array(z.string()).optional().describe('Every observation it rests on'),
        experience_ids: z.array(z.string()).optional().describe('Every experience it rests on'),
        asset_ids: z.array(z.string()).optional().describe('Every tool or part its state is about (the whole list; the links belong to the state, so policies sharing it share them)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ policy_id, title, state, state_id, text, reasoning, status, observation_ids, experience_ids, asset_ids }) => {
      console.log('update_policy called with:', JSON.stringify({ policy_id, title, state_id, status, observation_ids, experience_ids, asset_ids }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing policies.');
      }
      if (state && state_id) return refuse('Give state or state_id, not both.');
      const changes = Object.fromEntries(Object.entries({ title, state, state_id, description_text: text, reasoning, status, observation_ids, experience_ids, asset_ids })
        .filter(([, value]) => value !== undefined));
      if (Object.keys(changes).length === 0) return refuse('Nothing to change.');
      try {
        const policy = await withDbClient(async (client) => (await client.query(
          'SELECT organization_id FROM policy WHERE id::text = $1 AND organization_id = ANY($2::uuid[])',
          [policy_id, accessibleOrgIds]
        )).rows[0]);
        if (!policy) return refuse(`No policy ${policy_id} in your organizations — find it with list_policies.`);
        const updated = await updatePolicy({ cognitoUserId, orgId: policy.organization_id, policyId: policy_id, changes });
        console.log('update_policy: updated', updated.id);
        return { content: [{ type: 'text', text: JSON.stringify(describePolicy(updated), null, 2) }] };
      } catch (err) {
        console.log('update_policy failed:', err.message);
        return refuse(`Could not edit the policy: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'get_planning_context',
    {
      title: 'Get planning context',
      description:
        'Surfaces what is already known, from anyone in the organization, before an action is planned: the ' +
        'action as it stands, policies, past observations, other actions with what happened after, ' +
        'experiences, and the assets with where they are. Each item says why it surfaced and gives a link. ' +
        'It changes nothing. Use it when someone wants to plan an action: give action_id, or description for ' +
        'one not yet created, and 2 to 5 searches from different angles (the situation, the kind of work, ' +
        'general concerns such as safety or documentation), each worded as what would have been recorded. ' +
        `Policies are up to ${PLANNING.policies} active ones, those on the action first and then the closest states, ` +
        'none left out for being far: judge which apply, and show each by its text. ' +
        'Then work out the plan with the person: show the few items that bear on it, with who said them, when ' +
        'and their links; ask about anything old, conflicting or missing; where a policy\'s reasoning differs ' +
        'from what you know in general, say so and ask. Keep the plan short, built from what people here ' +
        'said, with no generic advice; it may deviate from policy. Save it with create_action or ' +
        'update_action only after they say yes: link each line to the observation it came from, and give ' +
        'policy_ids for the policies it draws on, including any it departs from.',
      inputSchema: {
        action_id: z.string().optional().describe('The action being planned, from search_actions or create_action'),
        description: z.string().optional().describe('What is to be done, when there is no action yet'),
        asset_ids: z.array(z.string()).max(PLANNING.assets).optional().describe('Tools and parts it concerns (search_assets), besides the action\'s own'),
        searches: z.array(z.string().min(1)).max(5).optional().describe(`Short searches from different angles. ${QUERY_AS_CONTENT}`),
      },
    },
    async ({ action_id, description, asset_ids, searches }) => {
      console.log('get_planning_context called with:', JSON.stringify({ action_id, asset_ids, searches }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!action_id && !description?.trim()) return refuse('Give the action_id, or a description of what is to be done.');
      try {
        const action = action_id
          ? await withDbClient(async (client) => findPlannedAction(client, action_id, accessibleOrgIds))
          : null;
        if (action_id && !action) return refuse('No action with that id in your organizations — find it with search_actions.');
        const existing = action?.observations.find((o) => o.is_existing_state);
        const asked = searches?.length ? searches
          : [[description, action?.title, existing?.claim || existing?.text_start || action?.description].filter(Boolean).join('. ')];
        const vectors = (await Promise.all(asked.map((s) => generateEmbedding(s)))).map((v) => `[${v.join(',')}]`);

        // Policies are ordered by how close their state is to the searches and to
        // how things are now
        const now = existing?.claim || existing?.text_start;
        const stateVectors = searches?.length && now ? [...vectors, `[${(await generateEmbedding(now)).join(',')}]`] : vectors;

        const found = await withDbClient(async (client) => {
          const wanted = [...new Set([
            ...(asset_ids || []), action?.asset_id, ...(action?.required_tools || []),
            ...(action?.required_stock || []).map((s) => s.part_id),
          ].filter(Boolean))].slice(0, PLANNING.assets);
          const assets = await findPlanningAssets(client, wanted, accessibleOrgIds);
          const search = { orgIds: accessibleOrgIds, assets, searches: asked, vectors, actionId: action?.action_id || null };
          const policies = await findPolicies(client, accessibleOrgIds, { status: 'active', limit: PLANNING.policies, first: action?.policyIds, vectors: stateVectors, assetIds: wanted });
          const observations = await findPlanningObservations(client, search);
          const actions = await findPlanningActions(client, search);
          const observationIds = [...observations, ...(action?.observations || [])].map((o) => o.observation_id);
          const actionIds = [...actions.map((a) => a.action_id), ...(action ? [action.action_id] : [])];
          const experiences = observationIds.length + actionIds.length === 0 ? []
            : (await findExperiences(client, { orgIds: accessibleOrgIds, observationIds, actionIds, limit: PLANNING.experiences })).experiences;
          return { assets, policies, observations, actions, experiences };
        });
        console.log(`get_planning_context: ${found.policies.length} policies, ${found.observations.length} observations, ${found.actions.length} actions, ${found.experiences.length} experiences`);

        const plan = plainText(action?.policy);
        return { content: [{ type: 'text', text: JSON.stringify({
          searched: asked,
          action: action ? {
            action_id: action.action_id, title: action.title, status: action.status,
            ...(action.description && { description: action.description }),
            ...(action.expected_state && { expected_state: action.expected_state }),
            ...(plan && { plan }),
            policy_ids: action.policyIds,
            ...(action.assigned_to && { assigned_to: action.assigned_to }),
            ...(action.participants && { participants: action.participants }),
            observations: action.observations.map((o) => ({ ...describeObservation(o), ...(o.is_existing_state && { existing_state: true }) })),
            link: ACTION_PAGE(action.action_id),
          } : { description },
          policies: found.policies.map((p) => ({
            ...describeFoundPolicy(p), ...(action?.policyIds.includes(p.policy_id) && { linked_to_action: true }),
          })),
          active_policies_in_all: Number(found.policies[0]?.total || 0),
          observations: found.observations,
          past_actions: found.actions,
          experiences: found.experiences,
          assets: found.assets.map(({ status, area, location, ...a }) => ({
            ...a, ...(status && { status }), ...(area && { area }), ...(location && { location }), link: ASSET_LINK(a.asset_id),
          })),
        }, null, 2) }] };
      } catch (err) {
        console.log('get_planning_context failed:', err.message);
        return refuse(`Could not get the planning context: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'create_action',
    {
      title: 'Create an action',
      description:
        'Create a new action in CWF, in the caller\'s primary organization unless organization_id is given. It is open until it is completed (update_action). Give a title ' +
        'and existing_state (where things are now) from what the person said, and asset_id when they ' +
        'name the asset it is on, and completed_at when it records work already done. Add expected_state ' +
        '(where we want to get to), plan (how we intend to do it, which may deviate from policy) ' +
        'and people only when the person gives them or asks for them. When it is just a title and ' +
        'existing state in the person\'s own words, create it straight away; otherwise read the draft ' +
        'back and only call this once they say yes. The reply gives a link for photos of the existing ' +
        'state: pass it on. Later observations go on the action with add_observation, and ' +
        'create_experience with from_action_id shares it as an experience at any time.',
      inputSchema: {
        title: z.string().min(1).describe('Short name for the work, e.g. "Waterproof the bamboo treatment bins"'),
        existing_state: z.string().optional().describe('Where things are now'),
        expected_state: z.string().optional().describe('Where we want to get to'),
        plan: z.string().optional().describe(`How we intend to do it; plain text, blank lines between paragraphs, ${PLAN_LINKS}`),
        policy_ids: POLICY_IDS.describe(POLICY_IDS_HELP),
        assigned_to: z.string().optional().describe('Name of the person it is assigned to'),
        participants: z.array(z.string()).optional().describe('Names of other people taking part'),
        asset_id: z.string().optional().describe('The tool the action is on (search_assets), if any'),
        organization_id: z.string().optional().describe('The organization to create it in, one the caller belongs to; leave out for their primary one'),
        completed_at: MEMBERSHIP_DAY.optional().describe(
          'For work already done (e.g. recorded only in observations): the day it was done, YYYY-MM-DD ' +
          '(Asia/Manila). Creates the action already completed on that day.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ title, existing_state, expected_state, plan, policy_ids, assigned_to, participants, asset_id, organization_id, completed_at }) => {
      console.log('create_action called with:', JSON.stringify({ title, assigned_to, participants }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (organization_id && !accessibleOrgIds.includes(organization_id)) {
        return refuse(`You are not a member of organization ${organization_id}. Nothing was created.`);
      }
      const orgId = organization_id || accessibleOrgIds[0];
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow creating actions.' }],
          isError: true,
        };
      }

      if (completed_at && completed_at > manilaDateString(new Date())) {
        return { content: [{ type: 'text', text: `${completed_at} is in the future; give the day the work was done.` }], isError: true };
      }
      try {
        if (asset_id) {
          const tool = await withDbClient(async (client) => (await client.query(
            `SELECT id FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
            [asset_id, accessibleOrgIds]
          )).rows[0]);
          if (!tool) return NOT_AN_ASSET(asset_id);
        }
        if (policy_ids?.length) {
          const problem = await withDbClient(async (client) => unlinkablePolicy(client, policy_ids, orgId));
          if (problem) return refuse(`${problem} Nothing was created.`);
        }
        // Names become the member user_ids the app stores, within the org
        // the action is created in (the first one, as the app does).
        const resolve = await memberResolver(orgId, [assigned_to, ...(participants || [])]);

        const created = await createAction({
          cognitoUserId, orgId: organization_id,
          action: {
            title,
            expected_state: expected_state || null,
            policy: plan ? planToHtml(plan) : null,
            // Midday in Manila, so the day shows as given in every timezone the app uses.
            ...(completed_at
              ? { status: 'completed', completed_at: new Date(`${completed_at}T12:00:00+08:00`).toISOString() }
              : { status: 'not_started' }),
            assigned_to: assigned_to ? resolve(assigned_to) : null,
            participants: (participants || []).map(resolve),
            required_tools: [],
            attachments: [],
            ...(asset_id && { asset_id }),
          },
        });
        console.log('create_action: created', created.id);
        // The existing state is also an observation on the action (and its
        // asset), as in the app.
        let existingStateId = null;
        if (existing_state?.trim()) {
          const observation = await createObservation({
            cognitoUserId, orgId: organization_id,
            observation: {
              state_text: existing_state.trim(),
              photos: [],
              links: [
                { entity_type: 'action', entity_id: created.id },
                { entity_type: 'existing_state', entity_id: created.id },
                ...(asset_id ? [{ entity_type: 'tool', entity_id: asset_id }] : []),
              ],
            },
          });
          existingStateId = observation.id;
          console.log('create_action: existing state', observation.id);
        }
        // The action is saved by now: a failure to link is reported with it.
        let linking = {};
        if (policy_ids?.length) {
          try {
            const linked = await setActionPolicies({ cognitoUserId, actionId: created.id, policyIds: policy_ids });
            linking = { policies: linked.map((p) => p.title) };
          } catch (err) {
            console.log('create_action: policies not linked:', err.message);
            linking = { policies_not_linked: `The action was created, but its policies were not linked: ${err.message}` };
          }
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({
            action_id: created.id,
            title: created.title,
            status: created.status,
            link: `https://stargazer-farm.com/actions/${created.id}`,
            ...(existingStateId && {
              existing_state_id: existingStateId,
              add_photos_link: `https://stargazer-farm.com/observations/edit/${existingStateId}`,
            }),
            ...linking,
          }, null, 2) }],
        };
      } catch (err) {
        console.log('create_action failed:', err.message);
        return { content: [{ type: 'text', text: `Could not create the action: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'update_action',
    {
      title: 'Edit an action',
      description:
        'Change an existing action, like its screen in the app. Only the fields given change. ' +
        'Lists (participants, required_tools, required_stock) replace the whole list, and a new ' +
        'plan replaces the whole plan, so start from the current values (search_actions) when ' +
        'changing part of one. status starts an action (in_progress), puts it back (not_started) or ' +
        'completes it (completed), which uses up its required stock, as in the app. ' +
        'Find the action_id with search_actions, tools and parts with search_assets. Before calling ' +
        'this, read the change back to the person and only call it once they say yes.',
      inputSchema: {
        action_id: z.string().describe('The action_id from search_actions or create_action'),
        title: z.string().min(1).optional().describe('New title'),
        existing_state: z.string().optional().describe('New existing state (where things are now)'),
        expected_state: z.string().optional().describe('New expected state (where we want to get to)'),
        plan: z.string().optional().describe(`New plan; plain text, blank lines between paragraphs, ${PLAN_LINKS}`),
        policy_ids: POLICY_IDS.describe(`${POLICY_IDS_HELP}; the whole list, empty to remove all (get_planning_context shows the current ones)`),
        assigned_to: z.string().nullable().optional().describe('Name of the person it is assigned to; null to unassign'),
        participants: z.array(z.string()).optional().describe('Names of everyone else taking part (the whole list)'),
        asset_id: z.string().nullable().optional().describe('The tool (asset) the action is about, from search_assets; null to clear'),
        required_tools: z.array(z.string()).optional().describe('Tool asset_ids needed (the whole list)'),
        required_stock: z.array(z.object({ part_id: z.string(), quantity: z.number() })).optional()
          .describe('Parts used and how many (the whole list); a negative quantity is produced'),
        status: z.enum(['not_started', 'in_progress', 'completed']).optional().describe('Start, put back to not started, or complete the action'),
        shared_with_partners: z.boolean().optional().describe('Share the action with partner organizations'),
        organization_id: z.string().optional().describe(
          'Move the action, with its existing state and other observations about only it, to this organization. Only a superadmin ' +
          '(an admin of more than one organization) who is an admin of both, and only when the action has no asset, required tools or stock, ' +
          'policies or expense, and any assignee or participants are already members of the target organization: clear those first. ' +
          'Do the move on its own, before other changes.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ action_id, title, existing_state, expected_state, plan, policy_ids, assigned_to, participants, asset_id, required_tools, required_stock, status, shared_with_partners, organization_id }) => {
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing actions.' }],
          isError: true,
        };
      }
      const changes = {
        ...(title !== undefined && { title }),
        ...(existing_state !== undefined && { description: existing_state || null }),
        ...(expected_state !== undefined && { expected_state: expected_state || null }),
        ...(plan !== undefined && { policy: plan ? planToHtml(plan) : null }),
        ...(status !== undefined && { status }),
        ...(status === 'completed' && { completed_at: new Date().toISOString() }),
        ...(shared_with_partners !== undefined && { shared_with_partners }),
      };
      const fields = [...Object.keys(changes), ...Object.entries({ organization_id, policy_ids, assigned_to, participants, asset_id, required_tools, required_stock })
        .filter(([, v]) => v !== undefined).map(([k]) => k)];
      console.log('update_action called with:', JSON.stringify({ action_id, fields }));
      if (fields.length === 0) {
        return { content: [{ type: 'text', text: 'Nothing to change.' }], isError: true };
      }

      try {
        const action = await withDbClient(async (client) => (await client.query(
          `SELECT id, organization_id FROM actions WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
          [action_id, accessibleOrgIds]
        )).rows[0]);
        if (!action) {
          return { content: [{ type: 'text', text: 'No action with that id in your organizations — find it with search_actions.' }], isError: true };
        }

        let moved = null;
        if (organization_id && organization_id !== action.organization_id) {
          if (!accessibleOrgIds.includes(organization_id)) return refuse(`You are not a member of organization ${organization_id}. Nothing was changed.`);
          if (!await isSuperadmin(cognitoUserId)) return refuse('Only a superadmin (an admin of more than one organization) can move an action to another organization.');
          if (await memberRole(cognitoUserId, action.organization_id) !== 'admin' || await memberRole(cognitoUserId, organization_id) !== 'admin') {
            return refuse('You must be an admin of both organizations to move an action between them. Nothing was changed.');
          }
          const result = await moveActionToOrg({ actionId: action.id, toOrgId: organization_id });
          if (result.refused) return refuse(result.refused);
          moved = { organization_id, observations_moved: result.moved_observations };
          action.organization_id = organization_id;
        }

        if (policy_ids) {
          const problem = await withDbClient(async (client) => unlinkablePolicy(client, policy_ids, action.organization_id, action.id));
          if (problem) return refuse(`${problem} Nothing was changed.`);
        }

        // People are members of the action's org; tools and parts are in the
        // caller's orgs. Parts carry their names, as the app stores them.
        if (assigned_to !== undefined || participants) {
          const resolve = await memberResolver(action.organization_id, [assigned_to, ...(participants || [])]);
          if (assigned_to !== undefined) changes.assigned_to = assigned_to ? resolve(assigned_to) : null;
          if (participants) changes.participants = participants.map(resolve);
        }
        const toolIds = [...(asset_id ? [asset_id] : []), ...(required_tools || [])];
        const partIds = (required_stock || []).map((p) => p.part_id);
        const { tools, parts } = await withDbClient(async (client) => ({
          tools: toolIds.length === 0 ? [] : (await client.query(
            `SELECT id::text AS id FROM tools WHERE id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])`,
            [toolIds, accessibleOrgIds]
          )).rows,
          parts: partIds.length === 0 ? [] : (await client.query(
            `SELECT id::text AS id, name FROM parts WHERE removed_at IS NULL AND id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])`,
            [partIds, accessibleOrgIds]
          )).rows,
        }));
        const missing = [
          ...toolIds.filter((id) => !tools.some((t) => t.id === id)).map((id) => ({ entity_type: 'tool', entity_id: id })),
          ...partIds.filter((id) => !parts.some((p) => p.id === id)).map((id) => ({ entity_type: 'part', entity_id: id })),
        ];
        if (missing.length > 0) return notFound(missing);
        if (asset_id !== undefined) changes.asset_id = asset_id;
        if (required_tools) changes.required_tools = required_tools;
        if (required_stock) {
          changes.required_stock = required_stock.map(({ part_id, quantity }) => ({
            part_id, quantity, part_name: parts.find((p) => p.id === part_id).name,
          }));
        }

        // Edited where the action lives, as when the app has that org active.
        // Nothing to send when only the policy links change.
        const updated = Object.keys(changes).length === 0 ? null : await updateAction({
          cognitoUserId,
          orgId: action.organization_id,
          actionId: action.id,
          changes,
        });
        let linking = {};
        if (policy_ids) {
          try {
            const linked = await setActionPolicies({ cognitoUserId, orgId: action.organization_id, actionId: action.id, policyIds: policy_ids });
            linking = { policies: linked.map((p) => p.title) };
          } catch (err) {
            if (!updated) throw err;
            console.log('update_action: policies not linked:', err.message);
            linking = { policies_not_linked: `The other changes were saved, but the policies were not linked: ${err.message}` };
          }
        }
        console.log('update_action: updated', action.id);
        return {
          content: [{ type: 'text', text: JSON.stringify({
            action_id: action.id,
            ...(updated && { title: updated.title, status: updated.status }),
            changed: linking.policies_not_linked ? fields.filter((f) => f !== 'policy_ids') : fields,
            ...(moved && { moved }),
            ...linking,
            link: `https://stargazer-farm.com/actions/${action.id}`,
          }, null, 2) }],
        };
      } catch (err) {
        console.log('update_action failed:', err.message);
        return { content: [{ type: 'text', text: `Could not edit the action: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'add_observation',
    {
      title: 'Add an observation',
      description:
        'Record an observation in the person\'s own words, and get a link to add photos to it. It ' +
        'can stand on its own or be linked to an action and/or assets (tools and parts), like the ' +
        'app\'s observation screen. Find actions with search_actions and assets with search_assets. ' +
        'Claude cannot pass photos from the chat to CWF: for photos already in the CWF photo bucket ' +
        'give their keys or bucket URLs in photo_urls; otherwise create the observation here and give ' +
        'the person the photo link: it opens the observation in the CWF app, ' +
        'where they can take or pick photos. Tools and parts can have metrics (search_assets lists them); ' +
        'when the observation is of one that does, ask for the readings and give them in metrics. ' +
        'When it is how things were when an action was taken, also link it to that action as existing_state. ' +
        'A note on a financial transaction (what was read from its receipt, and what was unclear) is linked to it as ' +
        'financial_record and shows under Notes on its page.\n\n' +
        'Following a purchase: when what arrived is documented (photos, counts, estimates, time in line), ' +
        'link the observation to the expense\'s action (get_transaction_action) and to each vendor part ' +
        'involved (search_vendor_parts, or the part ids get_transaction_action lists), and give readings ' +
        'for those parts\' metrics, or for the vendor organization\'s (e.g. fill, usable fraction, hours in ' +
        'line). If no metric fits, propose one (create_metric on the part or organization) and add it once the ' +
        'person agrees. Document at this level, one part at a time, rather than as one note on the expense.',
      inputSchema: {
        text: z.string().optional().describe('What the person observed, in their own words. Can be left out if they only want to add photos.'),
        links: z.array(LINK).optional().describe('What it is about: an action and/or tools and parts. Leave out for a standalone observation.'),
        metrics: METRIC_VALUES.optional(),
        captured_at: CAPTURED_AT.optional(),
        photo_urls: PHOTO_URLS.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ text, links = [], metrics = [], captured_at, photo_urls = [] }) => {
      console.log('add_observation called with:', JSON.stringify({ hasText: Boolean(text), links, metrics, captured_at, photo_urls }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow adding observations.' }],
          isError: true,
        };
      }
      const { lookup, existing } = withExistingStates(links);
      const photoCheck = await bucketPhotoKeys(photo_urls);
      if (photoCheck.error) return photoCheck.error;

      try {
        const { targets, known } = await withDbClient(async (client) => ({
          targets: await findLinkTargets(client, lookup, accessibleOrgIds),
          known: metrics.length === 0 ? [] : await findEntityMetrics(
            client, links.filter((l) => l.entity_type !== 'existing_state').map(({ entity_type, entity_id }) => ({ entity_type, entity_id })), accessibleOrgIds),
        }));
        const missing = lookup.filter((l) => !targets.some((t) => sameLink(t, l)));
        if (missing.length > 0) return notFound(missing);
        const unknown = metrics.filter((m) => !known.some((k) => k.metric_id === m.metric_id)).map((m) => m.metric_id);
        if (unknown.length > 0) return unknownMetrics(unknown);

        // Like the app: the observation goes in the caller's primary organization
        // (oldest membership), even on another org's action, e.g. Positive Sum's.
        const created = await createObservation({
          cognitoUserId,
          observation: {
            state_text: text?.trim() || null,
            ...(captured_at && { captured_at }),
            photos: photoCheck.keys.map((photo_url, i) => ({ photo_url, photo_order: i })),
            links: [...targets.map(({ entity_type, entity_id }) => ({ entity_type, entity_id })), ...existing],
          },
        });
        console.log('add_observation: created', created.id);
        // In the primary org, like the observation.
        const metricResults = await saveMetrics({ cognitoUserId, observationId: created.id, metrics, known });
        const action = targets.find((t) => t.entity_type === 'action');
        return {
          content: [{ type: 'text', text: JSON.stringify({
            observation_id: created.id,
            linked_to: [
              ...targets.map((t) => `${t.entity_type}: ${t.name}`),
              ...existing.map((l) => `existing_state of: ${targets.find((t) => t.entity_type === 'action' && String(t.entity_id) === String(l.entity_id))?.name}`),
            ],
            ...(metricResults.length > 0 && { metrics: metricResults }),
            add_photos_link: `https://stargazer-farm.com/observations/edit/${created.id}`,
            ...(action && { action_link: `https://stargazer-farm.com/actions/${action.entity_id}` }),
          }, null, 2) }],
        };
      } catch (err) {
        console.log('add_observation failed:', err.message);
        return { content: [{ type: 'text', text: `Could not add the observation: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'update_observation',
    {
      title: 'Edit an observation',
      description:
        'Change an observation\'s text or when it was observed. Only the fields given change. ' +
        'Find observation_ids with search_claims or search_actions. Read the change back to the ' +
        'person and only call this once they say yes. The same people can edit it as in the app ' +
        '(whoever recorded it, or an admin). Use update_observation_links for links. metrics sets ' +
        'readings for the metrics of a tool, part or anything else it is linked to (search_assets lists them); other ' +
        'readings are kept, and a blank value removes one. photo_urls adds photos already in the ' +
        'CWF photo bucket; the observation\'s existing photos are kept.',
      inputSchema: {
        observation_id: z.string().describe('The observation to change'),
        text: z.string().optional().describe('New text, in the person\'s own words'),
        captured_at: CAPTURED_AT.optional(),
        metrics: METRIC_VALUES.optional(),
        photo_urls: PHOTO_URLS.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ observation_id, text, captured_at, metrics = [], photo_urls = [] }) => {
      const changes = {
        ...(text !== undefined && { state_text: text.trim() || null }),
        ...(captured_at !== undefined && { captured_at }),
      };
      console.log('update_observation called with:', JSON.stringify({ observation_id, fields: Object.keys(changes), metrics, photo_urls }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing observations.' }],
          isError: true,
        };
      }
      if (Object.keys(changes).length === 0 && metrics.length === 0 && photo_urls.length === 0) {
        return { content: [{ type: 'text', text: 'Nothing to change — give text, captured_at, metrics or photo_urls.' }], isError: true };
      }
      const photoCheck = await bucketPhotoKeys(photo_urls);
      if (photoCheck.error) return photoCheck.error;

      try {
        const { observation, known, existing, currentPhotos } = await withDbClient(async (client) => {
          const observation = (await client.query(
            `SELECT s.id::text AS id, s.organization_id,
                    COALESCE(json_agg(json_build_object('entity_type', sl.entity_type, 'entity_id', sl.entity_id))
                      FILTER (WHERE sl.entity_id IS NOT NULL), '[]') AS links
             FROM states s LEFT JOIN state_links sl ON sl.state_id = s.id
             WHERE s.id::text = $1 AND s.organization_id = ANY($2::uuid[])
             GROUP BY s.id`,
            [observation_id, accessibleOrgIds]
          )).rows[0];
          if (!observation) return { observation };
          const currentPhotos = photo_urls.length === 0 ? [] : (await client.query(
            `SELECT photo_url, photo_description FROM state_photos WHERE state_id = $1::uuid ORDER BY photo_order`,
            [observation.id]
          )).rows;
          if (metrics.length === 0) return { observation, known: [], existing: [], currentPhotos };
          return {
            observation,
            currentPhotos,
            known: await findEntityMetrics(client, observation.links, accessibleOrgIds),
            existing: (await client.query(
              `SELECT snapshot_id::text AS snapshot_id, metric_id::text AS metric_id FROM metric_snapshots WHERE state_id = $1::uuid`,
              [observation.id]
            )).rows,
          };
        });
        if (!observation) {
          return { content: [{ type: 'text', text: 'No observation with that id in your organizations.' }], isError: true };
        }
        const unknown = metrics.filter((m) => !known.some((k) => k.metric_id === m.metric_id)).map((m) => m.metric_id);
        if (unknown.length > 0) return unknownMetrics(unknown);
        // The states service replaces an observation's photos with the list it is sent,
        // so send the current ones (as they are) followed by the new ones.
        if (photo_urls.length > 0) {
          const added = photoCheck.keys.filter((k) => !currentPhotos.some((p) => p.photo_url === k));
          changes.photos = [...currentPhotos, ...added.map((photo_url) => ({ photo_url, photo_description: null }))]
            .map((p, i) => ({ ...p, photo_order: i }));
        }
        // Sent even with only metrics to change: the states service decides who may edit it.
        await updateObservation({ cognitoUserId, orgId: observation.organization_id, observationId: observation.id, changes });
        const metricResults = await saveMetrics({
          cognitoUserId, orgId: observation.organization_id, observationId: observation.id, metrics, known, existing,
        });
        console.log('update_observation: updated', observation.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          observation_id: observation.id,
          ...(metricResults.length > 0 && { metrics: metricResults }),
          edit_link: `https://stargazer-farm.com/observations/edit/${observation.id}`,
        }, null, 2) }] };
      } catch (err) {
        console.log('update_observation failed:', err.message);
        return { content: [{ type: 'text', text: `Could not edit the observation: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'delete_observation',
    {
      title: 'Delete an observation',
      description:
        'Delete an observation recorded by mistake, as the app\'s delete does. Its text, photos, links and ' +
        'metric readings go with it, and it drops out of any experience it is in. Only whoever recorded it, ' +
        'or an admin, can delete it. To fix a mistake, prefer update_observation or update_observation_links. ' +
        'This cannot be undone, so it takes two calls: the first, without confirm, deletes nothing and ' +
        'returns what would go; show it to the person and, only once they say yes, call again with confirm: true.',
      inputSchema: {
        observation_id: z.string(),
        confirm: z.boolean().optional().describe('true only after the person has said yes to deleting what the first call returned'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ observation_id, confirm }) => {
      console.log('delete_observation called with:', JSON.stringify({ observation_id, confirm }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow deleting observations.');
      }
      try {
        const found = await withDbClient(async (client) => {
          const observation = (await client.query(
            `SELECT s.id::text AS id, s.organization_id, s.state_text, s.captured_at,
                    COALESCE((SELECT om.full_name FROM organization_members om WHERE om.cognito_user_id::text = s.captured_by::text LIMIT 1), s.captured_by::text) AS captured_by,
                    (SELECT COUNT(*) FROM state_photos sp WHERE sp.state_id = s.id) AS photo_count,
                    (SELECT COALESCE(json_agg(json_build_object('entity_type', sl.entity_type, 'entity_id', sl.entity_id)), '[]')
                     FROM state_links sl WHERE sl.state_id = s.id) AS links,
                    (SELECT COALESCE(json_agg(json_build_object('metric', m.name, 'value', ms.value, 'unit', m.unit)), '[]')
                     FROM metric_snapshots ms JOIN metrics m ON m.metric_id = ms.metric_id WHERE ms.state_id = s.id) AS readings,
                    (SELECT COALESCE(array_agg(DISTINCT ec.experience_id::text), '{}')
                     FROM experience_components ec WHERE ec.state_id = s.id) AS experience_ids
             FROM states s
             WHERE s.id::text = $1 AND s.organization_id = ANY($2::uuid[])`,
            [observation_id, accessibleOrgIds]
          )).rows[0];
          if (!observation || confirm === true) return { observation };
          return { observation, targets: observation.links.length === 0 ? [] : await findLinkTargets(client, observation.links, accessibleOrgIds) };
        });
        const { observation, targets } = found;
        if (!observation) return refuse('No observation with that id in your organizations.');
        if (confirm !== true) {
          return { content: [{ type: 'text', text: JSON.stringify({
            deleted: false,
            will_delete: {
              observation_id: observation.id,
              captured_at_manila: formatManilaTime(observation.captured_at),
              captured_by: observation.captured_by,
              text: observation.state_text,
              linked_to: targets.map((t) => `${t.entity_type}: ${t.name}`),
              readings: observation.readings,
              photos: Number(observation.photo_count),
              removed_from_experiences: observation.experience_ids,
            },
            next: 'Nothing has been deleted. Show this to the person; only if they say yes, call again with confirm: true.',
          }, null, 2) }] };
        }
        await deleteObservation({ cognitoUserId, orgId: observation.organization_id, observationId: observation.id });
        console.log('delete_observation: deleted', observation.id);
        return { content: [{ type: 'text', text: JSON.stringify({ observation_id: observation.id, deleted: true }, null, 2) }] };
      } catch (err) {
        console.log('delete_observation failed:', err.message);
        return refuse(`Could not delete the observation: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'update_metric',
    {
      title: 'Edit a metric\'s details',
      description:
        'Replace a metric\'s details, e.g. to add how its readings should be read and charted. Give the whole ' +
        'new text, keeping what still applies from the current details (get_asset shows them). No reading ' +
        'changes. Read the new text back to the person and only call this once they say yes.',
      inputSchema: {
        metric_id: z.string().describe('From search_assets or get_asset'),
        details: z.string().min(1).describe(METRIC_DETAILS),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ metric_id, details }) => {
      console.log('update_metric called with:', JSON.stringify({ metric_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing metrics.');
      }
      try {
        const metric = await withDbClient(async (client) => findMetric(client, metric_id, accessibleOrgIds));
        if (!metric) return NOT_A_METRIC(metric_id);
        if (metric.organization_id !== accessibleOrgIds[0]) {
          return refuse(`${metric.name} belongs to another of your organizations; for now metrics can only be edited here in your first one.`);
        }
        const role = await memberRole(cognitoUserId, metric.organization_id);
        if (!['contributor', 'leadership', 'admin'].includes(role)) return refuse('Only contributors, leadership and admins can edit metrics.');
        const { name, unit, benchmark_value, active, value_type, min_value, max_value } = metric;
        const saved = await updateMetric({
          cognitoUserId, entityId: metric.entity_id, metricId: metric.metric_id,
          metric: { name, unit, benchmark_value, details: details.trim(), active, value_type, min_value, max_value },
        });
        console.log('update_metric: updated', metric.metric_id);
        return { content: [{ type: 'text', text: JSON.stringify({ metric_id: metric.metric_id, name: saved.name, details: saved.details }, null, 2) }] };
      } catch (err) {
        console.log('update_metric failed:', err.message);
        return refuse(`Could not edit the metric: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'delete_metric',
    {
      title: 'Delete a metric',
      description:
        'Delete a metric added by mistake, e.g. a duplicate, as the app\'s delete does. All its readings go ' +
        'with it (the observations stay). To remove one reading only, use update_observation with a blank ' +
        'value. A part\'s Inventory metric cannot be deleted. This cannot be undone, so it takes two calls: ' +
        'the first, without confirm, deletes nothing and returns the metric, its readings and the models that ' +
        'use it; show them to the person and, only once they say yes, call again with confirm: true.',
      inputSchema: {
        metric_id: z.string().describe('From search_assets or get_asset'),
        confirm: z.boolean().optional().describe('true only after the person has said yes to deleting what the first call returned'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ metric_id, confirm }) => {
      console.log('delete_metric called with:', JSON.stringify({ metric_id, confirm }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow deleting metrics.');
      }
      try {
        const found = await withDbClient(async (client) => {
          const metric = await findMetric(client, metric_id, accessibleOrgIds);
          if (!metric || confirm === true) return { metric };
          const readings = await findReadings(client, metric_id, accessibleOrgIds);
          const models = (await client.query(
            `SELECT DISTINCT name FROM state_space_models
             WHERE organization_id = ANY($2::uuid[]) AND model_definition::text LIKE '%' || $1 || '%'`,
            [metric.metric_id, accessibleOrgIds]
          )).rows;
          return { metric, readings, models };
        });
        const { metric, readings, models } = found;
        if (!metric) return NOT_A_METRIC(metric_id);
        if (metric.entity_type === 'part' && metric.name === 'Inventory') return refuse('The Inventory metric of a part cannot be deleted.');
        if (metric.organization_id !== accessibleOrgIds[0]) {
          return refuse(`${metric.name} belongs to another of your organizations; for now metrics can only be deleted here in your first one. Delete it in the app instead.`);
        }
        const role = await memberRole(cognitoUserId, metric.organization_id);
        if (!['contributor', 'leadership', 'admin'].includes(role)) return refuse('Only contributors, leadership and admins can delete metrics.');
        if (confirm !== true) {
          return { content: [{ type: 'text', text: JSON.stringify({
            deleted: false,
            will_delete: {
              ...describeMetric(metric),
              reading_count: readings.length,
              readings: readings.map((r) => ({ observation_id: r.observation_id, captured_at_manila: formatManilaTime(r.captured_at), value: r.value })),
              used_by_models: models.map((m) => m.name),
            },
            next: 'Nothing has been deleted. Show this to the person; only if they say yes, call again with confirm: true.',
          }, null, 2) }] };
        }
        await deleteMetric({ cognitoUserId, entityId: metric.entity_id, metricId: metric.metric_id });
        console.log('delete_metric: deleted', metric.metric_id);
        return { content: [{ type: 'text', text: JSON.stringify({ metric_id: metric.metric_id, name: metric.name, deleted: true }, null, 2) }] };
      } catch (err) {
        console.log('delete_metric failed:', err.message);
        return refuse(`Could not delete the metric: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'search_assets',
    {
      title: 'Search assets',
      description:
        'Find assets — tools (equipment, places, fields, containers) and parts (stock) — by name or ' +
        'topic, to get the asset_id and type to link an observation to (add_observation, update_observation_links), ' +
        'or to look at (get_asset) or edit (update_asset). ' +
        'Tools and parts list their metrics — the readings an observation of them can record. A metric\'s details ' +
        'say how to measure it and how to read it; follow them when charting or analysing readings. ' +
        'low_stock lists the parts below their minimum quantity, like the app\'s Low Stock filter, with ' +
        'quantities, unit cost and supplier — use it to plan purchases. ' +
        'sellable lists the parts your own organization sells (not vendors\' parts), as the Sari Sari store shows them, ' +
        'with description, price, quantity and photo. ' +
        'shared lists the tools and parts your organizations share with other organizations, with who each is shared with; get_asset also shows who one is shared with. ' +
        'To go through all the parts (or all the tools), or the low-stock or sellable parts, a page at a time, give type ' +
        '(or low_stock or sellable) with page: 1, then 2, and so on until has_more is false; query then narrows by name. ' +
        'Pages are in name order and hold limit assets (default 10, up to 100).',
      inputSchema: {
        query: z.string().min(1).optional().describe('Name, serial number (tools) or topic, e.g. "azolla pond" or "inverter". Required unless low_stock or type; with those it narrows by name.'),
        low_stock: z.boolean().optional().describe('Only parts below their minimum quantity'),
        sellable: z.boolean().optional().describe('Only parts your own organization sells, with description, price, quantity and photo'),
        shared: z.boolean().optional().describe('Only tools and parts your organizations share with other organizations, with who each is shared with'),
        type: z.enum(['tool', 'part']).optional().describe('List every tool, or every part, in name order, a page at a time (give page)'),
        page: z.number().int().min(1).optional().describe('Which page, from 1, with type or low_stock; the answer says has_more'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results (the page size), default 10 (100 with low_stock)'),
      },
    },
    async ({ query, low_stock, sellable, shared, type, page, limit }) => {
      console.log('search_assets called with:', JSON.stringify({ query, low_stock, sellable, shared, type, page, limit }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (shared) {
        const size = limit || DEFAULT_LIMIT;
        try {
          const rows = await withDbClient(async (client) => (await client.query(
            `SELECT ent.entity_type AS type, ent.entity_id::text AS asset_id, COALESCE(t.name, p.name) AS name, COALESCE(t.category, p.category) AS category,
                    json_agg(json_build_object('organization', o.name, 'note', sh.state_text, 'shared_at', sh.captured_at) ORDER BY sh.captured_at) AS shared_with,
                    COUNT(*) OVER() AS total
             ${SHARES_FROM.replace('WHERE', `LEFT JOIN tools t ON ent.entity_type = 'tool' AND t.id::text = ent.entity_id::text AND t.status::text <> 'removed'
             LEFT JOIN parts p ON ent.entity_type = 'part' AND p.id::text = ent.entity_id::text AND p.removed_at IS NULL
             WHERE COALESCE(t.id, p.id) IS NOT NULL AND ($2::text IS NULL OR COALESCE(t.name, p.name) ILIKE '%' || $2 || '%') AND`)}
             GROUP BY ent.entity_type, ent.entity_id, t.name, p.name, t.category, p.category
             ORDER BY name, asset_id LIMIT $3 OFFSET $4`,
            [accessibleOrgIds, query || null, size, ((page || 1) - 1) * size]
          )).rows);
          console.log(`search_assets shared page ${page || 1}: -> ${rows.length}`);
          if (rows.length === 0) return { content: [{ type: 'text', text: (page || 1) > 1 ? 'No more assets on this page.' : 'Nothing is shared.' }] };
          return { content: [{ type: 'text', text: JSON.stringify(pageOf(rows.map(({ total, shared_with, ...r }) => ({
            ...r, shared_with: shared_with.map((x) => ({ ...x, shared_at: formatManilaTime(x.shared_at) })),
          })), rows[0].total, page || 1, size, 'assets'), null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error listing shared assets: ${err.message}` }], isError: true };
        }
      }
      if (sellable) {
        const size = limit || DEFAULT_LIMIT;
        try {
          // Your own (primary) organization only, like the Sari Sari store: vendors' parts are sellable too.
          const rows = await withDbClient(async (client) => (await client.query(
            `SELECT id::text AS asset_id, name, description, cost_per_unit, unit, current_quantity, image_url, COUNT(*) OVER() AS total
             FROM parts WHERE organization_id = $1 AND sellable = true AND removed_at IS NULL AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%')
             ORDER BY name, id LIMIT $3 OFFSET $4`,
            [accessibleOrgIds[0], query || null, size, ((page || 1) - 1) * size]
          )).rows);
          console.log(`search_assets sellable page ${page || 1}: -> ${rows.length}`);
          if (rows.length === 0) return { content: [{ type: 'text', text: (page || 1) > 1 ? 'No more parts on this page.' : 'No sellable parts.' }] };
          return { content: [{ type: 'text', text: JSON.stringify(pageOf(rows.map(({ total, image_url, ...r }) => ({ type: 'part', ...r, ...(image_url && { photo: photoUrl(image_url) }) })), rows[0].total, page || 1, size, 'assets'), null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error listing sellable parts: ${err.message}` }], isError: true };
        }
      }
      if (low_stock) {
        try {
          // The app's rule: both quantities set and current below minimum.
          const parts = await withDbClient(async (client) => (await client.query(
            `SELECT p.id::text AS asset_id, p.name, p.category, p.current_quantity, p.minimum_quantity, p.unit,
                    p.cost_per_unit, p.supplier, p.storage_location, COUNT(*) OVER() AS total
             FROM parts p
             WHERE p.organization_id = ANY($1::uuid[]) AND p.removed_at IS NULL
               AND p.current_quantity IS NOT NULL AND p.minimum_quantity IS NOT NULL
               AND p.current_quantity < p.minimum_quantity
               AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%')
             ORDER BY p.current_quantity / NULLIF(p.minimum_quantity, 0) NULLS FIRST, p.name, p.id
             LIMIT $3 OFFSET $4`,
            [accessibleOrgIds, query || null, limit || 100, ((page || 1) - 1) * (limit || 100)]
          )).rows);
          console.log(`search_assets low_stock: -> ${parts.length} parts`);
          if (parts.length === 0) return { content: [{ type: 'text', text: page > 1 ? 'No more parts on this page.' : 'No parts are below their minimum quantity.' }] };
          const listed = parts.map(({ total, ...p }) => ({ type: 'part', ...p }));
          return { content: [{ type: 'text', text: JSON.stringify(page ? pageOf(listed, parts[0].total, page, limit || 100, 'assets') : listed, null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error listing low stock: ${err.message}` }], isError: true };
        }
      }
      if (type) {
        const size = limit || DEFAULT_LIMIT;
        try {
          const rows = await withDbClient(async (client) => (await client.query(
            type === 'part'
              ? `SELECT id::text AS asset_id, name, category, current_quantity, minimum_quantity, unit, supplier, COUNT(*) OVER() AS total
                 FROM parts WHERE removed_at IS NULL AND organization_id = ANY($1::uuid[]) AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%')
                 ORDER BY name, id LIMIT $3 OFFSET $4`
              : `SELECT id::text AS asset_id, name, category, status::text AS status, COUNT(*) OVER() AS total
                 FROM tools WHERE organization_id = ANY($1::uuid[]) AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR serial_number ILIKE '%' || $2 || '%')
                 ORDER BY name, id LIMIT $3 OFFSET $4`,
            [accessibleOrgIds, query || null, size, ((page || 1) - 1) * size]
          )).rows);
          console.log(`search_assets ${type} page ${page || 1}: -> ${rows.length}`);
          if (rows.length === 0) return { content: [{ type: 'text', text: (page || 1) > 1 ? 'No more assets on this page.' : `No ${type}s matched.` }] };
          return { content: [{ type: 'text', text: JSON.stringify(pageOf(rows.map(({ total, ...r }) => ({ type, ...r })), rows[0].total, page || 1, size, 'assets'), null, 2) }] };
        } catch (err) {
          return { content: [{ type: 'text', text: `Error listing assets: ${err.message}` }], isError: true };
        }
      }
      if (!query) return { content: [{ type: 'text', text: 'Give a query, or low_stock: true, or type.' }], isError: true };
      const effectiveLimit = limit || DEFAULT_LIMIT;
      try {
        const results = await withDbClient(async (client) => {
          // Name matches first, then the closest by meaning.
          const byName = (await client.query(
            `SELECT 'tool' AS type, id::text AS id, name, category, status::text AS status FROM tools
               WHERE organization_id = ANY($1::uuid[]) AND (name ILIKE '%' || $2 || '%' OR serial_number ILIKE '%' || $2 || '%')
             UNION ALL
             SELECT 'part', id::text, name, category, NULL::text FROM parts
               WHERE removed_at IS NULL AND organization_id = ANY($1::uuid[]) AND name ILIKE '%' || $2 || '%'
             LIMIT $3`,
            [accessibleOrgIds, query, effectiveLimit]
          )).rows;
          const vector = `[${(await generateEmbedding(query)).join(',')}]`;
          const byMeaning = (await client.query(
            `SELECT ue.entity_type AS type, ue.entity_id::text AS id, COALESCE(t.name, p.name) AS name, COALESCE(t.category, p.category) AS category, t.status::text AS status
             FROM unified_embeddings ue
             LEFT JOIN tools t ON ue.entity_type = 'tool' AND t.id = ue.entity_id
             LEFT JOIN parts p ON ue.entity_type = 'part' AND p.id = ue.entity_id
             WHERE ue.organization_id = ANY($1::uuid[]) AND ue.entity_type IN ('tool', 'part') AND (ue.entity_type <> 'part' OR p.removed_at IS NULL)
               AND 1 - (ue.embedding <=> $2::vector) > $4
             ORDER BY ue.embedding <=> $2::vector
             LIMIT $3`,
            [accessibleOrgIds, vector, effectiveLimit, SIMILARITY_THRESHOLD]
          )).rows;
          const seen = new Set();
          const assets = [...byName, ...byMeaning].filter((r) => r.name && !seen.has(r.id) && seen.add(r.id)).slice(0, effectiveLimit);
          const metrics = await findEntityMetrics(client, assets.map((a) => ({ entity_type: a.type, entity_id: a.id })), accessibleOrgIds);
          return assets.map((a) => ({ ...a, metrics: metrics.filter((m) => m.entity_id === a.id) }));
        });
        console.log(`search_assets: -> ${results.length} results`);
        if (results.length === 0) return { content: [{ type: 'text', text: 'No assets matched — try another name.' }] };
        return { content: [{ type: 'text', text: JSON.stringify(results.map((r) => ({
          asset_id: r.id, type: r.type, name: r.name, category: r.category,
          ...(r.status && { status: r.status }),
          ...(r.metrics.length > 0 && { metrics: r.metrics.map(({ tool_id, entity_type, entity_id, ...m }) => m) }),
        })), null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error searching assets: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'adjust_stock',
    {
      title: 'Add or remove stock',
      description:
        'Add to or remove from a part\'s stock, like the app\'s add/remove quantity, with a reason. ' +
        'The change applies to the current stock (never below zero) and is logged in the part\'s ' +
        'history. Find the part with search_assets. Read the change back to the person and only ' +
        'call this once they say yes.',
      inputSchema: {
        part_id: z.string().describe('The part asset_id from search_assets'),
        change: z.number().refine((n) => n !== 0, 'must not be zero').describe('How much to add (positive) or remove (negative), in the part\'s unit'),
        reason: z.string().min(1).describe('Why, e.g. "Bought at the hardware store" or "Used on the eggplants"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ part_id, change, reason }) => {
      console.log('adjust_stock called with:', JSON.stringify({ part_id, change }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow changing stock.' }],
          isError: true,
        };
      }
      try {
        const part = await withDbClient(async (client) => (await client.query(
          `SELECT id::text AS id, name, unit, organization_id FROM parts WHERE removed_at IS NULL AND id::text = $1 AND organization_id = ANY($2::uuid[])`,
          [part_id, accessibleOrgIds]
        )).rows[0]);
        if (!part) return notFound([{ entity_type: 'part', entity_id: part_id }]);
        const { part: updated } = await changeStock({ cognitoUserId, orgId: part.organization_id, partId: part.id, change, reason });
        console.log('adjust_stock: changed', part.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          part: part.name,
          change,
          current_quantity: Number(updated.current_quantity),
          unit: part.unit,
        }, null, 2) }] };
      } catch (err) {
        console.log('adjust_stock failed:', err.message);
        return { content: [{ type: 'text', text: `Could not change the stock: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'search_vendor_parts',
    {
      title: 'Search a vendor\'s parts',
      description:
        'Find what vendors sell: parts in vendor organizations that your organization added (create_asset with ' +
        'vendor_organization_id), with the vendor\'s unit and listed price. Use it to match a receipt line to the ' +
        'vendor\'s own part before set_financial_record_purchases (part_id), and to compare the listed price with what ' +
        'was paid. Separate from search_assets, which only finds your own stock. Give a query, a vendor, or both.',
      inputSchema: {
        query: z.string().min(1).optional().describe('Name or topic, e.g. "sand"; matches by meaning'),
        vendor_organization_id: z.string().optional().describe('Only this vendor\'s parts'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results, default 10'),
      },
    },
    async ({ query, vendor_organization_id, limit }) => {
      console.log('search_vendor_parts called with:', JSON.stringify({ query, vendor_organization_id, limit }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!query && !vendor_organization_id) return { content: [{ type: 'text', text: 'Give a query, a vendor_organization_id, or both.' }], isError: true };
      const effectiveLimit = limit || DEFAULT_LIMIT;
      const columns = `p.id::text AS id, p.name, p.description, p.unit, p.cost_per_unit,
        p.organization_id::text AS vendor_organization_id, vo.name AS vendor_name`;
      const visible = `p.created_by_organization_id = ANY($1::uuid[]) AND ($2::text IS NULL OR p.organization_id::text = $2)`;
      try {
        const parts = await withDbClient(async (client) => {
          const byName = (await client.query(
            `SELECT ${columns} FROM parts p JOIN organizations vo ON vo.id = p.organization_id
             WHERE ${visible} AND p.removed_at IS NULL AND ($3::text IS NULL OR p.name ILIKE '%' || $3 || '%')
             ORDER BY vo.name, p.name LIMIT $4`,
            [accessibleOrgIds, vendor_organization_id || null, query || null, effectiveLimit]
          )).rows;
          if (!query) return byName;
          const vector = `[${(await generateEmbedding(query)).join(',')}]`;
          const byMeaning = (await client.query(
            `SELECT ${columns}
             FROM unified_embeddings ue
             JOIN parts p ON ue.entity_type = 'part' AND p.id = ue.entity_id
             JOIN organizations vo ON vo.id = p.organization_id
             WHERE ${visible} AND p.removed_at IS NULL AND 1 - (ue.embedding <=> $3::vector) > $5
             ORDER BY ue.embedding <=> $3::vector LIMIT $4`,
            [accessibleOrgIds, vendor_organization_id || null, vector, effectiveLimit, SIMILARITY_THRESHOLD]
          )).rows;
          const seen = new Set();
          return [...byName, ...byMeaning].filter((r) => !seen.has(r.id) && seen.add(r.id)).slice(0, effectiveLimit);
        });
        console.log(`search_vendor_parts: -> ${parts.length} parts`);
        if (parts.length === 0) return { content: [{ type: 'text', text: 'No vendor parts matched. Add one with create_asset and vendor_organization_id.' }] };
        return { content: [{ type: 'text', text: JSON.stringify(parts.map((r) => ({
          part_id: r.id, name: r.name,
          ...(r.description && { description: r.description }),
          unit: r.unit,
          listed_price_php: r.cost_per_unit === null ? null : Number(r.cost_per_unit),
          vendor: { organization_id: r.vendor_organization_id, name: r.vendor_name },
        })), null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error searching vendor parts: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'get_asset',
    {
      title: 'Get an asset',
      description:
        'Everything about one tool or part, as its page in the app shows it: details (description, ' +
        'area and exact location, who is accountable, serial number or quantities, cost, supplier), ' +
        'its metrics, a tool\'s actions, recent edits or stock changes, the Systems it is (and was) part of and ' +
        'the components it is (and was) made of, with dates, and the most recent observations as claims (short ' +
        'summaries) with how many there are in all. A System\'s observations include those of everything it is ' +
        'made of, at any depth, from while each was part of it, labelled with the component (from_components; ' +
        'former components marked), so problems with a replaced component stay in view. Its most recent ' +
        'experiences (get_experience for one in full) and how many it has. For older or specific observations ' +
        'use search_claims with asset_id; for a full observation or its photos use get_observation_photos.',
      inputSchema: {
        asset_id: z.string().describe('The asset_id from search_assets'),
      },
    },
    async ({ asset_id }) => {
      console.log('get_asset called with:', JSON.stringify({ asset_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const found = await withDbClient(async (client) => {
          const asset = (await client.query(
            `SELECT 'tool' AS type, row_to_json(t) AS fields, area.name AS area, om.full_name AS accountable_person
             FROM tools t
             LEFT JOIN tools area ON area.id = t.parent_structure_id
             LEFT JOIN organization_members om ON om.user_id::text = t.accountable_person_id::text AND om.organization_id = t.organization_id
             WHERE t.id::text = $1 AND t.organization_id = ANY($2::uuid[])
             UNION ALL
             SELECT 'part', row_to_json(p), area.name, om.full_name
             FROM parts p
             LEFT JOIN tools area ON area.id = p.parent_structure_id
             LEFT JOIN organization_members om ON om.user_id::text = p.accountable_person_id::text AND om.organization_id = p.organization_id
             WHERE p.id::text = $1 AND p.organization_id = ANY($2::uuid[])`,
            [asset_id, accessibleOrgIds]
          )).rows[0];
          if (!asset) return null;
          const shares = (await client.query(
            `SELECT o.name AS organization, sh.state_text AS note, sh.captured_at AS shared_at ${SHARES_FROM} AND ent.entity_id::text = $2
             ORDER BY sh.captured_at`,
            [accessibleOrgIds, asset_id]
          )).rows;
          const memberships = await findMemberships(client, asset_id, accessibleOrgIds);
          // Its own observations and those of everything it is made of, at
          // any depth, from while each was part of it, each once, labelled
          // with the components they are on (former ones marked).
          const observations = (await client.query(
            `WITH RECURSIVE ${MEMBERS_CTE('$1', '$2')}
             SELECT s.id::text AS observation_id, s.captured_at, COALESCE(NULLIF(om.full_name, ''), s.captured_by::text) AS captured_by,
                    c.claim, LEFT(s.state_text, 300) AS text_start,
                    EXISTS(SELECT 1 FROM state_photos ph WHERE ph.state_id = s.id) AS has_photos,
                    array_agg(DISTINCT COALESCE(t.name, pt.name) || CASE WHEN mb.former THEN ' (former component)' ELSE '' END)
                      FILTER (WHERE mb.id <> $1) AS from_components,
                    COUNT(*) OVER () AS total
             FROM state_links sl
             JOIN states s ON s.id = sl.state_id
             JOIN members mb ON mb.id = sl.entity_id::text AND s.captured_at BETWEEN mb.from_at AND mb.to_at
             LEFT JOIN tools t ON sl.entity_type = 'tool' AND t.id = sl.entity_id
             LEFT JOIN parts pt ON sl.entity_type = 'part' AND pt.id = sl.entity_id
             LEFT JOIN LATERAL (
               SELECT cp.content->>'content' AS claim FROM state_perspectives cp
               WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
             ) c ON true
             LEFT JOIN organization_members om
               ON s.captured_by::text = om.cognito_user_id::text AND s.organization_id = om.organization_id
             WHERE sl.entity_type IN ('tool', 'part')
               AND s.organization_id = ANY($2::uuid[])
               AND COALESCE(s.state_text, '') NOT LIKE '{"type":"positive_sum.%'
               AND ${NOT_A_POLICY_STATE('s')}
             GROUP BY s.id, c.claim, om.full_name
             ORDER BY s.captured_at DESC
             LIMIT 5`,
            [asset_id, accessibleOrgIds]
          )).rows;
          const metrics = await findEntityMetrics(client, [{ entity_type: asset.type, entity_id: asset_id }], accessibleOrgIds);
          // The active policies whose state is about this asset
          const policies = (await client.query(
            `SELECT p.id::text AS policy_id, p.title, p.description_text AS text, ds.state_text AS state
             FROM state_links al JOIN policy p ON p.state_id = al.state_id JOIN states ds ON ds.id = p.state_id
             WHERE al.entity_type IN ('tool', 'part') AND al.entity_id::text = $1
               AND p.organization_id = ANY($2::uuid[]) AND p.status = 'active'
             ORDER BY p.title`,
            [asset_id, accessibleOrgIds]
          )).rows;
          if (asset.type === 'part') {
            const stockChanges = (await client.query(
              `SELECT ph.quantity_change, ph.new_quantity, ph.change_reason, ph.changed_at, COALESCE(NULLIF(om.full_name, ''), ph.changed_by::text) AS changed_by
               FROM parts_history ph
               LEFT JOIN LATERAL (SELECT full_name FROM organization_members WHERE cognito_user_id::text = ph.changed_by::text LIMIT 1) om ON true
               WHERE ph.part_id::text = $1
               ORDER BY ph.changed_at DESC
               LIMIT 5`,
              [asset_id]
            )).rows;
            const experiences = await findExperiences(client, { orgIds: accessibleOrgIds, assetId: asset_id, limit: 3 });
            return { asset, observations, stockChanges, metrics, memberships, experiences, shares, policies };
          }
          const actions = (await client.query(
            `SELECT a.id::text AS action_id, a.title, a.status, a.updated_at
             FROM actions a
             WHERE a.organization_id = ANY($2::uuid[]) AND (a.asset_id::text = $1 OR $1 = ANY(a.required_tools::text[]))
             ORDER BY a.status = 'in_progress' DESC, a.updated_at DESC
             LIMIT 5`,
            [asset_id, accessibleOrgIds]
          )).rows;
          const edits = (await client.query(
            `SELECT ah.change_type, ah.field_changed, ah.old_value, ah.new_value, ah.changed_at, COALESCE(NULLIF(om.full_name, ''), ah.changed_by::text) AS changed_by
             FROM asset_history ah
             LEFT JOIN LATERAL (SELECT full_name FROM organization_members WHERE cognito_user_id::text = ah.changed_by::text LIMIT 1) om ON true
             WHERE ah.asset_id::text = $1
             ORDER BY ah.changed_at DESC
             LIMIT 5`,
            [asset_id]
          )).rows;
          const experiences = await findExperiences(client, { orgIds: accessibleOrgIds, assetId: asset_id, limit: 3 });
          return { asset, observations, actions, edits, metrics, memberships, experiences, shares, policies };
        });
        if (!found) return NOT_AN_ASSET(asset_id);
        const { asset, observations, stockChanges, actions, edits, metrics, memberships: ms, experiences, shares, policies } = found;
        const f = asset.fields;
        const keys = asset.type === 'tool'
          ? ['name', 'category', 'description', 'serial_number', 'status', 'storage_location', 'actual_location', 'last_maintenance', 'manual_url']
          : ['name', 'category', 'description', 'current_quantity', 'minimum_quantity', 'unit', 'cost_per_unit', 'supplier', 'storage_location', 'sellable'];
        const details = Object.fromEntries(keys.filter((k) => f[k] !== null && f[k] !== undefined && f[k] !== '').map((k) => [k, f[k]]));
        console.log(`get_asset: ${asset.type} ${asset_id}, ${observations.length} observations`);
        return { content: [{ type: 'text', text: JSON.stringify({
          asset_id,
          type: asset.type,
          ...details,
          ...(f.legacy_storage_vicinity && { storage_vicinity: f.legacy_storage_vicinity }),
          ...(asset.area && { area: asset.area, area_id: f.parent_structure_id }),
          ...(asset.accountable_person && { accountable_person: asset.accountable_person }),
          ...(f.gps_latitude && f.gps_longitude && { gps: `${f.gps_latitude},${f.gps_longitude}` }),
          ...(f.image_url && { photo: photoUrl(f.image_url) }),
          ...(f.created_at && { created_at_manila: formatManilaTime(f.created_at) }),
          link: ASSET_LINK(asset_id),
          ...(shares.length > 0 && { shared_with: shares.map((x) => ({ ...x, shared_at: formatManilaTime(x.shared_at) })) }),
          ...(policies.length > 0 && { policies }),
          ...(ms.partOf.length > 0 && { part_of: ms.partOf }),
          ...(ms.formerlyPartOf.length > 0 && { formerly_part_of: ms.formerlyPartOf }),
          ...(ms.components.length > 0 && { components: ms.components }),
          ...(ms.formerComponents.length > 0 && { former_components: ms.formerComponents }),
          ...(metrics?.length > 0 && { metrics: metrics.map(({ tool_id, entity_type, entity_id, ...m }) => m) }),
          ...(actions?.length > 0 && { actions: actions.map((a) => ({ ...a, updated_at: formatManilaTime(a.updated_at) })) }),
          ...(edits?.length > 0 && { recent_edits: edits.map((e) => ({ ...e, changed_at: formatManilaTime(e.changed_at) })) }),
          ...(stockChanges?.length > 0 && { recent_stock_changes: stockChanges.map((c) => ({
            ...c, quantity_change: Number(c.quantity_change), new_quantity: Number(c.new_quantity), changed_at: formatManilaTime(c.changed_at),
          })) }),
          ...(experiences.total > 0 && {
            experience_count: experiences.total,
            recent_experiences: experiences.experiences.map(({ asset, ...e }) => e),
          }),
          observation_count: Number(observations[0]?.total || 0),
          recent_observations: observations.map((o) => ({
            observation_id: o.observation_id,
            captured_at_manila: formatManilaTime(o.captured_at),
            captured_by: o.captured_by,
            ...(o.claim ? { claim: o.claim } : { text_start: o.text_start }),
            ...(o.from_components && { from_components: o.from_components }),
            has_photos: o.has_photos,
          })),
        }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error getting the asset: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'create_asset',
    {
      title: 'Add an asset',
      description:
        'Add a new tool (equipment, a place, a field, a container) or part (stock counted in units) to ' +
        'CWF, as the app\'s add form does. Check with search_assets that it isn\'t there already. ' +
        'Read the draft back to the person (type, name, each field) and only call this once they say yes.',
      inputSchema: {
        type: z.enum(['tool', 'part']).describe('tool: one tracked item or place; part: stock counted in units'),
        name: z.string().min(1),
        current_quantity: z.number().min(0).optional().describe('Parts only. How many there are now; later changes go through adjust_stock'),
        vendor_organization_id: z.string().optional().describe('Add a part a vendor sells to the vendor\'s organization instead of your own stock (parts only; the vendor org must have no members; find or add it with create_organization). Give name, unit and cost_per_unit (the vendor\'s listed price) and description. Your organization can see it (search_vendor_parts)'),
        ...ASSET_FIELDS,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ type, name, current_quantity, vendor_organization_id, ...fields }) => {
      console.log('create_asset called with:', JSON.stringify({ type, name, vendor_organization_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow adding assets.' }],
          isError: true,
        };
      }
      try {
        if (vendor_organization_id) {
          if (type !== 'part') throw new Error('Only a part can be added to a vendor.');
          const unsupported = Object.keys(fields).filter((k) => fields[k] !== undefined && !['description', 'unit', 'cost_per_unit'].includes(k));
          if (current_quantity !== undefined || unsupported.length > 0) {
            throw new Error(`A vendor's part takes only name, description, unit and cost_per_unit (not ${[...(current_quantity !== undefined ? ['current_quantity'] : []), ...unsupported].join(', ')}).`);
          }
          const role = await memberRole(cognitoUserId, accessibleOrgIds[0]);
          if (!['contributor', 'leadership', 'admin'].includes(role)) throw new Error('Only contributors, leadership and admins can add a vendor\'s parts.');
          const part = await createAsset({
            cognitoUserId, type,
            asset: { name, ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)), sellable: true, vendor_organization_id },
          });
          console.log('create_asset: created vendor part', part.id);
          return { content: [{ type: 'text', text: JSON.stringify({
            part_id: part.id, name: part.name, vendor_organization_id, note: 'Use this part_id on purchases (set_financial_record_purchases). It is found again with search_vendor_parts.',
          }, null, 2) }] };
        }
        if (type === 'tool' && current_quantity !== undefined) throw new Error('current_quantity is not for a tool.');
        // New assets go in the primary org, as new actions do.
        const changes = await assetChanges({ type, fields, orgId: accessibleOrgIds[0], cognitoUserId });
        const created = await createAsset({
          cognitoUserId,
          type,
          asset: { name, ...changes, ...(current_quantity !== undefined && { current_quantity }) },
        });
        console.log('create_asset: created', type, created.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          asset_id: created.id, type, name: created.name, link: ASSET_LINK(created.id),
        }, null, 2) }] };
      } catch (err) {
        console.log('create_asset failed:', err.message);
        return { content: [{ type: 'text', text: `Could not add the asset: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'create_organization',
    {
      title: 'Add an organization',
      description:
        'Add an organization the farm deals with, e.g. a seller like "Prince" or a community or agency. ' +
        'It starts with no members; you are not made a member of it. Organizations are shared across CWF, ' +
        'so first call with create_anyway unset: organizations with a similar name come back and nothing is ' +
        'created. If one of them is the same organization, use it. Otherwise read the name back to the ' +
        'person and only call again with create_anyway true once they say yes.',
      inputSchema: {
        name: z.string().min(1).describe('The organization\'s name as people call it, e.g. "Prince Sand and Gravel"'),
        create_anyway: z.boolean().optional().describe('true once the person has confirmed none of the similar organizations is the one'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ name, create_anyway }) => {
      console.log('create_organization called with:', JSON.stringify({ name, create_anyway }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow adding organizations.' }],
          isError: true,
        };
      }
      try {
        const role = await memberRole(cognitoUserId, accessibleOrgIds[0]);
        if (!['contributor', 'leadership', 'admin'].includes(role)) return refuse('Only contributors, leadership and admins can add organizations.');
        if (!create_anyway) {
          // Never creates: the person confirms the name first, whether or not anything is similar.
          const similar = await findSimilarOrganizations({ cognitoUserId, name });
          return { content: [{ type: 'text', text: JSON.stringify({
            created: false,
            similar_organizations: similar,
            next: similar.length > 0
              ? 'Nothing was created. If one of these is it, use its id. Otherwise ask the person, then call again with create_anyway true.'
              : 'Nothing similar exists and nothing was created. Ask the person to confirm the name, then call again with create_anyway true.',
          }, null, 2) }] };
        }
        const created = await createOrganization({ cognitoUserId, name });
        console.log('create_organization: created', created.id);
        return { content: [{ type: 'text', text: JSON.stringify({ created: true, organization_id: created.id, name: created.name }, null, 2) }] };
      } catch (err) {
        console.log('create_organization failed:', err.message);
        return { content: [{ type: 'text', text: `Could not add the organization: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'add_organization_member',
    {
      title: 'Add a person to an organization',
      description:
        'Superadmin only (an admin of more than one organization). Add a person, by email, to any ' +
        'organization so they can see and change its data. Someone who already has an account joins at once, ' +
        'keeping their name and color. Someone new gets an account and an activation email. Nothing changes for ' +
        'a person who is already a member. Find the organization\'s id with create_organization (similar names). ' +
        'Read the person, organization and role back to the person asking and only call this once they say yes.',
      inputSchema: {
        organization_id: z.string().describe('The organization\'s id'),
        email: z.string().email().describe('The person\'s email'),
        role: z.enum(['admin', 'leadership', 'contributor', 'viewer']).describe('Their role in that organization'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ organization_id, email, role }) => {
      console.log('add_organization_member called with:', JSON.stringify({ organization_id, role }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow adding members.');
      try {
        if (!await isSuperadmin(cognitoUserId)) return refuse('Only a superadmin (an admin of more than one organization) can add members to an organization.');
        const result = await withDbClient(async (client) => {
          const org = (await client.query(`SELECT id, name FROM organizations WHERE id::text = $1`, [organization_id])).rows[0];
          if (!org) return { error: `${organization_id} is not an organization.` };
          const rows = (await client.query(
            `SELECT organization_id::text AS organization_id, user_id, cognito_user_id, full_name, email, favorite_color, is_active
             FROM organization_members WHERE lower(email) = lower($1) ORDER BY created_at ASC`,
            [email]
          )).rows;
          const here = rows.find((r) => r.organization_id === org.id);
          if (here) return { org, added: false, note: here.is_active ? 'Already a member; nothing changed.' : 'Already a member but deactivated; nothing changed.' };
          const person = rows.find((r) => r.is_active) || rows[0];
          if (!person) return { org, invite: true };
          await client.query(
            `INSERT INTO organization_members
               (organization_id, user_id, cognito_user_id, role, super_admin, is_active, full_name, email, favorite_color, created_at)
             VALUES ($1, $2, $3, $4, false, true, $5, $6, $7, NOW())
             ON CONFLICT (cognito_user_id, organization_id) DO NOTHING`,
            [org.id, person.user_id, person.cognito_user_id, role, person.full_name, person.email, person.favorite_color]
          );
          return { org, added: true };
        });
        if (result.error) return refuse(result.error);
        let out = { organization: result.org.name, role };
        if (result.invite) {
          const invited = await inviteUser({ cognitoUserId, orgId: result.org.id, email, organizationName: result.org.name, role });
          out = { ...out, added: true, invited: true, activation_email_sent: invited.emailSent };
        } else {
          out = { ...out, added: result.added, ...(result.note && { note: result.note }) };
        }
        console.log('add_organization_member:', JSON.stringify({ organization_id, added: out.added }));
        return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      } catch (err) {
        console.log('add_organization_member failed:', err.message);
        return refuse(`Could not add the member: ${err.message}`);
      }
    }
  );

  // Superadmin gate shared by the member tools; returns a refusal or null.
  const memberToolRefusal = async (what) => {
    if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
    if (what && !canWrite) return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow changing members.');
    if (!await isSuperadmin(cognitoUserId)) return refuse('Only a superadmin (an admin of more than one organization) can manage organization members.');
    return null;
  };

  server.registerTool(
    'list_organizations',
    {
      title: 'List organizations',
      description:
        'Superadmin only. Every active organization in CWF with its id, to find the organization_id for ' +
        'list_organization_members, add_organization_member or set_organization_member. Give name to narrow it.',
      inputSchema: {
        name: z.string().optional().describe('Only organizations whose name contains this'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ name }) => {
      try {
        const refused = await memberToolRefusal(false);
        if (refused) return refused;
        const organizations = await withDbClient(async (client) => (await client.query(
          `SELECT id, name FROM organizations WHERE is_active IS NOT FALSE AND ($1::text IS NULL OR name ILIKE '%' || $1 || '%') ORDER BY name`,
          [name ?? null]
        )).rows);
        return { content: [{ type: 'text', text: JSON.stringify({ organizations }, null, 2) }] };
      } catch (err) {
        console.log('list_organizations failed:', err.message);
        return refuse(`Could not list the organizations: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'list_organization_members',
    {
      title: 'List an organization\'s members',
      description:
        'Superadmin only. The people in any organization, with their email, role and whether they are active ' +
        '(deactivated people are included). Use it before add_organization_member or set_organization_member.',
      inputSchema: {
        organization_id: z.string().describe('The organization\'s id'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ organization_id }) => {
      try {
        const refused = await memberToolRefusal(false);
        if (refused) return refused;
        const members = await withDbClient(async (client) => (await client.query(
          `SELECT full_name, email, role, is_active FROM organization_members
           WHERE organization_id::text = $1 ORDER BY is_active DESC, full_name`,
          [organization_id]
        )).rows);
        return { content: [{ type: 'text', text: JSON.stringify({ organization_id, members }, null, 2) }] };
      } catch (err) {
        console.log('list_organization_members failed:', err.message);
        return refuse(`Could not list the members: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'set_organization_member',
    {
      title: 'Change or deactivate an organization member',
      description:
        'Superadmin only. Change a member\'s role in an organization, deactivate them (they lose access ' +
        'but their history stays) or reactivate them. Only what is given changes. Refuses to deactivate or demote ' +
        'the last active admin, and to deactivate yourself. Find the person with list_organization_members. ' +
        'Read the change back to the person asking and only call this once they say yes.',
      inputSchema: {
        organization_id: z.string().describe('The organization\'s id'),
        email: z.string().email().describe('The member\'s email'),
        role: z.enum(['admin', 'leadership', 'contributor', 'viewer']).optional().describe('Their new role'),
        is_active: z.boolean().optional().describe('false deactivates, true reactivates'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ organization_id, email, role, is_active }) => {
      console.log('set_organization_member called with:', JSON.stringify({ organization_id, role, is_active }));
      try {
        const refused = await memberToolRefusal(true);
        if (refused) return refused;
        if (role === undefined && is_active === undefined) return refuse('Give a role or is_active to change.');
        const result = await withDbClient(async (client) => {
          const member = (await client.query(
            `SELECT cognito_user_id::text AS cognito_user_id, role, is_active FROM organization_members
             WHERE organization_id::text = $1 AND lower(email) = lower($2)`,
            [organization_id, email]
          )).rows[0];
          if (!member) return { error: 'No member with that email in this organization. Add them with add_organization_member.' };
          const newRole = role ?? member.role;
          const newActive = is_active ?? member.is_active;
          if (newRole === member.role && newActive === member.is_active) return { member, changed: false };
          if (!newActive && member.cognito_user_id === cognitoUserId) return { error: 'You cannot deactivate yourself.' };
          if (member.is_active && member.role === 'admin' && (!newActive || newRole !== 'admin')) {
            const admins = Number((await client.query(
              `SELECT COUNT(*) AS n FROM organization_members WHERE organization_id::text = $1 AND role = 'admin' AND is_active = true`,
              [organization_id]
            )).rows[0].n);
            if (admins <= 1) return { error: 'That is the last active admin of this organization; make someone else admin first.' };
          }
          await client.query(
            `UPDATE organization_members SET role = $3, is_active = $4 WHERE organization_id::text = $1 AND lower(email) = lower($2)`,
            [organization_id, email, newRole, newActive]
          );
          return { member: { role: newRole, is_active: newActive }, changed: true };
        });
        if (result.error) return refuse(result.error);
        console.log('set_organization_member:', JSON.stringify({ organization_id, ...result }));
        return { content: [{ type: 'text', text: JSON.stringify({ organization_id, email, role: result.member.role, is_active: result.member.is_active, changed: result.changed }, null, 2) }] };
      } catch (err) {
        console.log('set_organization_member failed:', err.message);
        return refuse(`Could not change the member: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'update_asset',
    {
      title: 'Edit an asset',
      description:
        'Change a tool\'s or part\'s details, as the app\'s edit form does. Only the fields given change; ' +
        'null clears one. Stock goes through adjust_stock, not here, so every change is logged. Find the ' +
        'asset with search_assets and see its current details with get_asset. Read the changes back to ' +
        'the person and only call this once they say yes.',
      inputSchema: {
        asset_id: z.string().describe('The asset_id from search_assets'),
        name: z.string().min(1).optional(),
        ...ASSET_FIELDS,
        concluded: z.boolean().optional().describe(
          'Tools only. true concludes it: its purpose is complete, or it can no longer or will no longer ' +
          'be worked with (a marker whose experiment is done, a pond whose liner failed). It leaves the ' +
          'active asset lists but keeps its history and experiences. false makes it available again.'),
        removed: z.boolean().optional().describe(
          'Parts only. false restores a part that delete_part removed (it has history), so it is listed again.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ asset_id, concluded, removed, ...fields }) => {
      console.log('update_asset called with:', JSON.stringify({ asset_id, concluded, removed, fields: Object.keys(fields) }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing assets.' }],
          isError: true,
        };
      }
      if (concluded === undefined && removed === undefined && Object.values(fields).every((v) => v === undefined)) {
        return { content: [{ type: 'text', text: 'Give at least one field to change.' }], isError: true };
      }
      try {
        const asset = await withDbClient(async (client) => (await client.query(
          `SELECT 'tool' AS type, id::text AS id, organization_id FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])
           UNION ALL
           SELECT 'part', id::text, organization_id FROM parts WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
          [asset_id, accessibleOrgIds]
        )).rows[0]);
        if (!asset) return NOT_AN_ASSET(asset_id);
        if (concluded !== undefined && asset.type === 'part') {
          return { content: [{ type: 'text', text: 'concluded is not for a part.' }], isError: true };
        }
        if (removed !== undefined && asset.type !== 'part') {
          return { content: [{ type: 'text', text: 'removed is for a part. A tool is removed with remove_asset and made available again with concluded: false.' }], isError: true };
        }
        if (removed === true) {
          return { content: [{ type: 'text', text: 'To remove a part use delete_part; here removed can only be false, to restore it.' }], isError: true };
        }
        const changes = await assetChanges({ type: asset.type, fields, orgId: asset.organization_id, cognitoUserId });
        if (concluded !== undefined) changes.status = concluded ? 'concluded' : 'available';
        if (removed === false) {
          await withDbClient((client) => client.query(`UPDATE parts SET removed_at = NULL WHERE id::text = $1`, [asset.id]));
        }
        const updated = Object.keys(changes).length === 0 && removed === false
          ? { name: undefined }
          : await updateAsset({ cognitoUserId, orgId: asset.organization_id, type: asset.type, assetId: asset.id, changes });
        console.log('update_asset: updated', asset.type, asset.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          asset_id: asset.id, type: asset.type, name: updated.name, changed: [...Object.keys(fields).filter((k) => fields[k] !== undefined), ...(concluded !== undefined ? ['concluded'] : []), ...(removed === false ? ['restored'] : [])],
          link: ASSET_LINK(asset.id),
        }, null, 2) }] };
      } catch (err) {
        console.log('update_asset failed:', err.message);
        return { content: [{ type: 'text', text: `Could not edit the asset: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'remove_asset',
    {
      title: 'Remove a tool',
      description:
        'Remove a tool that should not have been recorded, such as a duplicate record or a mistake, as the ' +
        'app\'s remove button does. It leaves the asset lists but its history is kept, and it can be made ' +
        'available again. For a tool whose purpose is complete, or that can no longer be worked with, use ' +
        'update_asset concluded instead. Tools only; only admins can remove, as in the app. Read the tool ' +
        'back to the person (name, serial number) and only call this once they say yes.',
      inputSchema: {
        asset_id: z.string().describe('The tool\'s asset_id from search_assets'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ asset_id }) => {
      console.log('remove_asset called with:', JSON.stringify({ asset_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow removing assets.' }],
          isError: true,
        };
      }
      try {
        const asset = await withDbClient(async (client) => (await client.query(
          `SELECT 'tool' AS type, id::text AS id, organization_id, name, serial_number FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])
           UNION ALL
           SELECT 'part', id::text, organization_id, name, NULL FROM parts WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
          [asset_id, accessibleOrgIds]
        )).rows[0]);
        if (!asset) return NOT_AN_ASSET(asset_id);
        if (asset.type === 'part') {
          return { content: [{ type: 'text', text: 'Only tools can be removed here. A stock item is deleted in the app, which cannot be undone.' }], isError: true };
        }
        if (await memberRole(cognitoUserId, asset.organization_id) !== 'admin') {
          return { content: [{ type: 'text', text: 'Only admins can remove a tool, as in the app.' }], isError: true };
        }
        await updateAsset({ cognitoUserId, orgId: asset.organization_id, type: 'tool', assetId: asset.id, changes: { status: 'removed' } });
        console.log('remove_asset: removed', asset.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          asset_id: asset.id, name: asset.name, serial_number: asset.serial_number, removed: true, link: ASSET_LINK(asset.id),
        }, null, 2) }] };
      } catch (err) {
        console.log('remove_asset failed:', err.message);
        return { content: [{ type: 'text', text: `Could not remove the asset: ${err.message}` }], isError: true };
      }
    }
  );

  // One stock item, or a batch (superadmin only). A part with history (stock
  // changes, orders or purchase lines) is hidden, not erased: it can be restored.
  const deletePartsHandler = ({ batch }) => async ({ part_ids, part_id }) => {
    const ids = batch ? [...new Set(part_ids)] : [part_id];
    console.log(batch ? 'delete_parts called with:' : 'delete_part called with:', JSON.stringify({ ids }));
    if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
    if (!canWrite) {
      return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow deleting parts.');
    }
    try {
      const superadmin = await isSuperadmin(cognitoUserId);
      if (batch && !superadmin) {
        return refuse('Only a superadmin (an admin of more than one organization) can delete parts in a batch.');
      }
      // Others delete only in organizations they belong to; a superadmin in any.
      const found = await partsWithHistory(ids, superadmin ? null : accessibleOrgIds);
      const missing = ids.filter((id) => !found.some((p) => p.id === id));
      if (!batch && missing.length > 0) return NOT_AN_ASSET(part_id);
      if (!batch && !superadmin && await memberRole(cognitoUserId, found[0].organization_id) !== 'admin') {
        return refuse('Only admins can delete a part, as in the app.');
      }
      const results = [];
      for (const p of found) {
        const hasHistory = Number(p.history_count) + Number(p.order_count) + Number(p.purchase_count) > 0;
        try {
          if (hasHistory) {
            await withDbClient((client) => client.query(`UPDATE parts SET removed_at = COALESCE(removed_at, now()) WHERE id::text = $1`, [p.id]));
            console.log('delete_part: removed', p.id);
            results.push({ part_id: p.id, name: p.name, removed: true, deleted: false,
              note: 'It has history, so it is hidden from lists and searches and its history is kept. Restore it with update_asset removed: false.' });
          } else {
            await deletePart({ cognitoUserId, orgId: p.organization_id, partId: p.id });
            console.log('delete_part: deleted', p.id);
            results.push({ part_id: p.id, name: p.name, deleted: true });
          }
        } catch (err) {
          console.log('delete_part failed:', p.id, err.message);
          results.push({ part_id: p.id, name: p.name, deleted: false, removed: false, error: err.message });
        }
      }
      const out = batch ? { results, not_found: missing } : results[0];
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], ...(results.some((r) => r.error) && { isError: true }) };
    } catch (err) {
      console.log('delete_part failed:', err.message);
      return refuse(`Could not delete the part: ${err.message}`);
    }
  };

  server.registerTool(
    'delete_part',
    {
      title: 'Delete a part',
      description:
        'Delete a part (stock item) that should not have been recorded. Admins of its organization only ' +
        '(a superadmin, in any). A part with no history is deleted permanently. One with history (stock ' +
        'changes, orders or purchases) is only removed: hidden from lists and searches with its history ' +
        'kept, and restorable with update_asset removed: false. Read the part back (name) to the person ' +
        'and only call this once they say yes.',
      inputSchema: {
        part_id: z.string().describe('The part\'s asset_id from search_assets'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    deletePartsHandler({ batch: false })
  );

  server.registerTool(
    'delete_parts',
    {
      title: 'Delete parts in a batch',
      description:
        'Delete several parts (stock items) at once. Superadmin only (an admin of more than one ' +
        'organization). Parts with no history are deleted permanently; those with history (stock changes, ' +
        'orders or purchases) are only removed: hidden with their history kept, restorable with ' +
        'update_asset removed: false. Each part is reported as deleted, removed or with its error.',
      inputSchema: {
        part_ids: z.array(z.string()).min(1).max(100).describe('The parts\' asset_ids from search_assets'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    deletePartsHandler({ batch: true })
  );

  server.registerTool(
    'list_offers',
    {
      title: 'List offers',
      description:
        'The tools and parts your organizations offer for sale or for rent: price (per day for a rental), ' +
        'description, and the organizations each is shared with. Give asset_id (search_assets) for one asset\'s ' +
        'offers. Withdrawn offers are not listed.',
      inputSchema: {
        asset_id: z.string().optional().describe('Only offers on this tool or part'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ asset_id }) => {
      console.log('list_offers called with:', JSON.stringify({ asset_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const offers = await withDbClient(async (client) => (await client.query(
          `SELECT s.id::text AS offer_id, o.kind, o.price::float AS price_php, s.state_text AS description,
                  l.entity_type AS asset_type, l.entity_id::text AS asset_id, COALESCE(t.name, p.name) AS asset_name,
                  COALESCE((SELECT array_agg(org.name ORDER BY org.name)
                              FROM state_links sh
                              JOIN state_links so ON so.state_id = sh.state_id AND so.entity_type = 'organization'
                              JOIN organizations org ON org.id::text = so.entity_id::text
                             WHERE sh.entity_type = 'state' AND sh.entity_id = s.id
                               AND NOT EXISTS (SELECT 1 FROM state_links e WHERE e.entity_type = 'ends' AND e.entity_id = sh.state_id)), '{}') AS shared_with
             FROM states s
             JOIN offers o ON o.state_id = s.id
             JOIN state_links l ON l.state_id = s.id AND l.entity_type IN ('tool', 'part')
             LEFT JOIN tools t ON l.entity_type = 'tool' AND t.id = l.entity_id
             LEFT JOIN parts p ON l.entity_type = 'part' AND p.id = l.entity_id
            WHERE s.organization_id = ANY($1::uuid[])
              AND ($2::text IS NULL OR l.entity_id::text = $2)
              AND NOT EXISTS (SELECT 1 FROM state_links e WHERE e.entity_type = 'ends' AND e.entity_id = s.id)
            ORDER BY s.captured_at DESC`,
          [accessibleOrgIds, asset_id ?? null]
        )).rows);
        console.log(`list_offers: -> ${offers.length} offers`);
        if (offers.length === 0) return { content: [{ type: 'text', text: 'No offers.' }] };
        return { content: [{ type: 'text', text: JSON.stringify(offers, null, 2) }] };
      } catch (err) {
        console.log('list_offers failed:', err.message);
        return refuse(`Could not list the offers: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'create_offer',
    {
      title: 'Offer a tool or part',
      description:
        'Offer a tool or part for sale or for rent. The description is saved as an observation on the asset ' +
        '(so it is searched like any other), with the price. visible_to names the organizations that see it in ' +
        'the store, e.g. ["Public"] for anyone or ["Lesters parents"]: everyone in a named organization sees ' +
        'it, and organizations that are members of it too. Offering is separate from sharing the asset\'s ' +
        'history: this shows only the price and description. Find the asset with search_assets. To change an ' +
        'offer, withdraw_offer it and create the new one. Read the asset, kind, price, description and ' +
        'organizations back to the person and only call this once they say yes.',
      inputSchema: {
        asset_id: z.string().describe('The tool or part\'s asset_id'),
        kind: z.enum(['sale', 'rental']).describe('sale: a price to buy it; rental: a price per day to borrow it'),
        price_php: z.number().min(0).describe('The price in pesos (per day for a rental)'),
        description: z.string().optional().describe('What it is and its condition, in the person\'s words; this is what people search'),
        visible_to: z.array(z.string()).min(1).describe('Names of the organizations that see the offer, e.g. "Public"'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ asset_id, kind, price_php, description, visible_to }) => {
      console.log('create_offer called with:', JSON.stringify({ asset_id, kind, price_php, visible_to }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow creating offers.');
      }
      try {
        const { asset, orgs } = await withDbClient(async (client) => ({
          asset: (await client.query(
            `SELECT 'tool' AS type, id::text AS id, name FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])
             UNION ALL
             SELECT 'part', id::text, name FROM parts WHERE removed_at IS NULL AND id::text = $1 AND organization_id = ANY($2::uuid[])`,
            [asset_id, accessibleOrgIds]
          )).rows[0],
          orgs: (await client.query(
            `SELECT id::text AS id, name FROM organizations WHERE is_active IS NOT FALSE AND lower(name) = ANY($1::text[])`,
            [visible_to.map((n) => n.trim().toLowerCase())]
          )).rows,
        }));
        if (!asset) return refuse(`No tool or part ${asset_id} in your organizations. Find it with search_assets.`);
        const unknown = visible_to.filter((n) => !orgs.some((o) => o.name.toLowerCase() === n.trim().toLowerCase()));
        if (unknown.length > 0) return refuse(`No organization named: ${unknown.join(', ')}. Nothing was saved.`);
        const twice = orgs.filter((o, i) => orgs.some((x, j) => j !== i && x.name.toLowerCase() === o.name.toLowerCase())).map((o) => o.name);
        if (twice.length > 0) return refuse(`More than one organization is named ${[...new Set(twice)].join(', ')}, so it is unclear which one. Nothing was saved.`);

        const created = await createOffer({ cognitoUserId, offer: { entity_type: asset.type, entity_id: asset.id, kind, price: price_php, description: description ?? '' } });
        for (const org of orgs) await shareOffer({ cognitoUserId, offerId: created.state_id, organizationId: org.id, organizationName: org.name });
        console.log('create_offer: created', created.state_id);
        return { content: [{ type: 'text', text: JSON.stringify({
          offer_id: created.state_id, asset: asset.name, kind, price_php, visible_to: orgs.map((o) => o.name),
        }, null, 2) }] };
      } catch (err) {
        console.log('create_offer failed:', err.message);
        return refuse(`Could not create the offer: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'withdraw_offer',
    {
      title: 'Withdraw an offer',
      description:
        'Withdraw an offer of a tool or part (find it with list_offers). It stops showing in the store and is ' +
        'kept as history. To change an offer, withdraw it and create the new one. Confirm with the person first.',
      inputSchema: {
        offer_id: z.string().describe('The offer_id from list_offers'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ offer_id }) => {
      console.log('withdraw_offer called with:', JSON.stringify({ offer_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return refuse('This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow withdrawing offers.');
      }
      try {
        await withdrawOffer({ cognitoUserId, offerId: offer_id });
        return { content: [{ type: 'text', text: JSON.stringify({ withdrawn: true, offer_id }, null, 2) }] };
      } catch (err) {
        console.log('withdraw_offer failed:', err.message);
        return refuse(`Could not withdraw the offer: ${err.message}`);
      }
    }
  );

  server.registerTool(
    'link_assets',
    {
      title: 'Make assets part of a System',
      description:
        'Make tools or parts components of a System (a tool whose category is System; set it with ' +
        'update_asset), e.g. the inverter and batteries part of the Solar System. A System can be part of ' +
        'another System. Each link is recorded as an observation on the component, linked to the System, ' +
        'so it shows in both histories. Give since to backdate it to when it actually became part of the System ' +
        '(e.g. when the goats arrived): the System then rolls up its observations from that day. For a component ' +
        'already part of it, since corrects that date. Components that joined on different days take one call ' +
        'per day. Find assets with search_assets; confirm with the person first.',
      inputSchema: {
        system_id: z.string().describe('The System\'s asset_id'),
        member_ids: z.array(z.string()).min(1).max(25).describe('asset_ids of the tools or parts that are part of it'),
        since: MEMBERSHIP_DAY.optional().describe('The day it became part of the System, YYYY-MM-DD (Asia/Manila); leave out for today'),
        note: z.string().optional().describe('Anything worth saying about how it fits in, added to each observation'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ system_id, member_ids, since, note }) => {
      console.log('link_assets called with:', JSON.stringify({ system_id, member_ids, since }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow linking assets.' }],
          isError: true,
        };
      }
      if (since && since > manilaDateString(new Date())) {
        return { content: [{ type: 'text', text: `${since} is in the future; give the day it actually became part of the System.` }], isError: true };
      }
      try {
        const { system, members, above, current } = await withDbClient(async (client) => {
          const system = (await client.query(
            `SELECT id::text AS id, name, category FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
            [system_id, accessibleOrgIds]
          )).rows[0];
          if (!system) return {};
          const members = (await client.query(
            `SELECT 'tool' AS type, id::text AS id, name FROM tools WHERE id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])
             UNION ALL
             SELECT 'part', id::text, name FROM parts WHERE removed_at IS NULL AND id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])`,
            [member_ids, accessibleOrgIds]
          )).rows;
          // The System and every System it is part of, at any depth: none of
          // these can become its component.
          const above = (await client.query(
            `WITH RECURSIVE up(id) AS (
               SELECT $1::text
               UNION
               SELECT p.entity_id::text FROM up
               JOIN state_links m ON m.entity_type IN ('tool', 'part') AND m.entity_id::text = up.id
               JOIN state_links p ON p.state_id = m.state_id AND p.entity_type = 'part_of'
               JOIN states s ON s.id = m.state_id AND s.organization_id = ANY($2::uuid[])
               WHERE NOT EXISTS (SELECT 1 FROM state_links e WHERE e.entity_type = 'ends' AND e.entity_id = s.id)
             )
             SELECT id FROM up`,
            [system_id, accessibleOrgIds]
          )).rows.map((r) => r.id);
          // Current memberships: the part_of observations not yet ended.
          const current = (await client.query(
            `SELECT m.entity_id::text AS member_id, s.id::text AS observation_id, s.organization_id, s.captured_at
             FROM state_links p
             JOIN state_links m ON m.state_id = p.state_id AND m.entity_type IN ('tool', 'part')
             JOIN states s ON s.id = p.state_id AND s.organization_id = ANY($2::uuid[])
             WHERE p.entity_type = 'part_of' AND p.entity_id::text = $1
               AND NOT EXISTS (SELECT 1 FROM state_links e WHERE e.entity_type = 'ends' AND e.entity_id = s.id)`,
            [system_id, accessibleOrgIds]
          )).rows;
          return { system, members, above, current };
        });
        if (!system) return NOT_AN_ASSET(system_id);
        if (system.category !== 'System') {
          return { content: [{ type: 'text', text: `${system.name} is not a System (its category is ${system.category || 'not set'}). Set its category to System with update_asset first.` }], isError: true };
        }
        const missing = member_ids.filter((id) => !members.some((m) => m.id === id));
        if (missing.length > 0) return NOT_AN_ASSET(missing.join(', '));

        const results = [];
        for (const member of members) {
          if (above.includes(member.id)) { results.push({ asset: member.name, result: `not linked: ${system.name} is part of it` }); continue; }
          const joined = current.find((c) => c.member_id === member.id);
          if (joined) {
            if (!since || manilaDateString(new Date(joined.captured_at)) === since) {
              results.push({ asset: member.name, result: 'already part of it' });
              continue;
            }
            try {
              await updateObservation({ cognitoUserId, orgId: joined.organization_id, observationId: joined.observation_id, changes: { captured_at: dayStart(since) } });
              results.push({ asset: member.name, result: `already part of it; now since ${since}` });
            } catch (err) {
              results.push({ asset: member.name, result: `date not changed: ${err.message}` });
            }
            continue;
          }
          try {
            await createObservation({
              cognitoUserId,
              observation: {
                state_text: `${member.name} is part of ${system.name}.${note?.trim() ? ` ${note.trim()}` : ''}`,
                ...(since && { captured_at: dayStart(since) }),
                photos: [],
                links: [{ entity_type: member.type, entity_id: member.id }, { entity_type: 'part_of', entity_id: system.id }],
              },
            });
            results.push({ asset: member.name, result: since ? `linked, since ${since}` : 'linked' });
          } catch (err) {
            results.push({ asset: member.name, result: `not linked: ${err.message}` });
          }
        }
        console.log('link_assets:', JSON.stringify(results));
        return { content: [{ type: 'text', text: JSON.stringify({ system: system.name, results }, null, 2) }] };
      } catch (err) {
        console.log('link_assets failed:', err.message);
        return { content: [{ type: 'text', text: `Could not link the assets: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'unlink_assets',
    {
      title: 'Take assets out of a System',
      description:
        'Take components out of a System, e.g. when the inverter is replaced. Records an observation on ' +
        'each component that it was removed (with the reason, if given), ending its membership; nothing is ' +
        'deleted, so the System keeps showing what was observed while it was part of it, marked as a former ' +
        'component. Confirm with the person first.',
      inputSchema: {
        system_id: z.string().describe('The System\'s asset_id'),
        member_ids: z.array(z.string()).min(1).max(25).describe('asset_ids of the components to take out'),
        reason: z.string().optional().describe('Why it was taken out, e.g. "Replaced; it showed panel voltage at night"'),
        until: MEMBERSHIP_DAY.optional().describe('The day it stopped being part of it, YYYY-MM-DD (Asia/Manila), to backdate; leave out for now'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ system_id, member_ids, reason, until }) => {
      console.log('unlink_assets called with:', JSON.stringify({ system_id, member_ids, until }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow unlinking assets.' }],
          isError: true,
        };
      }
      const today = manilaDateString(new Date());
      if (until && until > today) {
        return { content: [{ type: 'text', text: `${until} is in the future; take it out on the day it actually left.` }], isError: true };
      }
      try {
        // Current memberships only: the part_of observations not yet ended.
        const links = await withDbClient(async (client) => (await client.query(
          `SELECT s.id::text AS observation_id, s.captured_at, m.entity_type AS type, m.entity_id::text AS member_id,
                  COALESCE(t.name, pt.name) AS name, sys.name AS system
           FROM state_links p
           JOIN state_links m ON m.state_id = p.state_id AND m.entity_type IN ('tool', 'part')
           JOIN states s ON s.id = p.state_id
           JOIN tools sys ON sys.id = p.entity_id
           LEFT JOIN tools t ON m.entity_type = 'tool' AND t.id = m.entity_id
           LEFT JOIN parts pt ON m.entity_type = 'part' AND pt.id = m.entity_id
           WHERE p.entity_type = 'part_of' AND p.entity_id::text = $1
             AND m.entity_id::text = ANY($2::text[]) AND s.organization_id = ANY($3::uuid[])
             AND NOT EXISTS (SELECT 1 FROM state_links e WHERE e.entity_type = 'ends' AND e.entity_id = s.id)`,
          [system_id, member_ids, accessibleOrgIds]
        )).rows);
        const results = [];
        for (const id of member_ids) {
          const mine = links.filter((l) => l.member_id === id);
          if (mine.length === 0) { results.push({ asset_id: id, result: 'is not part of it' }); continue; }
          const { type, name, system } = mine[0];
          const joinedOn = mine.map((l) => manilaDateString(new Date(l.captured_at))).sort().pop();
          if (until && until < joinedOn) { results.push({ asset: name, result: `not taken out: it became part of it on ${joinedOn}, after ${until}` }); continue; }
          try {
            await createObservation({
              cognitoUserId,
              observation: {
                state_text: `${name} removed from ${system}.${reason?.trim() ? ` ${reason.trim()}` : ''}`,
                // A day before today ends at that day's close; today is now.
                ...(until && until < today && { captured_at: dayEnd(until) }),
                photos: [],
                links: [
                  { entity_type: type, entity_id: id },
                  ...mine.map((l) => ({ entity_type: 'ends', entity_id: l.observation_id })),
                ],
              },
            });
            results.push({ asset: name, result: 'taken out' });
          } catch (err) {
            results.push({ asset: name, result: `not taken out: ${err.message}` });
          }
        }
        console.log('unlink_assets:', JSON.stringify(results));
        return { content: [{ type: 'text', text: JSON.stringify({ results }, null, 2) }] };
      } catch (err) {
        console.log('unlink_assets failed:', err.message);
        return { content: [{ type: 'text', text: `Could not unlink the assets: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'search_experiences',
    {
      title: 'Search experiences',
      description:
        'Find experiences: write-ups, on a tool or part or on nothing in particular, of initial states (how things were), actions (what ' +
        'was done) and final states (how they turned out), each an existing observation or action. Filter by ' +
        'asset_id, by when they were written up (relative or date_from/date_to), or by the observations and ' +
        'actions in them. Experiences have no text of their own, so to find them by topic, search_claims or ' +
        'search_actions first and pass the ids found. Newest first, each with a short label per component. ' +
        'Open one in full with get_experience.',
      inputSchema: {
        asset_id: z.string().optional().describe('Only experiences on this tool or part'),
        observation_ids: z.array(z.string()).max(50).optional().describe('Only experiences that include any of these observations'),
        action_ids: z.array(z.string()).max(50).optional().describe('Only experiences that include any of these actions'),
        relative: SEARCH_INPUTS.relative,
        date_from: SEARCH_INPUTS.date_from,
        date_to: SEARCH_INPUTS.date_to,
        limit: z.number().int().min(1).max(50).optional().describe('Max results, default 10'),
      },
    },
    async ({ asset_id, observation_ids, action_ids, relative, date_from, date_to, limit }) => {
      console.log('search_experiences called with:', JSON.stringify({ asset_id, observation_ids, action_ids, relative, date_from, date_to, limit }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      const { resolvedFrom, resolvedTo } = resolveWindow('search_experiences', { relative, date_from, date_to });
      try {
        const found = await withDbClient((client) => findExperiences(client, {
          orgIds: accessibleOrgIds, assetId: asset_id, observationIds: observation_ids, actionIds: action_ids,
          from: resolvedFrom, to: resolvedTo, limit: limit || DEFAULT_LIMIT,
        }));
        console.log(`search_experiences: -> ${found.experiences.length} of ${found.total}`);
        if (found.total === 0) return { content: [{ type: 'text', text: 'No experiences matched.' }] };
        return { content: [{ type: 'text', text: JSON.stringify(found, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error searching experiences: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'get_experience',
    {
      title: 'Get an experience',
      description:
        'One experience in full, as its page in the app shows it: the tool or part it is on (if any), who wrote it ' +
        'up, and each initial state, action and final state in order. Observations come with their note, ' +
        'claim, readings and whether they have photos (get_observation_photos to see them); actions with ' +
        'their title, type, status, completion date and claim (the account of what was done), plus the ' +
        'person\'s own rewrite of that claim for this experience if there is one, and the photos on the ' +
        'action\'s observations with whether each is included in this write-up (action_photos on ' +
        'update_experience picks them). An experience need not be on an asset. Each action gives existing_state_ids, ' +
        'the observations that are its existing state. linked_assets lists the assets linked directly (its own ' +
        'asset, each action\'s asset and tools used, and the assets its observations are on) and span the days it ' +
        'covers (to today while an action is open): search_claims with each asset_id and date_from/date_to over ' +
        'the span finds observations that may belong in it, to suggest to the person. To say what an experience shows, ' +
        'synthesise from all of it: the existing state, what was done, and every next state in time order. Next ' +
        'states are observations, not verdicts; "no change yet" is information.',
      inputSchema: {
        experience_id: z.string().describe('The experience_id from search_experiences or get_asset'),
      },
    },
    async ({ experience_id }) => {
      console.log('get_experience called with:', JSON.stringify({ experience_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const found = await withDbClient(async (client) => {
          const experience = (await client.query(
            `SELECT e.id::text AS id, e.entity_type AS type, e.entity_id::text AS asset_id, COALESCE(t.name, p.name) AS asset,
                    e.created_at, e.closed_at, e.metadata, om.full_name AS written_by
             FROM experiences e
             LEFT JOIN tools t ON e.entity_type = 'tool' AND t.id = e.entity_id
             LEFT JOIN parts p ON e.entity_type = 'part' AND p.id = e.entity_id
             LEFT JOIN organization_members om ON om.id = e.created_by
             WHERE e.id::text = $1 AND e.organization_id = ANY($2::uuid[])`,
            [experience_id, accessibleOrgIds]
          )).rows[0];
          if (!experience) return null;
          const components = (await client.query(
            `SELECT ec.component_type, ec.state_id::text AS observation_id, ec.action_id::text AS action_id,
                    s.captured_at, LEFT(s.state_text, 1000) AS text, sc.claim AS observation_claim,
                    EXISTS(SELECT 1 FROM state_photos ph WHERE ph.state_id = s.id) AS has_photos,
                    a.title, a.status, a.completed_at, a.scoring_data->>'action_type' AS action_type, ac.claim AS action_claim
             FROM experience_components ec
             LEFT JOIN states s ON s.id = ec.state_id
             LEFT JOIN actions a ON a.id = ec.action_id
             LEFT JOIN LATERAL (
               SELECT cp.content->>'content' AS claim FROM state_perspectives cp
               WHERE cp.state_id = s.id AND cp.perspective_type = 'CLAIM' AND cp.status = 'SUCCESS' LIMIT 1
             ) sc ON true
             LEFT JOIN LATERAL (
               SELECT cp.content->>'content' AS claim FROM state_perspectives cp
               WHERE cp.action_id = a.id AND cp.perspective_type = 'CLAIM' LIMIT 1
             ) ac ON true
             WHERE ec.experience_id::text = $1
             ORDER BY ${LEG_ORDER}, COALESCE(s.captured_at, a.completed_at, ec.created_at)`,
            [experience_id]
          )).rows;
          // Each action's photos: those on observations linked to it. Which
          // belong in this write-up is picked per experience (default none).
          const actionIds = components.map((c) => c.action_id).filter(Boolean);
          const actionPhotos = actionIds.length === 0 ? [] : (await client.query(
            `SELECT sl.entity_id::text AS action_id, sp.state_id::text AS observation_id, sp.photo_url, sp.photo_description,
                    pm.taken_at, pm.gps_latitude, pm.gps_longitude
             FROM state_links sl
             JOIN states s ON s.id = sl.state_id
             JOIN state_photos sp ON sp.state_id = s.id
             ${PHOTO_METADATA('sp.photo_url')}
             WHERE sl.entity_type = 'action' AND sl.entity_id::text = ANY($1::text[])
             ORDER BY s.captured_at, sp.photo_order`,
            [actionIds]
          )).rows;
          // Each action's existing state(s).
          const existingStates = actionIds.length === 0 ? [] : (await client.query(
            `SELECT es.entity_id::text AS action_id, es.state_id::text AS observation_id
             FROM state_links es
             WHERE es.entity_type = 'existing_state' AND es.entity_id::text = ANY($1::text[])`,
            [actionIds]
          )).rows;
          const stateIds = components.map((c) => c.observation_id).filter(Boolean);
          const readings = stateIds.length === 0 ? [] : (await client.query(
            `SELECT ms.state_id::text AS observation_id, m.name, ms.value, m.unit
             FROM metric_snapshots ms JOIN metrics m ON m.metric_id = ms.metric_id
             WHERE ms.state_id::text = ANY($1::text[])`,
            [stateIds]
          )).rows;
          // Assets linked directly: each action's asset and required tools, and
          // the tools and parts the experience's observations are linked to.
          const linkedAssets = (await client.query(
            `SELECT la.how, la.type, la.id, COALESCE(lt.name, lp.name) AS name FROM (
               SELECT 'action asset' AS how, 'tool' AS type, ac.asset_id::text AS id
                 FROM actions ac WHERE ac.id::text = ANY($1::text[]) AND ac.asset_id IS NOT NULL
               UNION
               SELECT 'tool used by an action', 'tool', rt.tool_id
                 FROM actions ac, unnest(ac.required_tools) AS rt(tool_id) WHERE ac.id::text = ANY($1::text[])
               UNION
               SELECT 'observation', ol.entity_type, ol.entity_id::text
                 FROM state_links ol WHERE ol.state_id::text = ANY($2::text[]) AND ol.entity_type IN ('tool', 'part')
             ) la
             LEFT JOIN tools lt ON la.type = 'tool' AND lt.id::text = la.id
             LEFT JOIN parts lp ON la.type = 'part' AND lp.id::text = la.id
             WHERE lt.id IS NOT NULL OR lp.id IS NOT NULL`,
            [actionIds, stateIds]
          )).rows;
          return { experience, components, readings, actionPhotos, existingStates, linkedAssets };
        });
        if (!found) return NOT_AN_EXPERIENCE(experience_id);
        const { experience: e, components, readings, actionPhotos, existingStates, linkedAssets } = found;
        // Every asset linked directly, once, with how it is linked (its own asset first).
        const linked = new Map();
        const addLinked = (id, type, name, how) => {
          if (!linked.has(id)) linked.set(id, { asset_id: id, type, name, linked_as: [] });
          if (!linked.get(id).linked_as.includes(how)) linked.get(id).linked_as.push(how);
        };
        if (e.asset_id) addLinked(e.asset_id, e.type, e.asset, 'experience asset');
        for (const a of linkedAssets) addLinked(a.id, a.type, a.name, a.how);
        // The time it covers: from its first observation or completed action to
        // its last, or to today while a person has not closed it.
        const times = components.map((c) => c.captured_at || c.completed_at).filter(Boolean).map((t) => new Date(t));
        const isOpen = !e.closed_at;
        const span = times.length === 0 ? null : {
          from: manilaDateString(new Date(Math.min(...times))),
          to: isOpen ? manilaDateString(new Date()) : manilaDateString(new Date(Math.max(...times))),
          ...(isOpen && { open: true }),
        };
        const edits = e.metadata?.action_claim_edits || {};
        const included = e.metadata?.action_photo_inclusions || {};
        const describe = (c) => c.action_id
          ? {
            action_id: c.action_id, title: c.title, ...(c.action_type && { type: c.action_type }), status: c.status,
            ...(c.completed_at && { completed_at_manila: formatManilaTime(c.completed_at) }),
            ...(c.action_claim && { claim: c.action_claim }),
            ...(edits[c.action_id] && { claim_as_rewritten_here: edits[c.action_id] }),
            existing_state_ids: existingStates.filter((o) => o.action_id === c.action_id).map((o) => o.observation_id),
            ...(actionPhotos.some((ph) => ph.action_id === c.action_id) && {
              photos: actionPhotos.filter((ph) => ph.action_id === c.action_id).map(({ action_id, photo_description, taken_at, gps_latitude, gps_longitude, ...ph }) => ({
                ...ph,
                ...(photo_description && { description: photo_description }),
                ...photoTakenWhere({ taken_at, gps_latitude, gps_longitude }),
                included: (included[c.action_id] || []).includes(ph.photo_url),
              })),
            }),
          }
          : {
            observation_id: c.observation_id,
            captured_at_manila: formatManilaTime(c.captured_at),
            ...(c.text && { text: c.text }),
            ...(c.observation_claim && { claim: c.observation_claim }),
            ...(readings.some((r) => r.observation_id === c.observation_id) && {
              readings: readings.filter((r) => r.observation_id === c.observation_id).map(({ observation_id, ...r }) => r),
            }),
            has_photos: c.has_photos,
          };
        console.log(`get_experience: ${e.id}, ${components.length} components`);
        return { content: [{ type: 'text', text: JSON.stringify({
          experience_id: e.id,
          asset: e.asset_id ? { asset_id: e.asset_id, type: e.type, name: e.asset } : null,
          written_by: e.written_by,
          written_at_manila: formatManilaTime(e.created_at),
          link: `https://stargazer-farm.com/experiences/${e.id}`,
          ...(span && { span }),
          linked_assets: [...linked.values()],
          ...Object.fromEntries(Object.entries(LEGS).map(([type, leg]) => [leg, components.filter((c) => c.component_type === type).map(describe)])),
        }, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: `Error getting the experience: ${err.message}` }], isError: true };
      }
    }
  );

  const LEG_INPUTS = {
    initial_state_ids: z.array(z.string()).max(25).optional().describe('Observations of how things were before'),
    action_ids: z.array(z.string()).max(25).optional().describe('Actions: what was done'),
    final_state_ids: z.array(z.string()).max(25).optional().describe('Observations of how things turned out; none yet is fine for something still under way'),
    action_photos: z.record(z.string(), z.array(z.string()).max(50)).optional().describe(
      'action_id → the photo_urls, from photos on that action\'s observations, that belong in this write-up (get_observation_photos ' +
      'shows each photo with its photo_url). Replaces that action\'s pick; an empty list includes none.'),
  };

  // Photo picks must be photos on the action's own observations.
  async function photosNotOnActions(client, actionPhotos) {
    const picks = Object.entries(actionPhotos || {}).flatMap(([actionId, urls]) => urls.map((url) => [actionId, url]));
    if (picks.length === 0) return [];
    const on = (await client.query(
      `SELECT sl.entity_id::text AS action_id, sp.photo_url
       FROM state_links sl JOIN state_photos sp ON sp.state_id = sl.state_id
       WHERE sl.entity_type = 'action' AND sl.entity_id::text = ANY($1::text[])`,
      [Object.keys(actionPhotos)]
    )).rows;
    return picks.filter(([actionId, url]) => !on.some((r) => r.action_id === actionId && r.photo_url === url)).map(([, url]) => url);
  }

  server.registerTool(
    'create_experience',
    {
      title: 'Write up an experience',
      description:
        'Write up an experience: the initial states (how things were), the actions (what was done) and the ' +
        'final states (how it turned out), as existing observations and actions. Find them with search_claims ' +
        'and search_actions, and look at their photos with get_observation_photos to pick the ones that show ' +
        'the change; an observation that doesn\'t exist yet can be recorded first with add_observation. It can be ' +
        'on a tool or part, or on nothing in particular (e.g. a spot marked by a stake that isn\'t an asset). ' +
        'Any leg may be empty. For a purchase, the expense\'s action (get_transaction_action) is the action, and ' +
        'the observations of what arrived are final states.\n\n' +
        'From an action with an existing state, give from_action_id. From an asset\'s observations, when the work ' +
        'was only recorded in observations (e.g. maintenance, payments): find the observations with search_claims ' +
        '(asset_id), pick the one that reports the work and create its action with create_action (title, asset_id, ' +
        'completed_at = the day it was done; no existing_state text), link that observation to the action and the ' +
        'observation of how things were before as its existing_state (update_observation_links), then give the ' +
        'action and the later observations as next states. Look at the observations of the assets linked directly ' +
        'over the same days, as get_experience\'s linked_assets and span do, for any that belong in it.\n\n' +
        'Read the write-up back to the person (each leg, and the photos picked) and only call this once they say yes.',
      inputSchema: {
        asset_id: z.string().optional().describe('The tool or part it is about (search_assets), if any'),
        from_action_id: z.string().optional().describe(
          'An action with an existing state, open or closed: builds the experience from it (its existing ' +
          'state → initial, the action, its later observations → next states, in time order). ' +
          'Other legs given are added.'),
        ...LEG_INPUTS,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ asset_id, from_action_id, initial_state_ids = [], action_ids = [], final_state_ids = [], action_photos }) => {
      console.log('create_experience called with:', JSON.stringify({ asset_id, from_action_id, initial_state_ids, action_ids, final_state_ids, action_photos }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow writing up experiences.' }],
          isError: true,
        };
      }
      try {
        if (from_action_id) {
          const from = await withDbClient(async (client) => {
            const action = (await client.query(
              `SELECT a.id::text AS id, a.status::text AS status, a.asset_id::text AS asset_id FROM actions a
               WHERE a.id::text = $1 AND ${VISIBLE_ACTION('$2')}`,
              [from_action_id, accessibleOrgIds]
            )).rows[0];
            if (!action) return { action };
            // The action's observations, each marked when it is the existing state.
            const observations = (await client.query(
              `SELECT s.id::text AS id, s.captured_at,
                      EXISTS (SELECT 1 FROM state_links es WHERE es.state_id = s.id
                              AND es.entity_type = 'existing_state' AND es.entity_id::text = $1) AS is_existing_state
               FROM state_links sl JOIN states s ON s.id = sl.state_id
               WHERE sl.entity_type = 'action' AND sl.entity_id::text = $1
               ORDER BY s.captured_at`,
              [from_action_id]
            )).rows;
            return { action, observations };
          });
          if (!from.action) return { content: [{ type: 'text', text: `Action ${from_action_id} not found in your organizations. Nothing was written up.` }], isError: true };
          const existing = from.observations.filter((o) => o.is_existing_state);
          if (existing.length === 0) return { content: [{ type: 'text', text: 'The action has no existing state. Link the observation of how things were to it as existing_state with update_observation_links, or list the legs yourself. Nothing was written up.' }], isError: true };
          const since = Math.min(...existing.map((o) => new Date(o.captured_at).getTime()));
          const later = from.observations.filter((o) => !o.is_existing_state && new Date(o.captured_at).getTime() >= since);
          const union = (a, b) => [...a, ...b.filter((x) => !a.includes(x))];
          initial_state_ids = union(existing.map((o) => o.id), initial_state_ids);
          action_ids = union([from_action_id], action_ids);
          final_state_ids = union(later.map((o) => o.id), final_state_ids);
          // Tool assumed when the action has an asset, as in the app.
          asset_id = asset_id ?? from.action.asset_id ?? undefined;
        }
        const { asset, missing, strayPhotos } = await withDbClient(async (client) => ({
          asset: asset_id && (await client.query(
            `SELECT 'tool' AS type, id::text AS id, name FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])
             UNION ALL
             SELECT 'part', id::text, name FROM parts WHERE removed_at IS NULL AND id::text = $1 AND organization_id = ANY($2::uuid[])`,
            [asset_id, accessibleOrgIds]
          )).rows[0],
          missing: await missingComponents(client, { observationIds: [...initial_state_ids, ...final_state_ids], actionIds: action_ids }, accessibleOrgIds),
          strayPhotos: await photosNotOnActions(client, action_photos),
        }));
        if (asset_id && !asset) return NOT_AN_ASSET(asset_id);
        if (missing.length > 0) {
          return { content: [{ type: 'text', text: `Not found in your organizations: ${missing.join(', ')}. Nothing was written up.` }], isError: true };
        }
        const notInIt = Object.keys(action_photos || {}).filter((id) => !action_ids.includes(id));
        if (notInIt.length > 0 || strayPhotos.length > 0) {
          return { content: [{ type: 'text', text: `Photos can only be picked from the photos on an action in it${notInIt.length ? ` (not in it: ${notInIt.join(', ')})` : ''}${strayPhotos.length ? ` (not on that action: ${strayPhotos.join(', ')})` : ''}. Nothing was written up.` }], isError: true };
        }
        const created = await createExperience({
          cognitoUserId,
          experience: {
            ...(asset && { entity_type: asset.type, entity_id: asset.id }),
            initial_state_ids, action_ids, final_state_ids,
            ...(action_photos && { action_photo_inclusions: action_photos }),
          },
        });
        console.log('create_experience: created', created.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          experience_id: created.id, asset: asset?.name ?? null, link: `https://stargazer-farm.com/experiences/${created.id}`,
        }, null, 2) }] };
      } catch (err) {
        console.log('create_experience failed:', err.message);
        return { content: [{ type: 'text', text: `Could not write up the experience: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'update_experience',
    {
      title: 'Edit an experience',
      description:
        'Change an experience, as its page in the app does. Each leg given replaces that leg (an empty list ' +
        'clears it); legs left out stay as they are, so get_experience first and pass the full list you want. ' +
        'action_claim_rewrites rewrites the account of what an action did for this experience only; the ' +
        'action\'s own claim is kept. action_photos picks which of an action\'s photos belong in it. To change ' +
        'an observation\'s note, use update_observation. Only whoever ' +
        'wrote it up, or an admin, can edit it. Confirm the change with the person first.',
      inputSchema: {
        experience_id: z.string(),
        ...LEG_INPUTS,
        action_claim_rewrites: z.record(z.string(), z.string().min(1)).optional().describe('action_id → the person\'s account of what that action did, for this experience'),
        closed: z.boolean().optional().describe('true closes the experience, false reopens it. An experience stays open until a person decides it is done, however many outcomes it has had'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ experience_id, initial_state_ids, action_ids, final_state_ids, action_claim_rewrites, action_photos, closed }) => {
      console.log('update_experience called with:', JSON.stringify({ experience_id, initial_state_ids, action_ids, final_state_ids, rewrites: Object.keys(action_claim_rewrites || {}) }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing experiences.' }],
          isError: true,
        };
      }
      if ([initial_state_ids, action_ids, final_state_ids, action_claim_rewrites, action_photos, closed].every((v) => v === undefined)) {
        return { content: [{ type: 'text', text: 'Give a leg, a claim rewrite, photos or closed to change.' }], isError: true };
      }
      try {
        const { experience, missing, notAttached, strayPhotos } = await withDbClient(async (client) => {
          const experience = (await client.query(
            `SELECT e.id::text AS id, e.organization_id,
                    ARRAY(SELECT ec.action_id::text FROM experience_components ec WHERE ec.experience_id = e.id AND ec.action_id IS NOT NULL) AS action_ids
             FROM experiences e WHERE e.id::text = $1 AND e.organization_id = ANY($2::uuid[])`,
            [experience_id, accessibleOrgIds]
          )).rows[0];
          if (!experience) return {};
          const missing = await missingComponents(client, {
            observationIds: [...(initial_state_ids || []), ...(final_state_ids || [])], actionIds: action_ids || [],
          }, accessibleOrgIds);
          // A rewrite is of an action in this experience, as it will be after this change.
          const actionsAfter = action_ids || experience.action_ids;
          const notAttached = [...Object.keys(action_claim_rewrites || {}), ...Object.keys(action_photos || {})]
            .filter((id) => !actionsAfter.includes(id));
          return { experience, missing, notAttached, strayPhotos: await photosNotOnActions(client, action_photos) };
        });
        if (!experience) return NOT_AN_EXPERIENCE(experience_id);
        if (missing.length > 0) {
          return { content: [{ type: 'text', text: `Not found in your organizations: ${missing.join(', ')}. Nothing was changed.` }], isError: true };
        }
        if (notAttached.length > 0) {
          return { content: [{ type: 'text', text: `Not an action in this experience: ${[...new Set(notAttached)].join(', ')}. Nothing was changed.` }], isError: true };
        }
        if (strayPhotos.length > 0) {
          return { content: [{ type: 'text', text: `Not a photo on that action's observations: ${strayPhotos.join(', ')}. Nothing was changed.` }], isError: true };
        }
        await updateExperience({
          cognitoUserId,
          orgId: experience.organization_id,
          experienceId: experience.id,
          changes: {
            ...(initial_state_ids && { initial_state_ids }),
            ...(action_ids && { action_ids }),
            ...(final_state_ids && { final_state_ids }),
            ...(action_claim_rewrites && { action_claim_edits: action_claim_rewrites }),
            ...(action_photos && { action_photo_inclusions: action_photos }),
            ...(closed !== undefined && { closed }),
          },
        });
        console.log('update_experience: updated', experience.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          experience_id: experience.id,
          changed: [
            ...['initial_state_ids', 'action_ids', 'final_state_ids'].filter((k) => ({ initial_state_ids, action_ids, final_state_ids })[k]),
            ...(action_claim_rewrites ? ['action_claim_rewrites'] : []),
            ...(action_photos ? ['action_photos'] : []),
            ...(closed !== undefined ? ['closed'] : []),
          ],
          link: `https://stargazer-farm.com/experiences/${experience.id}`,
        }, null, 2) }] };
      } catch (err) {
        console.log('update_experience failed:', err.message);
        return { content: [{ type: 'text', text: `Could not edit the experience: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'delete_experience',
    {
      title: 'Delete an experience',
      description:
        'Delete an experience write-up, as the app\'s delete does. Only the write-up goes: its observations ' +
        'and actions stay. Only whoever wrote it up, or an admin, can delete it. This cannot be undone, so ' +
        'tell the person which experience it is (asset, date, what it covers) and only call this once they say yes.',
      inputSchema: {
        experience_id: z.string(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ experience_id }) => {
      console.log('delete_experience called with:', JSON.stringify({ experience_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow deleting experiences.' }],
          isError: true,
        };
      }
      try {
        const experience = await withDbClient(async (client) => (await client.query(
          `SELECT id::text AS id, organization_id FROM experiences WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
          [experience_id, accessibleOrgIds]
        )).rows[0]);
        if (!experience) return NOT_AN_EXPERIENCE(experience_id);
        await deleteExperience({ cognitoUserId, orgId: experience.organization_id, experienceId: experience.id });
        console.log('delete_experience: deleted', experience.id);
        return { content: [{ type: 'text', text: JSON.stringify({ experience_id: experience.id, deleted: true }, null, 2) }] };
      } catch (err) {
        console.log('delete_experience failed:', err.message);
        return { content: [{ type: 'text', text: `Could not delete the experience: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'update_observation_links',
    {
      title: 'Link or unlink observations',
      description:
        'Add or remove what observations are linked to — actions and assets (tools and parts), the ' +
        'same links the observation screen allows. Other links are kept. Works on several ' +
        'observations at once. Find observation_ids with search_claims, actions with search_actions ' +
        'and assets with search_assets; confirm the change with the person first. The same people ' +
        'can change an observation as in the app (whoever recorded it, or an admin).',
      inputSchema: {
        observation_ids: z.array(z.string()).min(1).max(25).describe('Observations to change'),
        add: z.array(LINK).optional().describe('Links to add'),
        remove: z.array(LINK).optional().describe('Links to remove'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ observation_ids, add = [], remove = [] }) => {
      console.log('update_observation_links called with:', JSON.stringify({ observation_ids, add, remove }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow editing observations.' }],
          isError: true,
        };
      }
      if (add.length === 0 && remove.length === 0) {
        return { content: [{ type: 'text', text: 'Give links to add or remove.' }], isError: true };
      }
      const { lookup, existing } = withExistingStates(add);
      const toAdd = [...lookup, ...existing];

      const same = sameLink;
      try {
        const { targets, observations } = await withDbClient(async (client) => ({
          // What can be added must exist in the caller's orgs; names are for the reply.
          targets: await findLinkTargets(client, lookup, accessibleOrgIds),
          observations: (await client.query(
            `SELECT s.id::text AS id, s.organization_id,
                    COALESCE(json_agg(json_build_object('entity_type', sl.entity_type, 'entity_id', sl.entity_id))
                      FILTER (WHERE sl.state_id IS NOT NULL), '[]') AS links
             FROM states s LEFT JOIN state_links sl ON sl.state_id = s.id
             WHERE s.id::text = ANY($1::text[]) AND s.organization_id = ANY($2::uuid[])
             GROUP BY s.id`,
            [observation_ids, accessibleOrgIds]
          )).rows,
        }));
        const missing = lookup.filter((l) => !targets.some((t) => same(t, l)));
        if (missing.length > 0) return notFound(missing);

        const results = [];
        for (const id of observation_ids) {
          const observation = observations.find((o) => o.id === id);
          if (!observation) { results.push({ observation_id: id, result: 'not found in your organizations' }); continue; }
          const kept = observation.links.filter((l) => !remove.some((r) => same(r, l)));
          const links = [...kept, ...toAdd.filter((l) => !kept.some((k) => same(k, l)))];
          if (links.length === observation.links.length && links.every((l) => observation.links.some((o) => same(o, l)))) {
            results.push({ observation_id: id, result: 'no change' });
            continue;
          }
          try {
            await updateObservation({
              cognitoUserId,
              // The states service checks the observation is in this org.
              orgId: observation.organization_id,
              observationId: id,
              changes: { links },
            });
            results.push({ observation_id: id, result: 'updated' });
          } catch (err) {
            results.push({ observation_id: id, result: `not changed: ${err.message}` });
          }
        }
        console.log('update_observation_links:', JSON.stringify(results));
        return { content: [{ type: 'text', text: JSON.stringify({
          added: targets.map((t) => `${t.entity_type}: ${t.name}`),
          removed: remove.map((l) => `${l.entity_type} ${l.entity_id}`),
          results,
        }, null, 2) }] };
      } catch (err) {
        console.log('update_observation_links failed:', err.message);
        return { content: [{ type: 'text', text: `Could not update the observations: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'create_metric',
    {
      title: 'Add a metric',
      description:
        'Add something to measure, e.g. "Root length" in cm on an azolla container, "Fill" in % on a vendor\'s ' +
        'sand, or "Wait at checkout" in hours on a store. A metric belongs to a tool (asset_id, as the tool\'s ' +
        'page in the app does) or to an organization, action, part or state (entity_type and entity_id). Its ' +
        'readings are then recorded with observations linked to it (add_observation metrics) and can be ' +
        'compared with an expectation (set_model). Check get_asset for a tool\'s metrics. How long an ' +
        'operation takes belongs to the organization, never to a person. Read the metric back to the person ' +
        '(name, unit, number or text, range, how to measure it) and only call this once they say yes.',
      inputSchema: {
        asset_id: z.string().optional().describe('The tool, from search_assets; or give entity_type and entity_id instead'),
        entity_type: z.enum(['organization', 'action', 'part', 'state']).optional().describe('What the metric is about, when it is not a tool'),
        entity_id: z.string().optional().describe('Its id: an organization from create_organization, an action from search_actions, a part from search_assets or search_vendor_parts, a state (observation) id'),
        name: z.string().min(1).describe('e.g. "Root length"'),
        unit: z.string().optional().describe('e.g. "cm", "%", "count"'),
        value_type: z.enum(['number', 'text']).optional().describe('number (the default) or text, e.g. low/medium/high'),
        min_value: z.number().optional().describe('Numbers only: the lowest possible reading'),
        max_value: z.number().optional().describe('Numbers only: the highest possible reading'),
        details: z.string().optional().describe(METRIC_DETAILS),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ asset_id, entity_type, entity_id, name, unit, value_type = 'number', min_value, max_value, details }) => {
      console.log('create_metric called with:', JSON.stringify({ asset_id, entity_type, entity_id, name, unit, value_type }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow adding metrics.' }],
          isError: true,
        };
      }
      if (!asset_id === !(entity_type && entity_id) || (entity_type && !entity_id) || (!entity_type && entity_id)) {
        return refuse('Give either asset_id (a tool) or both entity_type and entity_id.');
      }
      try {
        if (!asset_id) {
          const role = await memberRole(cognitoUserId, accessibleOrgIds[0]);
          if (!['contributor', 'leadership', 'admin'].includes(role)) return refuse('Only contributors, leadership and admins can add metrics.');
          const found = await withDbClient(async (client) => {
            const entity = await findEntity(client, entity_type, entity_id, accessibleOrgIds);
            return entity && { entity, existing: await findEntityMetrics(client, [{ entity_type, entity_id: entity.id }], [accessibleOrgIds[0]]) };
          });
          if (!found) return refuse(`No ${entity_type} ${entity_id} your organizations can use.`);
          const same = found.existing.find((m) => m.name.trim().toLowerCase() === name.trim().toLowerCase());
          if (same) return refuse(`${found.entity.name} already has a metric "${same.name}" (metric_id ${same.metric_id}).`);
          const metric = await createEntityMetric({
            cognitoUserId, entityType: entity_type, entityId: entity_id,
            metric: { name: name.trim(), unit, value_type, min_value, max_value, details },
          });
          console.log('create_metric: created', metric.metric_id, 'on', entity_type, entity_id);
          return { content: [{ type: 'text', text: JSON.stringify({
            metric_id: metric.metric_id, entity: { type: entity_type, id: entity_id, name: found.entity.name },
            name: metric.name, unit: metric.unit, value_type: metric.value_type,
            ...(metric.min_value !== null && { min_value: metric.min_value }),
            ...(metric.max_value !== null && { max_value: metric.max_value }),
          }, null, 2) }] };
        }
        const tool = await withDbClient(async (client) => (await client.query(
          `SELECT t.id::text AS id, t.name, t.organization_id FROM tools t WHERE t.id::text = $1 AND t.organization_id = ANY($2::uuid[])`,
          [asset_id, accessibleOrgIds]
        )).rows[0]);
        if (!tool) return NOT_AN_ASSET(asset_id);
        if (tool.organization_id !== accessibleOrgIds[0]) {
          return refuse(`${tool.name} is in another of your organizations; for now metrics can only be added here to tools in your first one. Add it on the tool's page in the app instead: ${ASSET_LINK(tool.id)}`);
        }
        const role = await memberRole(cognitoUserId, tool.organization_id);
        if (!['contributor', 'leadership', 'admin'].includes(role)) return refuse('Only contributors, leadership and admins can add metrics.');
        const existing = await withDbClient(async (client) => findToolMetrics(client, [tool.id], [tool.organization_id]));
        const same = existing.find((m) => m.name.trim().toLowerCase() === name.trim().toLowerCase());
        if (same) return refuse(`${tool.name} already has a metric "${same.name}" (metric_id ${same.metric_id}).`);
        const metric = await createMetric({
          cognitoUserId, toolId: tool.id,
          metric: { name: name.trim(), unit, value_type, min_value, max_value, details },
        });
        console.log('create_metric: created', metric.metric_id, 'on tool', tool.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          metric_id: metric.metric_id, tool: tool.name, name: metric.name, unit: metric.unit, value_type: metric.value_type,
          ...(metric.min_value !== null && { min_value: metric.min_value }),
          ...(metric.max_value !== null && { max_value: metric.max_value }),
          link: ASSET_LINK(tool.id),
        }, null, 2) }] };
      } catch (err) {
        console.log('create_metric failed:', err.message);
        return { content: [{ type: 'text', text: `Could not add the metric: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'get_metric_history',
    {
      title: 'Get a metric\'s history',
      description:
        'Every reading of one metric over time, oldest first, with who took it and the observation\'s claim, ' +
        'plus the actions on its tool with their dates (candidates for when an expectation starts). This is ' +
        'the farm evidence for an expectation (set_model). Readings record deviations: people note what ' +
        'differs from what was expected, so a gap between readings is not a missing value. When charting or ' +
        'summarising them, follow the metric\'s details, which say how its readings are meant to be read.',
      inputSchema: {
        metric_id: z.string().describe('From search_assets or get_asset'),
      },
    },
    async ({ metric_id }) => {
      console.log('get_metric_history called with:', JSON.stringify({ metric_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      try {
        const found = await withDbClient(async (client) => {
          const metric = await findMetric(client, metric_id, accessibleOrgIds);
          if (!metric) return null;
          const readings = await findReadings(client, metric_id, accessibleOrgIds);
          const actions = metric.entity_type !== 'tool' ? [] : (await client.query(
            `SELECT a.id::text AS action_id, a.title, a.status, a.created_at, a.completed_at
             FROM actions a
             WHERE a.organization_id = ANY($2::uuid[]) AND (a.asset_id::text = $1 OR $1 = ANY(a.required_tools::text[]))
             ORDER BY a.created_at
             LIMIT 50`,
            [metric.tool_id, accessibleOrgIds]
          )).rows;
          return { metric, readings, actions };
        });
        if (!found) return NOT_A_METRIC(metric_id);
        const { metric, readings, actions } = found;
        console.log(`get_metric_history: ${readings.length} readings, ${actions.length} actions`);
        return { content: [{ type: 'text', text: JSON.stringify({
          metric: describeMetric(metric),
          readings: readings.map((r) => ({
            observation_id: r.observation_id, captured_at_manila: formatManilaTime(r.captured_at), value: r.value,
            captured_by: r.captured_by, ...(r.claim && { claim: r.claim }),
          })),
          actions: actions.map((a) => ({
            action_id: a.action_id, title: a.title, status: a.status, created_at_manila: formatManilaTime(a.created_at),
            ...(a.completed_at && { completed_at_manila: formatManilaTime(a.completed_at) }),
          })),
        }, null, 2) }] };
      } catch (err) {
        console.log('get_metric_history failed:', err.message);
        return { content: [{ type: 'text', text: `Could not get the metric's history: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'set_model',
    {
      title: 'Set what a tool\'s metrics are expected to do',
      description:
        'Saves an expectation model for a tool, or for an organization, action, part, state or experience ' +
        '(entity_type and entity_id): e.g. what a vendor\'s sand is expected to deliver, or the wait at a store. ' +
        'Data goes into a model at the experience level. Random variables over time, usually tied to metrics, ' +
        'that readings are then compared against (get_model). Each save is a new version; earlier versions ' +
        'stay, and each reading is judged against the version in force when it was taken.\n\n' +
        'The model is human-directed. Start from what the person expects in their own words ("about 6 months ' +
        'until they lay"), the farm\'s readings (get_metric_history), its experiences and any outside sources. ' +
        'Before calling, describe the expectation to them in plain words: what is expected by when, how sure, ' +
        'and what it rests on (borrowed from outside sources, or the farm\'s own readings). Only call once they ' +
        'say yes. Only the person accountable for a tool, leadership or admins can save its model; for the other ' +
        'entities, contributors, leadership and admins can.\n\n' +
        'Each variable has a distribution and its parameters: numbers, or formulas (mathjs) of t (days since ' +
        'the anchor), other variables in the same step, and <name>_prev (the variable\'s previous value, from ' +
        'its initial value at t = 0). Distributions: fixed(value), normal(mean, sd), lognormal(mu, sigma), ' +
        'poisson(lambda), binomial(n, p), bernoulli(p). min/max clamp the draws (e.g. 0–100 for a percentage). ' +
        'Example: coverage ~ normal(mean: "100 / (1 + exp(-(t - 20) / 5))", sd: 8), min 0, max 100.\n\n' +
        'Inputs are numbers the formulas use by name (e.g. area, price) that people can try other values of in ' +
        'the app\'s sliders, to see what could be; those what-ifs are never saved. Each has a label, unit, the ' +
        'agreed value (readings are judged by it) and a min–max range for the slider. Agree the values and ' +
        'ranges with the person like the rest of the model.',
      inputSchema: {
        asset_id: z.string().optional().describe('The tool, from search_assets; or give entity_type and entity_id instead'),
        entity_type: z.enum(['organization', 'action', 'part', 'state', 'experience']).optional().describe('What the model is about, when it is not a tool'),
        entity_id: z.string().optional().describe('Its id'),
        name: z.string().min(1).describe('What the model is of, e.g. "Azolla coverage". Saving the same name again is a new version of it'),
        description: z.string().min(1).describe('The expectation in plain words, as agreed with the person'),
        anchor: MEMBERSHIP_DAY.describe('The day t = 0, YYYY-MM-DD: e.g. when it was planted, acquired or last reset'),
        time_step_days: z.number().positive().describe('Days per step, e.g. 1 (daily) or 30 (monthly)'),
        horizon_days: z.number().positive().describe('How many days ahead from the anchor the model covers'),
        variables: z.record(z.string(), z.object({
          name: z.string().min(1),
          unit: z.string().optional(),
          distribution: z.enum(['fixed', 'normal', 'lognormal', 'poisson', 'binomial', 'bernoulli']),
          params: z.record(z.string(), z.union([z.number(), z.string()])),
          initial: z.number().optional().describe('Its value at t = 0, for <name>_prev'),
          min: z.number().optional(),
          max: z.number().optional(),
          metric_id: z.string().optional().describe('The tool\'s metric this variable is compared with'),
        })).describe('Keyed by a short lowercase name, e.g. coverage'),
        inputs: z.record(z.string(), z.object({
          label: z.string().min(1),
          unit: z.string().optional(),
          value: z.number().describe('The agreed value'),
          min: z.number(),
          max: z.number(),
          step: z.number().positive().optional().describe('Slider step'),
        })).optional().describe('Keyed by the short lowercase name the formulas use, e.g. area_m2'),
        rationale: z.string().min(1).describe('Why this distribution and these numbers, and how people\'s notes were handled'),
        evidence: z.object({
          summary: z.string().min(1).describe('What it rests on: which readings, how many, over what dates; outside sources named'),
          observation_ids: z.array(z.string()).optional().describe('Observations of this tool used'),
          experience_ids: z.array(z.string()).optional().describe('Experiences used'),
        }),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ asset_id, entity_type, entity_id, name, description, anchor, time_step_days, horizon_days, variables, inputs, rationale, evidence }) => {
      console.log('set_model called with:', JSON.stringify({ asset_id, entity_type, entity_id, name, variables: Object.keys(variables) }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (!canWrite) {
        return {
          content: [{ type: 'text', text: 'This connection can only read. Disconnect and reconnect the CWF connector in Claude to allow saving models.' }],
          isError: true,
        };
      }
      const observationIds = evidence.observation_ids ?? [];
      const experienceIds = evidence.experience_ids ?? [];
      if (!asset_id === !(entity_type && entity_id) || (entity_type && !entity_id) || (!entity_type && entity_id)) {
        return refuse('Give either asset_id (a tool) or both entity_type and entity_id.');
      }
      try {
        const checked = await withDbClient(async (client) => {
          if (!asset_id) {
            // Not a tool: the model is the caller's org's, about something its orgs can use.
            const role = await memberRole(cognitoUserId, accessibleOrgIds[0]);
            if (!['contributor', 'leadership', 'admin'].includes(role)) return { error: refuse('Only contributors, leadership and admins can set a model.') };
            const entity = await findEntity(client, entity_type, entity_id, accessibleOrgIds);
            if (!entity) return { error: refuse(`No ${entity_type} ${entity_id} your organizations can use.`) };
            const metricIds = Object.values(variables).map((v) => v.metric_id).filter(Boolean);
            const known = metricIds.length === 0 ? [] : (await client.query(
              `SELECT metric_id::text AS id FROM metrics WHERE metric_id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])`,
              [metricIds, accessibleOrgIds]
            )).rows.map((r) => r.id);
            const unknownMetrics = metricIds.filter((id) => !known.includes(id));
            if (unknownMetrics.length > 0) return { error: refuse(`Not metrics in your organizations: ${unknownMetrics.join(', ')}.`) };
            const observed = observationIds.length === 0 ? [] : (await client.query(
              `SELECT id::text AS id FROM states WHERE id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])`,
              [observationIds, accessibleOrgIds]
            )).rows.map((r) => r.id);
            const experienced = experienceIds.length === 0 ? [] : (await client.query(
              `SELECT id::text AS id FROM experiences WHERE id::text = ANY($1::text[]) AND organization_id = ANY($2::uuid[])`,
              [experienceIds, accessibleOrgIds]
            )).rows.map((r) => r.id);
            const notEvidence = [
              ...observationIds.filter((id) => !observed.includes(id)).map((id) => `observation ${id} (not in your organizations)`),
              ...experienceIds.filter((id) => !experienced.includes(id)).map((id) => `experience ${id} (not in your organizations)`),
            ];
            if (notEvidence.length > 0) return { error: refuse(`Not evidence for this model: ${notEvidence.join(', ')}.`) };
            const versions = (await client.query(
              `SELECT m.version FROM state_space_models m
               JOIN state_space_model_associations a ON a.model_id = m.id AND a.entity_type = $3 AND a.entity_id::text = $1
               WHERE m.name = $2 AND m.model_definition->>'kind' = 'expectation' AND m.organization_id = $4`,
              [entity.id, name, entity_type, accessibleOrgIds[0]]
            )).rows.map((r) => Number(r.version) || 0);
            return { tool: { id: entity.id, name: entity.name, organization_id: accessibleOrgIds[0] }, entityType: entity_type, version: String(Math.max(0, ...versions) + 1) };
          }
          const tool = (await client.query(
            `SELECT t.id::text AS id, t.name, t.organization_id, t.accountable_person_id::text AS accountable_person_id,
                    om.role, om.user_id::text AS user_id
             FROM tools t
             LEFT JOIN organization_members om
               ON om.organization_id = t.organization_id AND om.cognito_user_id::text = $3 AND om.is_active = true
             WHERE t.id::text = $1 AND t.organization_id = ANY($2::uuid[])`,
            [asset_id, accessibleOrgIds, cognitoUserId]
          )).rows[0];
          if (!tool) return { error: NOT_AN_ASSET(asset_id) };
          if (!tool.accountable_person_id) {
            return { error: refuse(`No one is accountable for ${tool.name} yet. Models start once someone is: leadership or an admin can choose who (update_asset).`) };
          }
          if (tool.user_id !== tool.accountable_person_id && !['leadership', 'admin'].includes(tool.role)) {
            return { error: refuse(`Only the person accountable for ${tool.name}, leadership or admins can set its model.`) };
          }
          const metrics = await findToolMetrics(client, [tool.id], [tool.organization_id]);
          const unknown = Object.values(variables).map((v) => v.metric_id).filter((id) => id && !metrics.some((m) => m.metric_id === id));
          if (unknown.length > 0) return { error: refuse(`Not metrics of ${tool.name}: ${unknown.join(', ')}. get_asset lists its metrics.`) };
          // Evidence must be real, in this org, and about this tool.
          const observed = observationIds.length === 0 ? [] : (await client.query(
            `SELECT DISTINCT s.id::text AS id FROM states s JOIN state_links sl ON sl.state_id = s.id
             WHERE s.id::text = ANY($1::text[]) AND s.organization_id = $2 AND sl.entity_type = 'tool' AND sl.entity_id::text = $3`,
            [observationIds, tool.organization_id, tool.id]
          )).rows.map((r) => r.id);
          const experienced = experienceIds.length === 0 ? [] : (await client.query(
            `SELECT e.id::text AS id FROM experiences e WHERE e.id::text = ANY($1::text[]) AND e.organization_id = ANY($2::uuid[])`,
            [experienceIds, accessibleOrgIds]
          )).rows.map((r) => r.id);
          const notEvidence = [
            ...observationIds.filter((id) => !observed.includes(id)).map((id) => `observation ${id} (not an observation of ${tool.name} in its organization)`),
            ...experienceIds.filter((id) => !experienced.includes(id)).map((id) => `experience ${id} (not in your organizations)`),
          ];
          if (notEvidence.length > 0) return { error: refuse(`Not evidence for this model: ${notEvidence.join(', ')}.`) };
          const versions = (await client.query(
            `SELECT m.version FROM state_space_models m
             JOIN state_space_model_associations a ON a.model_id = m.id AND a.entity_type = 'tool' AND a.entity_id::text = $1
             WHERE m.name = $2 AND m.model_definition->>'kind' = 'expectation'`,
            [tool.id, name]
          )).rows.map((r) => Number(r.version) || 0);
          return { tool, entityType: 'tool', version: String(Math.max(0, ...versions) + 1) };
        });
        if (checked.error) return checked.error;
        const { tool, version, entityType } = checked;
        const definition = {
          kind: 'expectation',
          model_metadata: { name, version, author: callerName || 'unknown', description },
          anchor, time_step_days, horizon_days, variables, ...(inputs && { inputs }), rationale,
          evidence: { summary: evidence.summary, observation_ids: observationIds, experience_ids: experienceIds },
        };
        // A trial run catches formulas that parse but can't be evaluated.
        let run;
        try {
          run = simulate(definition);
        } catch (err) {
          return refuse(`The model can't be simulated: ${err.message}. Check the variables' formulas and parameters.`);
        }
        const blank = Object.keys(variables).filter((k) => run.samples[k].some((step) => step.some(Number.isNaN)));
        if (blank.length > 0) return refuse(`These variables give no numbers at some steps: ${blank.join(', ')}. Check their formulas.`);

        const model = await createModel({ cognitoUserId, orgId: tool.organization_id, definition });
        await linkModel({ cognitoUserId, orgId: tool.organization_id, modelId: model.id, entityType, entityId: tool.id });
        console.log('set_model: saved', model.id, 'version', version, 'for', entityType, tool.id);
        return { content: [{ type: 'text', text: JSON.stringify({
          model_id: model.id, name, version, ...(entityType === 'tool' ? { tool: tool.name } : { entity: { type: entityType, id: tool.id, name: tool.name } }),
          basis: observationIds.length > 0 ? 'farm readings' : 'borrowed (no farm readings cited)',
          expected: Object.fromEntries(Object.keys(variables).map((k) => [k, expectedPath(definition, run, k)])),
          ...(entityType === 'tool' && { link: ASSET_LINK(tool.id) }),
        }, null, 2) }] };
      } catch (err) {
        console.log('set_model failed:', err.message);
        return { content: [{ type: 'text', text: `Could not save the model: ${err.message}` }], isError: true };
      }
    }
  );

  server.registerTool(
    'get_model',
    {
      title: 'Compare a tool\'s readings with what was expected',
      description:
        'A tool\'s expectation models (set_model): the latest version of each, what each variable is expected ' +
        'to do over time (mean and the middle 80%) and today, and every reading of a metric it is tied to, ' +
        'compared with the version in force when the reading was taken. tail_probability near 0 means a ' +
        'surprising reading; readings from before the first version are evidence, not tests. Interpret the ' +
        'gaps when asked; whether something is worth sharing as an experience is the person\'s call.\n\n' +
        'Without asset_id, lists every expectation model (latest versions, which tool, in plain words), to ' +
        'find ones worth reading before writing a model for a new place.',
      inputSchema: {
        asset_id: z.string().optional().describe('The tool, from search_assets; leave out (with no entity) to list every tool\'s model'),
        entity_type: z.enum(['organization', 'action', 'part', 'state', 'experience']).optional().describe('Read the models of something that is not a tool'),
        entity_id: z.string().optional().describe('Its id'),
      },
    },
    async ({ asset_id, entity_type, entity_id }) => {
      console.log('get_model called with:', JSON.stringify({ asset_id, entity_type, entity_id }));
      if (accessibleOrgIds.length === 0) return NOT_A_MEMBER;
      if (asset_id && (entity_type || entity_id)) return refuse('Give either asset_id or entity_type with entity_id.');
      if (!!entity_type !== !!entity_id) return refuse('Give both entity_type and entity_id.');
      if (!asset_id && !entity_type) {
        try {
          const rows = await withDbClient(async (client) => (await client.query(
            `SELECT DISTINCT ON (a.entity_id, m.name)
                    m.name, m.version, m.model_definition, m.created_at, t.id::text AS tool_id, t.name AS tool
             FROM state_space_models m
             JOIN state_space_model_associations a ON a.model_id = m.id AND a.entity_type = 'tool'
             JOIN tools t ON t.id = a.entity_id
             WHERE m.organization_id = ANY($1::uuid[]) AND m.model_definition->>'kind' = 'expectation'
             ORDER BY a.entity_id, m.name, m.created_at DESC`,
            [accessibleOrgIds]
          )).rows);
          console.log(`get_model: listed ${rows.length} models`);
          return { content: [{ type: 'text', text: JSON.stringify({ models: rows.map((m) => ({
            name: m.name, tool: m.tool, tool_id: m.tool_id, version: m.version,
            approved_at_manila: formatManilaTime(m.created_at),
            description: m.model_definition.model_metadata.description,
            variables: Object.values(m.model_definition.variables).map((v) => v.name),
            ...(m.model_definition.inputs && { inputs: Object.values(m.model_definition.inputs).map((i) => i.label) }),
          })) }, null, 2) }] };
        } catch (err) {
          console.log('get_model failed:', err.message);
          return { content: [{ type: 'text', text: `Could not list the models: ${err.message}` }], isError: true };
        }
      }
      try {
        const found = await withDbClient(async (client) => {
          const tool = entity_type
            ? await findEntity(client, entity_type, entity_id, accessibleOrgIds)
            : (await client.query(
              `SELECT id::text AS id, name FROM tools WHERE id::text = $1 AND organization_id = ANY($2::uuid[])`,
              [asset_id, accessibleOrgIds]
            )).rows[0];
          if (!tool) return null;
          const models = (await client.query(
            `SELECT m.id::text AS id, m.name, m.version, m.model_definition, m.created_at
             FROM state_space_models m
             JOIN state_space_model_associations a ON a.model_id = m.id AND a.entity_type = $3 AND a.entity_id::text = $1
             WHERE m.organization_id = ANY($2::uuid[]) AND m.model_definition->>'kind' = 'expectation'
             ORDER BY m.created_at`,
            [tool.id, accessibleOrgIds, entity_type || 'tool']
          )).rows;
          const metricIds = [...new Set(models.flatMap((m) => Object.values(m.model_definition.variables).map((v) => v.metric_id).filter(Boolean)))];
          const readings = Object.fromEntries(await Promise.all(metricIds.map(async (id) => [id, await findReadings(client, id, accessibleOrgIds)])));
          return { tool, models, readings };
        });
        if (!found) return entity_type ? refuse(`No ${entity_type} ${entity_id} your organizations can use.`) : NOT_AN_ASSET(asset_id);
        const { tool, models, readings } = found;
        if (models.length === 0) {
          return { content: [{ type: 'text', text: `${tool.name} has no expectation model yet. set_model makes one with the person accountable for it.` }] };
        }
        const today = new Date();
        const names = [...new Set(models.map((m) => m.name))];
        const result = names.map((name) => models.filter((m) => m.name === name)).map((versions) => {
          const runs = versions.map((v) => ({
            version: v.version, approved_at: v.created_at, definition: v.model_definition, run: simulate(v.model_definition),
          }));
          const latest = runs[runs.length - 1];
          const d = latest.definition;
          return {
            name: d.model_metadata.name,
            description: d.model_metadata.description,
            version: latest.version,
            approved_at_manila: formatManilaTime(latest.approved_at),
            set_by: d.model_metadata.author,
            versions: runs.map((r) => ({ version: r.version, approved_at_manila: formatManilaTime(r.approved_at) })),
            anchor: d.anchor, time_step_days: d.time_step_days, horizon_days: d.horizon_days,
            ...(d.inputs && { inputs: d.inputs }),
            basis: d.evidence.observation_ids.length > 0 ? 'farm readings' : 'borrowed (no farm readings cited)',
            rationale: d.rationale,
            evidence: d.evidence,
            variables: Object.fromEntries(Object.entries(d.variables).map(([key, v]) => {
              const now = expectedOn(d, latest.run, key, today);
              return [key, {
                ...v,
                expected: expectedPath(d, latest.run, key),
                ...(now && { expected_today: summarize(now.values) }),
                ...(v.metric_id && { readings: compareReadings(runs, key, readings[v.metric_id] ?? []).map(({ captured_at, ...r }) => ({
                  captured_at_manila: formatManilaTime(captured_at), ...r,
                })) }),
              }];
            })),
          };
        });
        console.log(`get_model: ${result.length} models for tool ${tool.id}`);
        return { content: [{ type: 'text', text: JSON.stringify({ ...(entity_type ? { entity: { type: entity_type, id: tool.id, name: tool.name } } : { tool: tool.name }), models: result }, null, 2) }] };
      } catch (err) {
        console.log('get_model failed:', err.message);
        return { content: [{ type: 'text', text: `Could not get the models: ${err.message}` }], isError: true };
      }
    }
  );

  registerAlmanacTools(server, { accessibleOrgIds });

  return server;
}

export default { create };
