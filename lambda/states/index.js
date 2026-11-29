const { getAuthorizerContext, buildOrganizationFilter } = require('/opt/nodejs/authorizerContext');
const { successResponse, errorResponse } = require('/opt/nodejs/response');
const { getDbClient } = require('/opt/nodejs/db');
const { formatSqlValue } = require('/opt/nodejs/sqlUtils');
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const { composeStateEmbeddingSource } = require('/opt/nodejs/embedding-composition');
const { BedrockRuntimeClient, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');
const { broadcastInvalidation } = require('/opt/nodejs/broadcastInvalidation');
const crypto = require('crypto');

const sqs = new SQSClient({ region: 'us-west-2' });
const EMBEDDINGS_QUEUE_URL = 'https://sqs.us-west-2.amazonaws.com/131745734428/cwf-embeddings-queue';
const PERSPECTIVES_QUEUE_URL = process.env.PERSPECTIVES_QUEUE_URL;
if (!PERSPECTIVES_QUEUE_URL) throw new Error('Missing required environment variable: PERSPECTIVES_QUEUE_URL');

// Positive Sum keeps its own records (offers, agreements, approvals) as states
// whose text is JSON starting with this. They are written only by its own
// service: an offer people agreed to must not be rewritten or removed through
// the general observation routes.
const isPositiveSumRecord = text => typeof text === 'string' && text.startsWith('{"type":"positive_sum.');

// Learning records are saved as states too: quiz answers (linked to a learning
// objective) and takeaways (text from composeLearningTakeawayStateText). They get
// no perspectives, so they aren't paid for or searched.
async function isLearningRecord(client, stateId) {
  const res = await client.query(
    `SELECT 1 FROM states s
     WHERE s.id = $1
       AND (s.state_text LIKE '[learning\\_takeaway]%'
         OR EXISTS (SELECT 1 FROM state_links sl WHERE sl.state_id = s.id AND sl.entity_type = 'learning_objective'))`,
    [stateId]
  );
  return res.rows.length > 0;
}

/**
 * Resolve state composition data and queue embedding generation via SQS.
 * Uses its own DB client from the pool since this runs after the main transaction's client is released.
 */
async function resolveAndQueueEmbedding(stateId, organizationId) {
  const client = await getDbClient();
  try {
    const result = await client.query(`
      SELECT
        s.state_text,
        COALESCE(
          array_agg(DISTINCT
            CASE sl.entity_type
              WHEN 'part' THEN p.name
              WHEN 'tool' THEN t.name
              WHEN 'action' THEN a.description
            END
          ) FILTER (WHERE sl.id IS NOT NULL),
          ARRAY[]::text[]
        ) AS entity_names,
        COALESCE(
          array_agg(DISTINCT sp.photo_description)
          FILTER (WHERE sp.photo_description IS NOT NULL AND sp.photo_description != ''),
          ARRAY[]::text[]
        ) AS photo_descriptions,
        COALESCE(
          json_agg(
            json_build_object('display_name', m.name, 'value', ms.value, 'unit', m.unit)
          ) FILTER (WHERE ms.snapshot_id IS NOT NULL),
          '[]'::json
        ) AS metrics
      FROM states s
      LEFT JOIN state_links sl ON sl.state_id = s.id
      LEFT JOIN parts p ON sl.entity_type = 'part' AND sl.entity_id = p.id
      LEFT JOIN tools t ON sl.entity_type = 'tool' AND sl.entity_id = t.id
      LEFT JOIN actions a ON sl.entity_type = 'action' AND sl.entity_id = a.id
      LEFT JOIN state_photos sp ON sp.state_id = s.id
      LEFT JOIN metric_snapshots ms ON ms.state_id = s.id
      LEFT JOIN metrics m ON ms.metric_id = m.metric_id
      WHERE s.id = $1
      GROUP BY s.id, s.state_text
    `, [stateId]);

    if (result.rows.length === 0) {
      console.warn('State not found for embedding resolution:', stateId);
      return;
    }

    const row = result.rows[0];
    // No words and no measurements: nothing to embed (the linked names alone
    // would make every empty observation on an action look alike).
    const hasMetrics = Array.isArray(row.metrics) && row.metrics.length > 0;
    if (!(row.state_text || '').trim() && row.photo_descriptions.length === 0 && !hasMetrics) {
      console.log('No text for state', stateId, '— skipping embedding');
      return;
    }
    const embeddingSource = composeStateEmbeddingSource({
      entity_names: row.entity_names,
      state_text: row.state_text,
      photo_descriptions: row.photo_descriptions,
      metrics: row.metrics
    });

    if (!embeddingSource || !embeddingSource.trim()) {
      console.log('Empty embedding source for state', stateId, '— skipping SQS send');
      return;
    }

    await sqs.send(new SendMessageCommand({
      QueueUrl: EMBEDDINGS_QUEUE_URL,
      MessageBody: JSON.stringify({
        entity_type: 'state',
        entity_id: stateId,
        embedding_source: embeddingSource,
        organization_id: organizationId
      })
    }));

    console.log('Queued embedding for state', stateId);
  } finally {
    client.release();
  }
}

/**
 * Helper function to handle observation (state) sharing updates.
 */
async function handleSharingUpdate(dbClient, stateId, isShared, organizationId) {
  const targetRisk = isShared ? 0.0 : 0.8;

  // 1. Sets/updates state_risk_profiles aggregate_risk to 0.0 (shared) or 0.8 (private) for stateId.
  await dbClient.query(`
    INSERT INTO state_risk_profiles (state_id, aggregate_risk)
    VALUES ($1, $2)
    ON CONFLICT (state_id)
    DO UPDATE SET aggregate_risk = $2, updated_at = NOW()
  `, [stateId, targetRisk]);

  // 2. Updates target risk profiles for all state_photos attached to the state in photo_metadata_extractions.
  const photosRes = await dbClient.query(`
    SELECT photo_url FROM state_photos WHERE state_id = $1
  `, [stateId]);

  if (photosRes.rows && photosRes.rows.length > 0) {
    for (const row of photosRes.rows) {
      await dbClient.query(`
        INSERT INTO photo_metadata_extractions (photo_url, aggregate_risk)
        VALUES ($1, $2)
        ON CONFLICT (photo_url)
        DO UPDATE SET aggregate_risk = $2, updated_at = NOW()
      `, [row.photo_url, targetRisk]);
    }
  }

  // 3. Adds a pending entry to rsp_outbox if sharing is enabled (isShared === true).
  if (isShared) {
    const idempotencyKey = crypto.createHash('sha256').update(stateId + '-' + Date.now()).digest('hex');
    await dbClient.query(`
      INSERT INTO rsp_outbox (state_id, idempotency_key, status, triggered_at)
      VALUES ($1, $2, 'PENDING', NOW())
      ON CONFLICT (idempotency_key) DO NOTHING
    `, [stateId, idempotencyKey]);
  }
}

const headers = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Organization-Id,X-Connection-Id',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
};

// Deployed via the versioned-alias pattern (see scripts/deploy/README.md) —
// this comment is a no-op change to exercise/verify that pipeline.
exports.handler = async (event) => {
  const { httpMethod, pathParameters } = event;

  if (httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  const authContext = getAuthorizerContext(event);
  const organizationId = authContext.organization_id;

  if (!organizationId) {
    console.error('❌ ERROR: organization_id missing from authorizer context');
    return errorResponse(500, 'Server configuration error', headers);
  }

  try {
    switch (httpMethod) {
      case 'GET':
        return pathParameters?.id 
          ? await getState(pathParameters.id, authContext, headers)
          : await listStates(event, authContext, headers);
      case 'POST':
        return await createState(event, authContext, headers);
      case 'PUT':
        return await updateState(event, pathParameters?.id, authContext, headers);
      case 'DELETE':
        return await deleteState(pathParameters?.id, authContext, headers);
      default:
        return errorResponse(405, 'Method not allowed', headers);
    }
  } catch (error) {
    console.error('❌ ERROR:', error);
    return errorResponse(500, error.message, headers);
  }
};

async function listStates(event, authContext, headers) {
  const client = await getDbClient();
  
  try {
    const queryParams = event.queryStringParameters || {};
    const { entity_type, entity_id, limit: limitParam, view_shared } = queryParams;
    
    let limit = 200;
    if (limitParam) {
      const parsedLimit = parseInt(limitParam, 10);
      if (!isNaN(parsedLimit) && parsedLimit > 0) {
        limit = Math.min(parsedLimit, 1000);
      }
    }
    
    const organizationId = authContext.organization_id;
    let whereClause;

    if (view_shared && organizationId) {
      const sharedArray = view_shared.split(',').map(s => s.trim().replace(/'/g, "''"));
      const ownOrgChecked = sharedArray.includes(organizationId);
      const partnerOrgs = sharedArray.filter(id => id !== organizationId);
      const clauses = [];
      if (ownOrgChecked) {
        clauses.push(`s.organization_id = '${organizationId}'::uuid`);
      }
      if (partnerOrgs.length > 0) {
        const partnerList = partnerOrgs.map(id => `'${id}'`).join(',');
        clauses.push(`(
          s.organization_id IN (${partnerList})
          AND EXISTS (
            SELECT 1 FROM state_links sl_asset
            WHERE sl_asset.state_id = s.id
              AND sl_asset.entity_type IN ('tool', 'part', 'action')
              AND sl_asset.entity_id IN (
                SELECT sl_e.entity_id FROM state_links sl_e
                JOIN state_links sl_o ON sl_o.state_id = sl_e.state_id
                JOIN states sh ON sh.id = sl_e.state_id
                WHERE sl_e.entity_type IN ('tool', 'part', 'action')
                  -- only the observations of the org that shared it
                  AND sh.organization_id = s.organization_id
                  AND sl_o.entity_type = 'organization'
                  -- a share that has not been ended
                  AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = sl_o.state_id)
                  -- shared with this org, or with an org it is a member of
                  AND sl_o.entity_id IN (
                    SELECT '${organizationId}'::uuid
                    UNION SELECT mo.organization_id FROM member_organizations mo
                     WHERE mo.member_organization_id = '${organizationId}'::uuid
                  )
              )
          )
        )`);
        // Observations shared on their own with this org, or an org it is a member of
        clauses.push(`(
          s.organization_id IN (${partnerList})
          AND EXISTS (
            SELECT 1 FROM state_links sl_e
            JOIN state_links sl_o ON sl_o.state_id = sl_e.state_id AND sl_o.entity_type = 'organization'
            WHERE sl_e.entity_type = 'state' AND sl_e.entity_id = s.id
              AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = sl_o.state_id)
              AND sl_o.entity_id IN (
                SELECT '${organizationId}'::uuid
                UNION SELECT mo.organization_id FROM member_organizations mo
                 WHERE mo.member_organization_id = '${organizationId}'::uuid
              )
          )
        )`);
      }
      whereClause = clauses.length > 0 ? `(${clauses.join(' OR ')})` : '1=0';
    } else {
      const orgFilter = buildOrganizationFilter(authContext, 's');
      whereClause = orgFilter.condition;
    }

    
    // Add entity filtering if provided
    let entityFilter = '';
    if (entity_type && entity_id) {
      entityFilter = ` AND sl.entity_type = ${formatSqlValue(entity_type)} AND sl.entity_id = ${formatSqlValue(entity_id)}::uuid`;
    }
    
    const sql = `
      SELECT 
        s.id,
        s.organization_id,
        CASE WHEN s.organization_id != '${authContext.organization_id}'::uuid THEN true ELSE false END as is_shared_inbound,
        s.state_text as observation_text,
        s.captured_by,
        s.captured_at,
        s.created_at,
        s.updated_at,
        om.full_name as captured_by_name,
        EXISTS (
          SELECT 1 FROM state_links sl_e
          JOIN state_links sl_o ON sl_o.state_id = sl_e.state_id AND sl_o.entity_type = 'organization'
          WHERE sl_e.entity_type = 'state' AND sl_e.entity_id = s.id
            AND sl_o.entity_id != s.organization_id
            AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = sl_o.state_id)
        ) as shared_with_partners,
        COALESCE(
          (SELECT json_agg(
            json_build_object(
              'id', sp.id,
              'photo_url', sp.photo_url,
              'photo_description', sp.photo_description,
              'photo_order', sp.photo_order,
              'transcription', (
                SELECT s_trans.state_text 
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              ),
              'transcription_created_at', (
                SELECT s_trans.created_at 
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              ),
              'model_id', (
                SELECT COALESCE(pap.model_id, lgc.model_id)
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                JOIN state_links sl_pap ON sl_pap.state_id = s_trans.id AND sl_pap.entity_type = 'photo_analysis_param'
                LEFT JOIN photo_analysis_params pap ON sl_pap.entity_id = pap.id
                LEFT JOIN llm_generation_configs lgc ON sl_pap.entity_id = lgc.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              ),
              'system_prompt', (
                SELECT COALESCE(pap.system_prompt, lgc.system_prompt)
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                JOIN state_links sl_pap ON sl_pap.state_id = s_trans.id AND sl_pap.entity_type = 'photo_analysis_param'
                LEFT JOIN photo_analysis_params pap ON sl_pap.entity_id = pap.id
                LEFT JOIN llm_generation_configs lgc ON sl_pap.entity_id = lgc.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              )
            ) ORDER BY sp.photo_order
          ) FROM state_photos sp WHERE sp.state_id = s.id),
          '[]'
        ) as photos,
        COALESCE(
          (SELECT json_agg(
            json_build_object(
              'id', sl2.id,
              'entity_type', sl2.entity_type,
              'entity_id', sl2.entity_id
            )
          ) FROM state_links sl2 WHERE sl2.state_id = s.id),
          '[]'
        ) as links,
        COALESCE(
          (SELECT json_agg(
            json_build_object(
              'perspective_type', sp.perspective_type,
              'content', sp.content->>'content',
              'created_at', sp.created_at,
              'model_id', lgc.model_id,
              'system_prompt', lgc.system_prompt
            )
          ) FROM state_perspectives sp
            LEFT JOIN llm_generation_configs lgc ON lgc.id = sp.llm_generation_config_id
          WHERE sp.state_id = s.id),
          '[]'
        ) as perspectives
      FROM states s
      LEFT JOIN organization_members om ON s.captured_by = om.user_id AND om.organization_id = s.organization_id
      LEFT JOIN state_links sl ON s.id = sl.state_id
      WHERE ${whereClause}${entityFilter}
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '[learning_objective]%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '[capability_profile]%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '{"type":"maxwell_interaction"%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '{"type":"positive_sum.%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '[summary:%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '[stale][summary:%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '[photo_analysis]%')
        AND (s.state_text IS NULL OR s.state_text NOT LIKE '[azolla_duckweed_observation]%')
        AND NOT EXISTS (SELECT 1 FROM policy sp WHERE sp.state_id = s.id)

      GROUP BY s.id, s.organization_id, s.state_text, s.captured_by, s.captured_at, s.created_at, s.updated_at, om.full_name
      ORDER BY s.captured_at DESC
      LIMIT ${limit}
    `;


    const result = await client.query(sql);
    
    // Application-level deduplication safety check
    // Removes observations with identical state_text and captured_at, keeping first by ID
    const seen = new Map();
    const dedupedRows = [];
    for (const row of result.rows) {
      const key = `${row.observation_text || ''}|${row.captured_at}`;
      if (!seen.has(key)) {
        seen.set(key, true);
        dedupedRows.push(row);
      } else {
        console.warn(`Deduped observation: ${key} (keeping first ID, removing ID: ${row.id})`);
      }
    }
    
    return successResponse(dedupedRows, headers);
  } finally {
    client.release();
  }
}

async function getState(id, authContext, headers) {
  const client = await getDbClient();
  
  try {
    const orgFilter = buildOrganizationFilter(authContext, 's');

    
    const sql = `
      SELECT 
        s.id,
        s.organization_id,
        s.state_text as observation_text,
        s.captured_by,
        s.captured_at,
        s.created_at,
        s.updated_at,
        om.full_name as captured_by_name,
        EXISTS (
          SELECT 1 FROM state_links sl_e
          JOIN state_links sl_o ON sl_o.state_id = sl_e.state_id AND sl_o.entity_type = 'organization'
          WHERE sl_e.entity_type = 'state' AND sl_e.entity_id = s.id
            AND sl_o.entity_id != s.organization_id
            AND NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = sl_o.state_id)
        ) as shared_with_partners,
        COALESCE(
          (SELECT json_agg(
            json_build_object(
              'id', sp.id,
              'photo_url', sp.photo_url,
              'photo_description', sp.photo_description,
              'photo_order', sp.photo_order,
              'transcription', (
                SELECT s_trans.state_text 
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              ),
              'transcription_created_at', (
                SELECT s_trans.created_at 
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              ),
              'model_id', (
                SELECT COALESCE(pap.model_id, lgc.model_id)
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                JOIN state_links sl_pap ON sl_pap.state_id = s_trans.id AND sl_pap.entity_type = 'photo_analysis_param'
                LEFT JOIN photo_analysis_params pap ON sl_pap.entity_id = pap.id
                LEFT JOIN llm_generation_configs lgc ON sl_pap.entity_id = lgc.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              ),
              'system_prompt', (
                SELECT COALESCE(pap.system_prompt, lgc.system_prompt)
                FROM state_links sl_trans
                JOIN states s_trans ON sl_trans.state_id = s_trans.id
                JOIN state_links sl_pap ON sl_pap.state_id = s_trans.id AND sl_pap.entity_type = 'photo_analysis_param'
                LEFT JOIN photo_analysis_params pap ON sl_pap.entity_id = pap.id
                LEFT JOIN llm_generation_configs lgc ON sl_pap.entity_id = lgc.id
                WHERE sl_trans.entity_type = 'state_photo' 
                  AND sl_trans.entity_id = sp.id 
                  AND s_trans.state_text LIKE '[photo_analysis]%'
                LIMIT 1
              )
            ) ORDER BY sp.photo_order
          ) FROM state_photos sp WHERE sp.state_id = s.id),
          '[]'
        ) as photos,
        COALESCE(
          (SELECT json_agg(
            json_build_object(
              'id', sl.id,
              'entity_type', sl.entity_type,
              'entity_id', sl.entity_id
            )
          ) FROM state_links sl WHERE sl.state_id = s.id),
          '[]'
        ) as links,
        COALESCE(
          (SELECT json_agg(
            json_build_object(
              'perspective_type', sp.perspective_type,
              'content', sp.content->>'content',
              'created_at', sp.created_at,
              'model_id', lgc.model_id,
              'system_prompt', lgc.system_prompt
            )
          ) FROM state_perspectives sp
            LEFT JOIN llm_generation_configs lgc ON lgc.id = sp.llm_generation_config_id
          WHERE sp.state_id = s.id),
          '[]'
        ) as perspectives
      FROM states s
      LEFT JOIN organization_members om ON s.captured_by = om.user_id AND om.organization_id = s.organization_id
      WHERE s.id = ${formatSqlValue(id)}::uuid AND ${orgFilter.condition}
      GROUP BY s.id, s.organization_id, s.state_text, s.captured_by, s.captured_at, s.created_at, s.updated_at, om.full_name
    `;


    const result = await client.query(sql);
    
    if (result.rows.length === 0) {
      return errorResponse(404, 'State not found', headers);
    }
    
    return successResponse(result.rows[0], headers);
  } finally {
    client.release();
  }
}

// photo_metadata_extractions.captured_at is stored as raw local (Asia/Manila)
// clock digits, not true UTC, despite being a timestamptz column — matching
// the pre-existing EXIF convention (see cwf-image-compressor). Philippines
// has no DST, so shifting the real UTC instant by +8h and storing that as
// the "UTC" value makes later UTC-getter reads (e.g. getUTCHours()) return
// Manila wall-clock digits, consistent with how EXIF captured_at is read
// elsewhere (scripts/azolla-coverage-fetch-data.js's manilaLocalFromUTC()).
function manilaLocalDigitsAsUtc(isoString) {
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return null;
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString();
}

// Writes browser-captured photo metadata (File.lastModified, capture method,
// original file info, device GPS) into photo_metadata_extractions, source-
// tagged 'file'/'device'. This table also has an independent async writer
// (cwf-image-compressor, source 'exif') for the same photo_url — EXIF is the
// more trustworthy source, so the upsert below must never let this weaker
// 'file'/'device' write clobber an exif-sourced value, regardless of which
// writer's INSERT happens to land first (EXIF extraction is event-triggered
// and can arrive before or after this synchronous request completes).
async function writeClientCaptureMetadata(client, photo) {
  const hasAnyMetadata = photo.client_captured_at || photo.capture_method ||
    photo.original_filename || photo.original_file_size_bytes || photo.original_mime_type ||
    photo.original_width || photo.original_height ||
    photo.client_gps_latitude != null || photo.client_gps_longitude != null;
  if (!hasAnyMetadata) return;

  const capturedAt = photo.client_captured_at ? manilaLocalDigitsAsUtc(photo.client_captured_at) : null;
  const latitude = photo.client_gps_latitude ?? null;
  const longitude = photo.client_gps_longitude ?? null;

  await client.query(`
    INSERT INTO photo_metadata_extractions (
      photo_url, captured_at, captured_at_source, capture_method, original_filename,
      original_file_size_bytes, original_mime_type, original_width, original_height,
      gps_latitude, gps_longitude, gps_source
    )
    VALUES (
      ${formatSqlValue(photo.photo_url)}, ${formatSqlValue(capturedAt)}, 'file',
      ${formatSqlValue(photo.capture_method ?? null)}, ${formatSqlValue(photo.original_filename ?? null)},
      ${formatSqlValue(photo.original_file_size_bytes ?? null)}, ${formatSqlValue(photo.original_mime_type ?? null)},
      ${formatSqlValue(photo.original_width ?? null)}, ${formatSqlValue(photo.original_height ?? null)},
      ${formatSqlValue(latitude)}, ${formatSqlValue(longitude)},
      ${latitude !== null ? "'device'" : 'NULL'}
    )
    ON CONFLICT (photo_url) DO UPDATE SET
      captured_at = CASE
        WHEN photo_metadata_extractions.captured_at_source = 'exif' THEN photo_metadata_extractions.captured_at
        ELSE COALESCE(EXCLUDED.captured_at, photo_metadata_extractions.captured_at)
      END,
      captured_at_source = CASE
        WHEN photo_metadata_extractions.captured_at_source = 'exif' THEN 'exif'
        ELSE COALESCE(EXCLUDED.captured_at_source, photo_metadata_extractions.captured_at_source)
      END,
      gps_latitude = CASE
        WHEN photo_metadata_extractions.gps_source = 'exif' THEN photo_metadata_extractions.gps_latitude
        ELSE COALESCE(EXCLUDED.gps_latitude, photo_metadata_extractions.gps_latitude)
      END,
      gps_longitude = CASE
        WHEN photo_metadata_extractions.gps_source = 'exif' THEN photo_metadata_extractions.gps_longitude
        ELSE COALESCE(EXCLUDED.gps_longitude, photo_metadata_extractions.gps_longitude)
      END,
      gps_source = CASE
        WHEN photo_metadata_extractions.gps_source = 'exif' THEN 'exif'
        ELSE COALESCE(EXCLUDED.gps_source, photo_metadata_extractions.gps_source)
      END,
      capture_method = COALESCE(photo_metadata_extractions.capture_method, EXCLUDED.capture_method),
      original_filename = COALESCE(photo_metadata_extractions.original_filename, EXCLUDED.original_filename),
      original_file_size_bytes = COALESCE(photo_metadata_extractions.original_file_size_bytes, EXCLUDED.original_file_size_bytes),
      original_mime_type = COALESCE(photo_metadata_extractions.original_mime_type, EXCLUDED.original_mime_type),
      original_width = COALESCE(photo_metadata_extractions.original_width, EXCLUDED.original_width),
      original_height = COALESCE(photo_metadata_extractions.original_height, EXCLUDED.original_height),
      updated_at = NOW()
  `);
}

// A state a policy points to is that policy's, not an observation: only the
// policies service changes it.
const POLICY_STATE_REFUSAL = 'This is the state of a policy: change it through the policy';
async function isPolicyState(client, stateId) {
  const result = await client.query('SELECT 1 FROM policy WHERE state_id::text = $1 LIMIT 1', [String(stateId)]);
  return result.rows.length > 0;
}

// An existing_state link (entity_id = an action) marks the state as that
// action's existing state. It always comes with the ordinary action link, so
// the state shows on the action; add that link when it is missing.
function withActionLinks(links) {
  if (!Array.isArray(links)) return links;
  const missing = links
    .filter((l) => l.entity_type === 'existing_state')
    .filter((l) => !links.some((o) => o.entity_type === 'action' && String(o.entity_id) === String(l.entity_id)))
    .map((l) => ({ entity_type: 'action', entity_id: l.entity_id }));
  return [...links, ...missing];
}

// Returns an error message when an existing_state link does not point at an action.
async function existingStateLinkError(client, links) {
  const ids = (links || []).filter((l) => l.entity_type === 'existing_state').map((l) => String(l.entity_id));
  if (ids.length === 0) return null;
  const found = (await client.query('SELECT id::text AS id FROM actions WHERE id::text = ANY($1::text[])', [ids])).rows.map((r) => r.id);
  const notActions = ids.filter((id) => !found.includes(id));
  return notActions.length ? `existing_state links must point at an action: ${notActions.join(', ')}` : null;
}

async function createState(event, authContext, headers) {
  const body = JSON.parse(event.body || '{}');
  const { action, state_text, captured_at, photos = [], shared_with_partners } = body;
  const links = withActionLinks(body.links || []);
  const organizationId = authContext.organization_id;
  const userId = authContext.user_id;

  if (action === 'analyze_photo') {
    return await analyzePhoto(body, authContext, headers);
  }

  // Note: Validation is handled on frontend - observations can have text, photos, or metrics
  // Metrics are saved separately via snapshots endpoint after state creation

  const client = await getDbClient();
  
  try {
    const linkError = await existingStateLinkError(client, links);
    if (linkError) return errorResponse(400, linkError, headers);

    await client.query('BEGIN');

    const stateSql = `
      INSERT INTO states (
        organization_id,
        state_text,
        captured_by,
        captured_at
      ) VALUES (
        ${formatSqlValue(organizationId)},
        ${formatSqlValue(state_text)},
        ${formatSqlValue(userId)},
        ${formatSqlValue(captured_at || new Date().toISOString())}
      )
      RETURNING *
    `;
    
    const stateResult = await client.query(stateSql);
    const state = stateResult.rows[0];
    const insertedPhotos = [];

    if (photos.length > 0) {
      for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];
        const photoResult = await client.query(`
          INSERT INTO state_photos (
            state_id,
            photo_url,
            photo_description,
            photo_order
          ) VALUES (
            ${formatSqlValue(state.id)},
            ${formatSqlValue(photo.photo_url)},
            ${formatSqlValue(photo.photo_description)},
            ${formatSqlValue(photo.photo_order ?? i)}
          ) RETURNING id
        `);
        insertedPhotos.push({
          id: photoResult.rows[0].id,
          photo_url: photo.photo_url
        });

        // Best-effort: record client-captured metadata (File.lastModified,
        // capture method, original file info, device GPS) alongside whatever
        // EXIF cwf-image-compressor extracts asynchronously for this same
        // photo_url. Never let a failure here fail the observation save —
        // this is supplementary metadata, not required for a photo to exist.
        try {
          await writeClientCaptureMetadata(client, photo);
        } catch (metaErr) {
          console.error('[STATES] Failed to write client capture metadata:', photo.photo_url, metaErr.message);
        }
      }
    }

    if (links.length > 0) {
      for (const link of links) {
        await client.query(`
          INSERT INTO state_links (
            state_id,
            entity_type,
            entity_id
          ) VALUES (
            ${formatSqlValue(state.id)},
            ${formatSqlValue(link.entity_type)},
            ${formatSqlValue(link.entity_id)}
          )
        `);
      }
    }

    const hasActionLink = links.some(link => link.entity_type === 'action');
    const isNarrativeState = state_text === 'Shared narrative and impact overview for action';
    const canBeShared = !hasActionLink || isNarrativeState;
    const actualSharedWithPartners = canBeShared ? (shared_with_partners === true || shared_with_partners === 'true') : false;

    await handleSharingUpdate(client, state.id, actualSharedWithPartners, organizationId);

    await client.query('COMMIT');

    // An action starts at its first observation when it uses a tool (so the
    // tool shows as in use) or came from a Positive Sum option.
    const linkedActionIds = links.filter(link => link.entity_type === 'action').map(link => link.entity_id);
    if (linkedActionIds.length > 0) {
      try {
        await client.query(
          `UPDATE actions a SET status = 'in_progress', updated_at = NOW()
            WHERE a.id = ANY($1::uuid[]) AND a.status = 'not_started'
              AND (
                COALESCE(cardinality(a.required_tools), 0) > 0
                OR EXISTS (
                  SELECT 1 FROM state_links cl JOIN states c ON c.id = cl.state_id
                   WHERE cl.entity_type = 'action' AND cl.entity_id = a.id
                     AND c.state_text LIKE '{"type":"positive_sum.option_context"%'
                     AND c.state_text LIKE '%"option_id":"' || a.id::text || '"%'
                )
              )`,
          [linkedActionIds]
        );
      } catch (startErr) {
        console.error('[STATES] Failed to start action at first observation:', startErr.message);
      }
    }

    // Mark any existing daily time summaries as stale for this day (PHT timezone)
    try {
      const phtDate = new Date(state.captured_at || new Date()).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' });
      const staleResult = await client.query(`
        UPDATE states
        SET state_text = '[stale]' || state_text
        WHERE organization_id = '${escapeLiteral(organizationId)}'
          AND state_text LIKE '[summary:day]%'
          AND state_text LIKE '%"date":"${phtDate}"%'
          AND state_text NOT LIKE '[stale]%'
      `);
      if (staleResult.rowCount > 0) {
        console.log(`[STATES] Marked ${staleResult.rowCount} daily summary as stale for ${phtDate}`);
      }
    } catch (staleErr) {
      console.error('[STATES] Failed to mark daily summary as stale:', staleErr.message);
    }

    // Broadcast cache invalidation
    try {
      await broadcastInvalidation({
        entityType: 'state',
        entityId: state.id,
        mutationType: 'created',
        organizationId,
        excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
      });
    } catch (err) {
      console.error('Failed to broadcast cache invalidation:', err);
    }

    if (!(await isLearningRecord(client, state.id))) {
      try {
        const pClient = await getDbClient();
        await pClient.query('INSERT INTO pending_perspectives (state_id) VALUES ($1)', [state.id]);
        pClient.release();
        await sqs.send(new SendMessageCommand({
          QueueUrl: PERSPECTIVES_QUEUE_URL,
          MessageBody: JSON.stringify({ stateId: state.id, organizationId })
        }));
      } catch (pErr) {
        console.error('Failed to queue observation for perspectives:', pErr);
      }
    }

    // Explicitly await queueing to prevent AWS Lambda environment freeze
    try {
      await resolveAndQueueEmbedding(state.id, organizationId);
      console.log('Successfully queued state embedding for state', state.id);
    } catch (err) {
      console.error('Failed to queue state embedding:', err);
    }

    return await getState(state.id, authContext, headers);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function updateState(event, id, authContext, headers) {
  const body = JSON.parse(event.body || '{}');
  const { state_text, captured_at, photos, shared_with_partners } = body;
  const links = withActionLinks(body.links);
  const organizationId = authContext.organization_id;
  const userId = authContext.user_id;

  const client = await getDbClient();
  
  try {
    const { action, photo_id, requested_model } = body;

    // Handle custom photo reanalysis request
    if (action === 'reanalyze_photo' && photo_id) {
      console.log(`[Reanalyze] Triggering re-analysis for photo ${photo_id} using model ${requested_model}`);
      
      await client.query('BEGIN');
      
      // 1. Delete existing [photo_analysis] states linked to this photo
      const oldStatesRes = await client.query(`
        SELECT state_id FROM state_links 
        WHERE entity_type = 'state_photo' AND entity_id = $1
      `, [photo_id]);
      const oldStateIds = oldStatesRes.rows.map(r => r.state_id);
      
      if (oldStateIds.length > 0) {
        await client.query(`DELETE FROM state_links WHERE state_id = ANY($1)`, [oldStateIds]);
        await client.query(`DELETE FROM states WHERE id = ANY($1) AND state_text LIKE '[photo_analysis]%'`, [oldStateIds]);
      }
      
      // 2. Set requested_model on the state_photo
      await client.query(`
        UPDATE state_photos 
        SET requested_model = $1 
        WHERE id = $2
      `, [requested_model || 'us.anthropic.claude-sonnet-4-6', photo_id]);
      
      await client.query('COMMIT');

      // 3. Queue SQS perspective run
      if (!(await isLearningRecord(client, id))) {
        try {
          const pClient = await getDbClient();
          await pClient.query('INSERT INTO pending_perspectives (state_id) VALUES ($1)', [id]);
          pClient.release();

          await sqs.send(new SendMessageCommand({
            QueueUrl: PERSPECTIVES_QUEUE_URL,
            MessageBody: JSON.stringify({ stateId: id, organizationId })
          }));
          console.log('[Reanalyze] Queued perspective run successfully.');
        } catch (pErr) {
          console.error('[Reanalyze] Failed to queue perspectives:', pErr);
        }
      }
      
      return await getState(id, authContext, headers);
    }

    const linkError = await existingStateLinkError(client, links);
    if (linkError) return errorResponse(400, linkError, headers);

    await client.query('BEGIN');

    // Check permissions before update
    const permissionCheckSql = `
      SELECT captured_by, organization_id, state_text
      FROM states
      WHERE id = ${formatSqlValue(id)}::uuid
    `;
    const permissionResult = await client.query(permissionCheckSql);
    
    if (permissionResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return errorResponse(404, 'State not found', headers);
    }
    
    const state = permissionResult.rows[0];

    if (isPositiveSumRecord(state.state_text)) {
      await client.query('ROLLBACK');
      return errorResponse(403, 'This record cannot be edited here', headers);
    }
    if (await isPolicyState(client, id)) {
      await client.query('ROLLBACK');
      return errorResponse(403, POLICY_STATE_REFUSAL, headers);
    }
    
    // Check if user is creator or has admin permission
    const isCreator = state.captured_by === userId;
    const isAdmin = authContext.permissions?.includes('data:write:all');
    
    if (!isCreator && !isAdmin) {
      await client.query('ROLLBACK');
      return errorResponse(403, 'You do not have permission to edit this state', headers);
    }
    
    // Verify organization match
    if (state.organization_id !== organizationId) {
      await client.query('ROLLBACK');
      return errorResponse(403, 'State does not belong to your organization', headers);
    }

    // Note: Validation is handled on frontend - observations can have text, photos, or metrics
    // Metrics are saved separately via snapshots endpoint

    const updates = [];
    if (state_text !== undefined) updates.push(`state_text = ${formatSqlValue(state_text)}`);
    if (captured_at !== undefined) updates.push(`captured_at = ${formatSqlValue(captured_at)}`);
    
    if (updates.length > 0) {
      const sql = `
        UPDATE states
        SET ${updates.join(', ')}, updated_at = NOW()
        WHERE id = ${formatSqlValue(id)}::uuid AND organization_id = ${formatSqlValue(organizationId)}::uuid
        RETURNING *
      `;
      
      const result = await client.query(sql);
      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return errorResponse(404, 'State not found', headers);
      }
    }

    if (photos !== undefined) {
      // 1. Fetch existing photos for this state
      const existingPhotosRes = await client.query(`
        SELECT id, photo_url, photo_description, photo_order 
        FROM state_photos 
        WHERE state_id = ${formatSqlValue(id)}::uuid
      `);
      const existingPhotos = existingPhotosRes.rows;
      const existingUrls = existingPhotos.map(p => p.photo_url);
      
      const incomingUrls = photos.map(p => p.photo_url);
      
      // 2. Identify photos to delete (in existing but not in incoming)
      const toDelete = existingPhotos.filter(p => !incomingUrls.includes(p.photo_url));
      if (toDelete.length > 0) {
        const deleteIds = toDelete.map(p => p.id);
        await client.query(`
          DELETE FROM state_photos 
          WHERE id = ANY($1::uuid[])
        `, [deleteIds]);
      }
      
      // 3. Keep track of newly added photo records to trigger analysis
      const newlyAddedPhotos = [];
      
      // 4. Handle incoming photos: insert new ones, update existing ones
      for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];
        const existing = existingPhotos.find(p => p.photo_url === photo.photo_url);
        
        if (existing) {
          // Update order and description of existing photo
          await client.query(`
            UPDATE state_photos
            SET 
              photo_description = ${formatSqlValue(photo.photo_description)},
              photo_order = ${formatSqlValue(photo.photo_order ?? i)}
            WHERE id = $1
          `, [existing.id]);
        } else {
          // Insert new photo
          const photoResult = await client.query(`
            INSERT INTO state_photos (
              state_id,
              photo_url,
              photo_description,
              photo_order
            ) VALUES (
              ${formatSqlValue(id)},
              ${formatSqlValue(photo.photo_url)},
              ${formatSqlValue(photo.photo_description)},
              ${formatSqlValue(photo.photo_order ?? i)}
            ) RETURNING id
          `);
          newlyAddedPhotos.push({
            id: photoResult.rows[0].id,
            photo_url: photo.photo_url
          });

          // Same as createState: a genuinely new photo_url added during an
          // edit (e.g. via StatesInline's edit flow) still deserves its own
          // capture metadata — this isn't re-deriving anything for existing
          // photos, just covering the "insert new photo" branch above.
          try {
            await writeClientCaptureMetadata(client, photo);
          } catch (metaErr) {
            console.error('[STATES] Failed to write client capture metadata:', photo.photo_url, metaErr.message);
          }
        }
      }
      

    }

    if (links !== undefined) {
      await client.query(`DELETE FROM state_links WHERE state_id = ${formatSqlValue(id)}`);
      
      for (const link of links) {
        await client.query(`
          INSERT INTO state_links (
            state_id,
            entity_type,
            entity_id
          ) VALUES (
            ${formatSqlValue(id)},
            ${formatSqlValue(link.entity_type)},
            ${formatSqlValue(link.entity_id)}
          )
        `);
      }
    }

    if (shared_with_partners !== undefined) {
      let hasActionLink = false;
      if (links !== undefined) {
        hasActionLink = links.some(link => link.entity_type === 'action');
      } else {
        const linksRes = await client.query(`
          SELECT 1 FROM state_links 
          WHERE state_id = $1 AND entity_type = 'action'
          LIMIT 1
        `, [id]);
        hasActionLink = linksRes.rows.length > 0;
      }

      let isNarrativeState = false;
      if (state_text !== undefined) {
        isNarrativeState = state_text === 'Shared narrative and impact overview for action';
      } else {
        const stateRes = await client.query(`
          SELECT state_text FROM states WHERE id = $1
        `, [id]);
        isNarrativeState = stateRes.rows[0]?.state_text === 'Shared narrative and impact overview for action';
      }

      const canBeShared = !hasActionLink || isNarrativeState;
      const actualSharedWithPartners = canBeShared ? (shared_with_partners === true || shared_with_partners === 'true') : false;
      await handleSharingUpdate(client, id, actualSharedWithPartners, organizationId);
    }

    await client.query('COMMIT');

    // Broadcast cache invalidation
    try {
      await broadcastInvalidation({
        entityType: 'state',
        entityId: id,
        mutationType: 'updated',
        organizationId,
        excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
      });
    } catch (err) {
      console.error('Failed to broadcast cache invalidation:', err);
    }

    if (!(await isLearningRecord(client, id))) {
      try {
        const pClient = await getDbClient();
        await pClient.query('INSERT INTO pending_perspectives (state_id) VALUES ($1)', [id]);
        pClient.release();
        await sqs.send(new SendMessageCommand({
          QueueUrl: PERSPECTIVES_QUEUE_URL,
          MessageBody: JSON.stringify({ stateId: id, organizationId })
        }));
      } catch (pErr) {
        console.error('Failed to queue observation for perspectives:', pErr);
      }
    }

    // Explicitly await queueing to prevent AWS Lambda environment freeze
    try {
      await resolveAndQueueEmbedding(id, organizationId);
      console.log('Successfully queued state embedding for state', id);
    } catch (err) {
      console.error('Failed to queue state embedding:', err);
    }

    return await getState(id, authContext, headers);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function deleteState(id, authContext, headers) {
  const organizationId = authContext.organization_id;
  const client = await getDbClient();
  
  try {
    // Same rule as editing: its creator, or someone who may write all of the org's data.
    const existing = await client.query(
      'SELECT captured_by, state_text FROM states WHERE id = $1::uuid AND organization_id = $2::uuid',
      [id, organizationId]
    );
    if (existing.rows.length === 0) {
      return errorResponse(404, 'State not found', headers);
    }
    if (isPositiveSumRecord(existing.rows[0].state_text)) {
      return errorResponse(403, 'This record cannot be deleted here', headers);
    }
    if (await isPolicyState(client, id)) {
      return errorResponse(403, POLICY_STATE_REFUSAL, headers);
    }
    const isCreator = String(existing.rows[0].captured_by) === String(authContext.user_id);
    if (!isCreator && !authContext.permissions?.includes('data:write:all')) {
      return errorResponse(403, 'You do not have permission to delete this state', headers);
    }

    const sql = `
      DELETE FROM states
      WHERE id = ${formatSqlValue(id)}::uuid AND organization_id = ${formatSqlValue(organizationId)}::uuid
      RETURNING id
    `;
    
    const result = await client.query(sql);
    
    if (result.rows.length === 0) {
      return errorResponse(404, 'State not found', headers);
    }
    
    return successResponse({ message: 'State deleted', id }, headers);
  } finally {
    client.release();
  }
}

/**
 * Executes a multimodal vision description pass via AWS Bedrock Nova Lite
 * for the uploaded photos, linking the generated machine observations to standard photos and parameter registries.
 */
async function runPhotoAnalysis(dbClient, organizationId, insertedPhotos) {
  const warnings = [];
  try {
    const paramsResult = await dbClient.query(`
      SELECT id, model_id, system_prompt, inference_config 
      FROM photo_analysis_params 
      WHERE prompt_key = 'photo_analysis'
      LIMIT 1
    `);
    
    if (paramsResult.rows.length === 0) {
      console.warn('No active photo analysis parameters found for prompt key "photo_analysis"');
      return warnings;
    }
    
    const params = paramsResult.rows[0];
    const bedrockClient = new BedrockRuntimeClient({ region: 'us-west-2' });

    for (const photo of insertedPhotos) {
      try {
        console.log(`Downloading photo for photo analysis: ${photo.photo_url}`);
        const response = await fetch(photo.photo_url);
        if (!response.ok) {
          throw new Error(`HTTP fetch failed with status: ${response.status} ${response.statusText}`);
        }
        
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        const base64Data = buffer.toString('base64');
        
        let format = 'jpeg';
        if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
          format = 'png';
        } else if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) {
          format = 'webp';
        }
        let mediaType = format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg';

        const systemPrompt = params.system_prompt || 'Describe what you see objectively.';
        
        const payload = {
          messages: [
            {
              role: "user",
              content: [
                {
                  image: {
                    format: mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : 'jpeg',
                    source: {
                      bytes: base64Data
                    }
                  }
                },
                {
                  text: systemPrompt
                }
              ]
            }
          ],
          system: [
            {
              text: "You are a professional assistant analyzing farmer logs and observations."
            }
          ],
          inferenceConfig: {
            maxTokens: params.inference_config?.max_tokens || 1000,
            temperature: params.inference_config?.temperature || 0.1
          }
        };

        console.log(`Invoking Bedrock Nova Lite (${params.model_id})...`);
        const command = new InvokeModelCommand({
          modelId: params.model_id,
          body: JSON.stringify(payload),
          contentType: 'application/json',
          accept: 'application/json'
        });

        const bedrockResponse = await bedrockClient.send(command);
        const responseBody = JSON.parse(new TextDecoder().decode(bedrockResponse.body));
        
        const description = responseBody?.output?.message?.content?.[0]?.text;
        if (!description || !description.trim()) {
          throw new Error('Empty transcription returned from model');
        }

        console.log('Transcription retrieved successfully.');

        // Insert machine observations state
        const insertStateSql = `
          INSERT INTO states (organization_id, state_text, captured_by, captured_at)
          VALUES ($1, $2, 'system-nova-lite', NOW())
          RETURNING id
        `;
        const stateRes = await dbClient.query(insertStateSql, [
          organizationId,
          `[photo_analysis] ${description}`
        ]);
        const transStateId = stateRes.rows[0].id;

        // Establish Relational state_links
        await dbClient.query(`
          INSERT INTO state_links (state_id, entity_type, entity_id)
          VALUES ($1, 'state_photo', $2)
        `, [transStateId, photo.id]);

        await dbClient.query(`
          INSERT INTO state_links (state_id, entity_type, entity_id)
          VALUES ($1, 'photo_analysis_param', $2)
        `, [transStateId, params.id]);

        // Queue vector embeddings for this transcription state
        try {
          await resolveAndQueueEmbedding(transStateId, organizationId);
        } catch (queueErr) {
          console.error('Failed SQS queue for transcription state:', queueErr);
        }

      } catch (innerError) {
        console.error(`Error processing photo ${photo.photo_url}:`, innerError);
        warnings.push(`Photo analysis failed for S3 asset: ${innerError.message}`);
      }
    }
  } catch (outerError) {
    console.error('Failed to initialize Bedrock vision parameters or client:', outerError);
    warnings.push(`Bedrock model access failed: ${outerError.message}`);
  }
  return warnings;
}

async function analyzePhoto(body, authContext, headers) {
  const { photo_url, model_id = 'us.amazon.nova-lite-v1:0' } = body;
  if (!photo_url) {
    return errorResponse(400, 'photo_url is required', headers);
  }
  
  const client = await getDbClient();
  try {
    const paramsResult = await client.query(`
      SELECT system_prompt 
      FROM photo_analysis_params 
      WHERE prompt_key = 'photo_analysis'
      LIMIT 1
    `);
    
    let systemPrompt = "Describe the photo objectively in detail, and extract/transcribe any text, numbers, or GUIDs that are visible in the image.";
    if (paramsResult.rows.length > 0 && paramsResult.rows[0].system_prompt) {
      systemPrompt = paramsResult.rows[0].system_prompt;
    }
    
    systemPrompt += "\n\nCRITICAL: If there is any physical label, tag, QR code, or serial number in the photo, you MUST extract it exactly and place it at the very top of your response as: [GUID: <value>]. Example: [GUID: C-14].";
    
    console.log(`[AnalyzePhoto] Fetching photo from URL: ${photo_url}`);
    const fetchResponse = await fetch(photo_url);
    if (!fetchResponse.ok) {
      throw new Error(`Failed to fetch photo from URL: ${fetchResponse.status} ${fetchResponse.statusText}`);
    }
    
    const arrayBuffer = await fetchResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const base64Data = buffer.toString('base64');
    
    let format = 'jpeg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
      format = 'png';
    } else if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) {
      format = 'webp';
    }
    
    const bedrockClient = new BedrockRuntimeClient({ region: 'us-west-2' });
    
    const payload = {
      messages: [
        {
          role: "user",
          content: [
            {
              image: {
                format: format,
                source: {
                  bytes: base64Data
                }
              }
            },
            {
              text: "Please analyze this image, extract any GUID/tag, and write an objective description."
            }
          ]
        }
      ],
      system: [
        {
          text: systemPrompt
        }
      ],
      inferenceConfig: {
        maxTokens: 1000,
        temperature: 0.1
      }
    };
    
    console.log(`[AnalyzePhoto] Invoking Bedrock model ${model_id}...`);
    const command = new InvokeModelCommand({
      modelId: model_id,
      body: JSON.stringify(payload),
      contentType: 'application/json',
      accept: 'application/json'
    });
    
    const bedrockResponse = await bedrockClient.send(command);
    const responseBody = JSON.parse(new TextDecoder().decode(bedrockResponse.body));
    
    const description = responseBody?.output?.message?.content?.[0]?.text;
    if (!description || !description.trim()) {
      throw new Error('Empty response returned from model');
    }
    
    const guids = [];
    const guidRegex = /\[GUID:\s*([^\]]+)\]/i;
    const match = description.match(guidRegex);
    if (match && match[1]) {
      guids.push(match[1].trim());
    }
    
    const cleanDescription = description.replace(/\[GUID:\s*([^\]]+)\]/gi, '').trim();
    
    return successResponse({
      description: cleanDescription,
      extracted_guids: guids
    }, headers);
    
  } catch (error) {
    console.error('[AnalyzePhoto] Error during photo analysis:', error);
    return errorResponse(500, `Photo analysis failed: ${error.message}`, headers);
  } finally {
    client.release();
  }
}
