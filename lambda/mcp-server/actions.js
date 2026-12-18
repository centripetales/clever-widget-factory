import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';

// Writes go through the app's own services (cwf-actions-lambda,
// cwf-states-lambda), so they get the same fields, search data, claims and
// live refresh as in the app. The event mirrors what API Gateway sends: the
// authorizer's own context for the person (so they may do exactly what the
// app lets them), and X-Organization-Id to work in another of their orgs, as
// the app's organization switcher does.
const lambda = new LambdaClient({ region: process.env.AWS_REGION || 'us-west-2' });
const AUTHORIZER = 'cwf-api-authorizer';

async function invoke(functionName, payload) {
  const res = await lambda.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(payload)) }));
  const reply = JSON.parse(Buffer.from(res.Payload).toString());
  if (res.FunctionError) throw new Error(reply?.errorMessage || `${functionName} failed`);
  return reply;
}

async function invokeApp(functionName, path, body, { cognitoUserId, orgId }, { method = 'POST', id, metricId, snapshotId, query } = {}) {
  const authorizer = await invoke(AUTHORIZER, { contextFor: cognitoUserId });
  const reply = await invoke(functionName, {
    httpMethod: method,
    path,
    queryStringParameters: query,
    pathParameters: id ? { id, ...(metricId && { metric_id: metricId }) } : snapshotId ? { snapshot_id: snapshotId } : undefined,
    headers: orgId ? { 'X-Organization-Id': orgId } : {},
    body: JSON.stringify(body),
    requestContext: { authorizer },
  });
  const data = typeof reply.body === 'string' ? JSON.parse(reply.body) : reply.body;
  if (!(reply.statusCode >= 200 && reply.statusCode < 300)) {
    throw new Error([data?.error || `${functionName} answered ${reply.statusCode}`, ...(data?.errors || [])].join('; '));
  }
  return data;
}

export async function createAction({ cognitoUserId, orgId, action }) {
  return (await invokeApp('cwf-actions-lambda', '/api/actions', action, { cognitoUserId, orgId })).data;
}

// Only the fields given change, in the action's org (orgId).
export async function updateAction({ cognitoUserId, orgId, actionId, changes }) {
  return (await invokeApp('cwf-actions-lambda', `/api/actions/${actionId}`, changes, { cognitoUserId, orgId }, { method: 'PUT', id: actionId })).data;
}

// The states service answers with the saved observation itself.
export async function createObservation({ cognitoUserId, orgId, observation }) {
  return invokeApp('cwf-states-lambda', '/api/states', observation, { cognitoUserId, orgId });
}

// Only the fields given change, but `links` replaces all of an observation's
// links, so it must be the full list. The states service decides who may edit
// it (the person who recorded it, or an admin), as in the app.
export async function updateObservation({ cognitoUserId, orgId, observationId, changes }) {
  return invokeApp('cwf-states-lambda', `/api/states/${observationId}`, changes, { cognitoUserId, orgId }, { method: 'PUT', id: observationId });
}

// The states service decides who may delete it (the person who recorded it, or
// an admin), as in the app. Its photos, links and readings go with it.
export async function deleteObservation({ cognitoUserId, orgId, observationId }) {
  return invokeApp('cwf-states-lambda', `/api/states/${observationId}`, {}, { cognitoUserId, orgId }, { method: 'DELETE', id: observationId });
}

// Metric values (snapshots) are saved separately from the observation, as the
// app does, in the observation's org (orgId; none for the primary org).
export async function createSnapshot({ cognitoUserId, orgId, observationId, metricId, value }) {
  return invokeApp('cwf-snapshots-lambda', `/api/states/${observationId}/snapshots`, { metric_id: metricId, value }, { cognitoUserId, orgId }, { id: observationId });
}

export async function updateSnapshot({ cognitoUserId, orgId, snapshotId, value }) {
  return invokeApp('cwf-snapshots-lambda', `/api/snapshots/${snapshotId}`, { value }, { cognitoUserId, orgId }, { method: 'PUT', snapshotId });
}

export async function deleteSnapshot({ cognitoUserId, orgId, snapshotId }) {
  return invokeApp('cwf-snapshots-lambda', `/api/snapshots/${snapshotId}`, {}, { cognitoUserId, orgId }, { method: 'DELETE', snapshotId });
}

// A stock change (positive adds, negative removes): the parts service applies
// it to the current stock and logs it, in one transaction, in the part's org.
export async function changeStock({ cognitoUserId, orgId, partId, change, reason }) {
  return invokeApp('cwf-core-lambda', '/api/parts_history', { part_id: partId, quantity_change: change, change_reason: reason }, { cognitoUserId, orgId });
}

// An expense, through the financial records service as the app's form does (it
// answers with the record itself, not wrapped in `data`):
// it keeps Cash balances and search data in step, in the primary org.
export async function createFinancialRecord({ cognitoUserId, record }) {
  return invokeApp('cwf-financial-records-lambda', '/api/financial-records', record, { cognitoUserId });
}

// Only the fields given change, in the record's org (orgId). The service
// decides who may edit it (who recorded it, or an admin) and re-balances Cash.
export async function updateFinancialRecord({ cognitoUserId, orgId, recordId, changes }) {
  return invokeApp('cwf-financial-records-lambda', `/api/financial-records/${recordId}`, changes, { cognitoUserId, orgId }, { method: 'PUT', id: recordId });
}

export async function deleteFinancialRecord({ cognitoUserId, orgId, recordId }) {
  return invokeApp('cwf-financial-records-lambda', `/api/financial-records/${recordId}`, {}, { cognitoUserId, orgId }, { method: 'DELETE', id: recordId });
}

// Organizations with a name like this one (id and name only, across all
// organizations), and a new one when none has the same name. The actions
// service refuses an exact repeat. A vendor's organization has no people of ours,
// so the creator is never made a member of it (seed_member: false), even a super-admin.
export async function findSimilarOrganizations({ cognitoUserId, name }) {
  return (await invokeApp('cwf-actions-lambda', '/api/positive-sum/organizations', {}, { cognitoUserId }, { method: 'GET', query: { name } })).data;
}

// An offer of a tool or part for sale or rent (core service): the description is an observation on
// the asset and the price an `offers` row; who sees it is a share of that observation.
export async function createOffer({ cognitoUserId, offer }) {
  return invokeApp('cwf-core-lambda', '/api/offers', offer, { cognitoUserId });
}

export async function shareOffer({ cognitoUserId, offerId, organizationId, organizationName }) {
  return invokeApp('cwf-core-lambda', '/api/shares', {
    entity_type: 'state', entity_id: offerId, target_org_id: organizationId, note: '',
    entity_name: 'offer', target_org_name: organizationName,
  }, { cognitoUserId });
}

export async function withdrawOffer({ cognitoUserId, offerId }) {
  return invokeApp('cwf-core-lambda', `/api/offers/${offerId}`, {}, { cognitoUserId }, { method: 'DELETE' });
}

export async function createOrganization({ cognitoUserId, name }) {
  return (await invokeApp('cwf-actions-lambda', '/api/positive-sum/organizations', { name, seed_member: false }, { cognitoUserId })).data;
}

// Invites someone with no account by email: the organization service creates their account
// and membership and sends the activation email.
export async function inviteUser({ cognitoUserId, orgId, email, organizationName, role }) {
  return invokeApp('cwf-organization-lambda', '/api/invite-user', { email, organizationId: orgId, organizationName, role }, { cognitoUserId, orgId });
}

// Moves a person's sign-in and memberships to a new email; the organization service decides
// who may (superadmins only).
export async function changeMemberEmail({ cognitoUserId, email, newEmail }) {
  return invokeApp('cwf-organization-lambda', '/api/change-member-email', { email, newEmail }, { cognitoUserId });
}

// The purchases given become the record's line purchases, in the record's org (orgId):
// those with an id are updated, those without are added, and its others are
// removed. The service decides who may edit the record.
export async function saveFinancialRecordPurchases({ cognitoUserId, orgId, recordId, purchases }) {
  return (await invokeApp('cwf-financial-records-lambda', `/api/financial-records/${recordId}/purchases`, { purchases }, { cognitoUserId, orgId }, { method: 'PUT', id: recordId })).purchases;
}

// The action behind a financial record (the app's reward flow): null when it
// has none. Creating one is idempotent; the actions service makes it assigned to
// whoever recorded the transaction, dated the transaction date, naming the other
// organization, and starts building its rewards in the background.
export async function getTransactionAction({ cognitoUserId, orgId, recordId }) {
  return (await invokeApp('cwf-actions-lambda', `/api/financial-records/${recordId}/action`, {}, { cognitoUserId, orgId }, { method: 'GET' })).data;
}

export async function createTransactionAction({ cognitoUserId, orgId, recordId, otherOrgId }) {
  return (await invokeApp('cwf-actions-lambda', `/api/financial-records/${recordId}/action`, { other_org_id: otherOrgId }, { cognitoUserId, orgId })).data;
}

// Removes a stock item with its stock history and orders, in its org, as the
// app's delete does. It cannot be undone.
export async function deletePart({ cognitoUserId, orgId, partId }) {
  return invokeApp('cwf-core-lambda', `/api/parts/${partId}`, {}, { cognitoUserId, orgId }, { method: 'DELETE', id: partId });
}

// A new tool or part, through the parts and tools service as the app's add
// form does, in the primary org (none given).
export async function createAsset({ cognitoUserId, type, asset }) {
  return (await invokeApp('cwf-core-lambda', `/api/${type}s`, asset, { cognitoUserId })).data;
}

// Only the fields given change, in the asset's org (orgId). Tool edits are
// logged in its history by the service.
export async function updateAsset({ cognitoUserId, orgId, type, assetId, changes }) {
  return (await invokeApp('cwf-core-lambda', `/api/${type}s/${assetId}`, changes, { cognitoUserId, orgId }, { method: 'PUT', id: assetId })).data;
}

// Experiences go through the experiences service, as the app's experience
// screens do. It decides who may edit or delete one (whoever wrote it up, or
// an admin). New ones go in the primary org (none given).
export async function createExperience({ cognitoUserId, experience }) {
  return invokeApp('cwf-experiences-lambda', '/api/experiences', experience, { cognitoUserId });
}

// Each leg given replaces that leg; legs left out stay as they are.
export async function updateExperience({ cognitoUserId, orgId, experienceId, changes }) {
  return invokeApp('cwf-experiences-lambda', `/api/experiences/${experienceId}`, changes, { cognitoUserId, orgId }, { method: 'PUT', id: experienceId });
}

export async function deleteExperience({ cognitoUserId, orgId, experienceId }) {
  return invokeApp('cwf-experiences-lambda', `/api/experiences/${experienceId}`, {}, { cognitoUserId, orgId }, { method: 'DELETE', id: experienceId });
}

// Metrics are added through the metrics service, as on the tool's page. It
// files them under the caller's primary org, whatever org is asked for.
export async function createMetric({ cognitoUserId, toolId, metric }) {
  return (await invokeApp('cwf-metrics-lambda', `/api/tools/${toolId}/metrics`, metric, { cognitoUserId }, { id: toolId })).metric;
}

// An edit replaces the metric's fields, so `metric` is all of them. Like a
// delete, it works in the caller's primary org.
export async function updateMetric({ cognitoUserId, entityId, metricId, metric }) {
  return (await invokeApp('cwf-metrics-lambda', `/api/tools/${entityId}/metrics/${metricId}`, metric, { cognitoUserId }, { method: 'PUT', id: entityId, metricId })).metric;
}

// Deletes a metric of anything, with all its readings, from the caller's
// primary org. The route names what the metric is about, then the metric.
export async function deleteMetric({ cognitoUserId, entityId, metricId }) {
  return invokeApp('cwf-metrics-lambda', `/api/tools/${entityId}/metrics/${metricId}`, {}, { cognitoUserId }, { method: 'DELETE', id: entityId, metricId });
}

// A metric of an organization, action, part or state, through the metrics
// service; it files it under the caller's primary org.
export async function createEntityMetric({ cognitoUserId, entityType, entityId, metric }) {
  return (await invokeApp('cwf-metrics-lambda', '/api/metrics', { entity_type: entityType, entity_id: entityId, ...metric }, { cognitoUserId })).metric;
}

// Expectation models are saved through the state-space service, which
// validates them, one row per version, and linked to the asset they are about.
export async function createModel({ cognitoUserId, orgId, definition }) {
  return (await invokeApp('cwf-state-space-lambda', '/api/state-space-models', { model_definition: definition }, { cognitoUserId, orgId })).data;
}

export async function linkModel({ cognitoUserId, orgId, modelId, entityType, entityId }) {
  return (await invokeApp('cwf-state-space-lambda', `/api/state-space-models/${modelId}/associations`,
    { entity_type: entityType, entity_id: entityId }, { cognitoUserId, orgId }, { id: modelId })).data;
}

// A new policy, through the policies service, which decides who may add one;
// in the primary org (none given).
export async function createPolicy({ cognitoUserId, policy }) {
  return (await invokeApp('cwf-policies-lambda', '/api/policies', policy, { cognitoUserId })).policy;
}

// Only the fields given change, in the policy's org (orgId). A list of source
// ids given is the policy's whole list of that kind.
export async function updatePolicy({ cognitoUserId, orgId, policyId, changes }) {
  return (await invokeApp('cwf-policies-lambda', `/api/policies/${policyId}`, changes, { cognitoUserId, orgId }, { method: 'PUT', id: policyId })).policy;
}

// The policies given are the whole list the action's plan draws on; the
// policies service adds and removes the difference, in the action's org (orgId).
export async function setActionPolicies({ cognitoUserId, orgId, actionId, policyIds }) {
  return (await invokeApp('cwf-policies-lambda', `/api/actions/${actionId}/policies`, { policy_ids: policyIds }, { cognitoUserId, orgId }, { method: 'PUT', id: actionId })).policies;
}

// An action's plan is stored as rich text (HTML) in its policy column; spoken
// plans arrive as plain text.
export function planToHtml(text) {
  return text.trim().split(/\n\s*\n/).map((p) => `<p>${withLinks(p.trim()).replace(/\n/g, '<br>')}</p>`).join('');
}

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// [label](address) or a bare address, web addresses only.
const URL_PART = String.raw`(?:[^\s()<>"\[\]]|\([^\s()<>"]*\))`;
const LINK = new RegExp(String.raw`\[([^\]\n]+)\]\((https?://${URL_PART}+)\)|(https?://${URL_PART}+)`, 'g');

// The text escaped, with its links made clickable. Punctuation ending a
// sentence is not part of a bare address.
function withLinks(text) {
  const anchor = (href, label) => `<a href="${escapeHtml(href).replace(/"/g, '&quot;')}">${escapeHtml(label)}</a>`;
  let html = '';
  let from = 0;
  for (const match of text.matchAll(LINK)) {
    const [whole, label, href, bare] = match;
    const address = href || bare.replace(/[.,;:!?']+$/, '');
    html += escapeHtml(text.slice(from, match.index)) + anchor(address, label || address);
    from = match.index + (href ? whole.length : address.length);
  }
  return html + escapeHtml(text.slice(from));
}
