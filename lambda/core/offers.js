const { randomUUID } = require('crypto');
const { notEndedSql } = require('./shares');

const ENTITY_TABLES = { tool: 'tools', part: 'parts' };
const KINDS = ['sale', 'rental'];

// An offer is an observation on a tool or part (its text is the description) with a row in
// `offers` giving the kind and price. Who can see it is a share of that observation (POST /shares
// with entity_type 'state'). An offer is ended by a later state linked as 'ends'.
//
// `auth` comes from the authorizer context: { userId, accessibleOrgIds, readAll }.
// `queueEmbedding(stateId, source, orgId)` queues the observation for semantic search.
// Returns { statusCode, data }, or null when the route is not an offers route.
async function handleOffers({ httpMethod, path, body = {}, auth, getDbClient, queueEmbedding }) {
  const canAccess = orgId => !!orgId && (auth.readAll || auth.accessibleOrgIds.includes(orgId));
  const error = (statusCode, message) => ({ statusCode, data: { error: message } });

  // POST /offers — offer a tool or part for sale or rent
  if (httpMethod === 'POST' && path === '/offers') {
    const { entity_type, entity_id, kind, price, description } = body;
    const table = ENTITY_TABLES[entity_type];
    if (!table || !entity_id) return error(400, 'entity_type (tool or part) and entity_id are required');
    if (!KINDS.includes(kind)) return error(400, 'kind must be sale or rental');
    if (!(Number(price) >= 0) || price === '' || price === null) return error(400, 'price is required');
    if (!auth.userId) return error(401, 'Authenticated user id is required');

    const client = await getDbClient();
    try {
      const entity = await client.query(`SELECT organization_id::text, name FROM ${table} WHERE id::text = $1`, [entity_id]);
      if (!entity.rows.length) return error(404, 'Entity not found');
      const { organization_id: orgId, name } = entity.rows[0];
      if (!canAccess(orgId)) return error(403, 'Access denied to this entity');

      const stateId = randomUUID();
      const text = (description || '').trim();
      await client.query('BEGIN');
      try {
        await client.query(
          `INSERT INTO states (id, organization_id, state_text, captured_by, captured_at) VALUES ($1, $2, $3, $4, NOW())`,
          [stateId, orgId, text, auth.userId]
        );
        await client.query(
          `INSERT INTO state_links (id, state_id, entity_type, entity_id) VALUES (gen_random_uuid(), $1, $2, $3)`,
          [stateId, entity_type, entity_id]
        );
        await client.query(`INSERT INTO offers (state_id, kind, price) VALUES ($1, $2, $3)`, [stateId, kind, Number(price)]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
      if (queueEmbedding) {
        try {
          const terms = `${kind === 'sale' ? 'For sale' : 'For rent'} ₱${Number(price).toLocaleString('en-US')}${kind === 'rental' ? ' a day' : ''}`;
          await queueEmbedding(stateId, { entity_names: [name], state_text: text ? `${terms}. ${text}` : terms }, orgId);
        } catch (e) {
          console.error('Could not queue the offer for search:', e);
        }
      }
      return { statusCode: 200, data: { success: true, state_id: stateId } };
    } finally {
      client.release();
    }
  }

  // GET /offers/{entityType}/{entityId} — live offers on an item, for those who manage it
  if (httpMethod === 'GET' && path.match(/^\/offers\/[^/]+\/[^/]+$/)) {
    const [, , entityType, entityId] = path.split('/');
    const table = ENTITY_TABLES[entityType];
    if (!table) return error(400, 'Unsupported entity_type');
    const client = await getDbClient();
    try {
      const entity = await client.query(`SELECT organization_id::text FROM ${table} WHERE id::text = $1`, [entityId]);
      if (!entity.rows.length) return error(404, 'Entity not found');
      if (!canAccess(entity.rows[0].organization_id)) return error(403, 'Access denied to this entity');
      const { rows } = await client.query(
        `SELECT s.id AS state_id, s.state_text AS description, o.kind, o.price::float AS price, s.captured_at,
                COALESCE((SELECT json_agg(json_build_object('id', org.id, 'name', org.name) ORDER BY org.name)
                            FROM state_links sh
                            JOIN state_links so ON so.state_id = sh.state_id AND so.entity_type = 'organization'
                            JOIN organizations org ON org.id = so.entity_id::uuid
                           WHERE sh.entity_type = 'state' AND sh.entity_id = s.id AND ${notEndedSql('sh.state_id')}), '[]'::json) AS shared_with
           FROM states s
           JOIN offers o ON o.state_id = s.id
           JOIN state_links l ON l.state_id = s.id AND l.entity_type = $1 AND l.entity_id::text = $2
          WHERE ${notEndedSql('s.id')}
          ORDER BY s.captured_at DESC`,
        [entityType, entityId]
      );
      return { statusCode: 200, data: { offers: rows } };
    } finally {
      client.release();
    }
  }

  // DELETE /offers/{stateId} — end an offer; it stays as history
  if (httpMethod === 'DELETE' && path.match(/^\/offers\/[^/]+$/)) {
    const stateId = path.split('/')[2];
    if (!auth.userId) return error(401, 'Authenticated user id is required');
    const client = await getDbClient();
    try {
      const offer = await client.query(
        `SELECT s.organization_id::text FROM states s JOIN offers o ON o.state_id = s.id
          WHERE s.id::text = $1 AND ${notEndedSql('s.id')}`,
        [stateId]
      );
      if (!offer.rows.length) return error(404, 'Offer not found');
      const orgId = offer.rows[0].organization_id;
      if (!canAccess(orgId)) return error(403, 'Access denied to this offer');
      const endId = randomUUID();
      await client.query('BEGIN');
      try {
        await client.query(
          `INSERT INTO states (id, organization_id, state_text, captured_by, captured_at) VALUES ($1, $2, 'Offer withdrawn', $3, NOW())`,
          [endId, orgId, auth.userId]
        );
        await client.query(
          `INSERT INTO state_links (id, state_id, entity_type, entity_id) VALUES (gen_random_uuid(), $1, 'ends', $2)`,
          [endId, stateId]
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
      return { statusCode: 200, data: { success: true, state_id: endId } };
    } finally {
      client.release();
    }
  }

  return null;
}

module.exports = { handleOffers };
