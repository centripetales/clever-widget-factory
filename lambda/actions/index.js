const { Client } = require('pg');
const { SQSClient, SendMessageCommand } = require('@aws-sdk/client-sqs');
const { getAuthorizerContext, buildOrganizationFilter, hasPermission } = require('/opt/nodejs/authorizerContext');
const { composeActionPolicySource } = require('/opt/nodejs/embedding-composition');
const { broadcastInvalidation } = require('/opt/nodejs/broadcastInvalidation');
const { handlePositiveSum, completeGoalsForOption } = require('./positiveSum');
const { isAgentEvent, handleAgentEvent } = require('./agentEvent');
const { handleReward, buildReward, withClient } = require('./reward');
const { completeAction } = require('./completeAction');
const { isUuid, deleteAction } = require('./deleteAction');
const { handleTransactionAction, handleOrganizations, transactionForAction } = require('./transaction');
const { handleCheckout } = require('./checkout');

const sqs = new SQSClient({ region: 'us-west-2' });
const EMBEDDINGS_QUEUE_URL = 'https://sqs.us-west-2.amazonaws.com/131745734428/cwf-embeddings-queue';

// Database configuration
// SECURITY: Password must be provided via environment variable
if (!process.env.DB_PASSWORD) {
  throw new Error('DB_PASSWORD environment variable is required');
}

const dbConfig = {
  host: process.env.DB_HOST || 'cwf-dev-postgres.ctmma86ykgeb.us-west-2.rds.amazonaws.com',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'postgres',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  ssl: {
    rejectUnauthorized: false
  }
};

// The authenticated user's id, or an error — never a placeholder id, which
// would be written to the database as if it were a real user.
function requireCognitoUserId(authContext) {
  if (!authContext.cognito_user_id) {
    throw new Error('Authenticated user id is required');
  }
  return authContext.cognito_user_id;
}

// Helper to execute SQL and return JSON
async function queryJSON(sql) {
  const client = new Client(dbConfig);
  try {
    await client.connect();
    const result = await client.query(sql);
    return result.rows;
  } finally {
    await client.end();
  }
}

// Actions made from a transaction are reached only via the transaction, so
// they stay out of action lists (docs/design/POSITIVE_SUM.md §2.6).
const NOT_FROM_TRANSACTION = `(NOT EXISTS (SELECT 1 FROM financial_records fr WHERE fr.action_id = a.id) AND NOT EXISTS (
  SELECT 1 FROM state_links tl JOIN states ts ON ts.id = tl.state_id
  WHERE tl.entity_type = 'action' AND tl.entity_id = a.id
    AND ts.state_text LIKE '{"type":"positive_sum.transaction_context"%'
))`;

// Positive Sum helpers shared by the web routes and the Maxwell action group.
function queueActionEmbedding(action) {
  const embeddingSource = composeActionPolicySource(action);
  if (!embeddingSource || !embeddingSource.trim()) return;
  sqs.send(new SendMessageCommand({
    QueueUrl: EMBEDDINGS_QUEUE_URL,
    MessageBody: JSON.stringify({
      entity_type: 'action_policy',
      entity_id: action.id,
      embedding_source: embeddingSource,
      organization_id: action.organization_id
    })
  })).catch(error => console.error('Failed to queue action_policy embedding:', error));
}

function notifyActionChanged(action, event) {
  return broadcastInvalidation({
    entityType: 'action',
    entityId: action.id,
    mutationType: 'updated',
    organizationId: action.organization_id,
    excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
  }).catch(err => console.error('[ACTIONS] Broadcast failed:', err.message));
}

exports.handler = async (event) => {
  console.log('Event:', JSON.stringify(event, null, 2));

  // Maxwell action group "PositiveSum" (no API Gateway authorizer on these)
  if (isAgentEvent(event)) {
    return handleAgentEvent(event, {
      dbConfig,
      queueEmbedding: queueActionEmbedding,
      notify: action => notifyActionChanged(action, event),
    });
  }
  
  // Async rewards rebuild, started by POST /actions/{id}/reward
  if (event.rewardBuild) {
    await buildReward({ ...event.rewardBuild, dbConfig, loadTransaction: transactionForAction });
    return { ok: true };
  }

  const { httpMethod, path, queryStringParameters } = event;
  const authContext = getAuthorizerContext(event);
  const organizationId = authContext.organization_id || (authContext.accessible_organization_ids || [])[0];
  const accessibleOrgIds = authContext.accessible_organization_ids || [];
  // Full accessible org IDs before X-Organization-Id narrows them (for cross-org shared queries)
  const allAccessibleOrgIds = JSON.parse(event.requestContext?.authorizer?.accessible_organization_ids || '[]');
  
  if (accessibleOrgIds.length === 0) {
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      },
      body: JSON.stringify({ error: 'Organization access context not available' })
    };
  }
  
  try {
    // CORS headers
    const headers = {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Organization-Id,X-Connection-Id',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
    };

    // Handle preflight requests for all paths
    if (httpMethod === 'OPTIONS') {
      return {
        statusCode: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Organization-Id,X-Connection-Id',
          'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS'
        },
        body: ''
      };
    }

    // The action behind a transaction (rewards from an expense), and the
    // organizations people can name as the other party in one
    const transactionRoute = path.match(/\/financial-records\/([0-9a-f-]{36})\/action(\/draft)?$/);
    const organizationsRoute = path.endsWith('/positive-sum/organizations');
    if ((transactionRoute || organizationsRoute) && (httpMethod === 'GET' || httpMethod === 'POST')) {
      try {
        const body = JSON.parse(event.body || '{}');
        const orgIds = allAccessibleOrgIds.length ? allAccessibleOrgIds : accessibleOrgIds;
        const auth = {
          userId: requireCognitoUserId(authContext),
          accessibleOrgIds: orgIds,
          canReadOrgData: hasPermission(authContext, 'data:read:all') || hasPermission(authContext, 'data:read:org'),
          isSuperAdmin: hasPermission(authContext, 'data:read:all'),
        };
        const { statusCode, data } = organizationsRoute
          ? await handleOrganizations({ httpMethod, name: httpMethod === 'GET' ? queryStringParameters?.name : body.name, auth, dbConfig, seedMember: body.seed_member !== false })
          : await handleTransactionAction({ httpMethod, recordId: transactionRoute[1], isDraft: !!transactionRoute[2], body, auth, dbConfig });
        // A new action from a transaction gets its rewards built straight away;
        // the action is saved either way, and the person can rebuild.
        if (transactionRoute && statusCode === 201) {
          await handleReward({ httpMethod: 'POST', actionId: data.action_id, userId: auth.userId, accessibleOrgIds: orgIds, dbConfig })
            .catch(error => console.error('[TRANSACTION] rewards build not started:', error.message));
        }
        return { statusCode, headers, body: JSON.stringify({ data }) };
      } catch (error) {
        if (error.statusCode) {
          return { statusCode: error.statusCode, headers, body: JSON.stringify({ error: error.message }) };
        }
        throw error;
      }
    }

    // Store checkout with points
    if (/\/positive-sum\/(checkout|purchases)(\/|$)/.test(path)) {
      try {
        const { statusCode, data } = await handleCheckout({
          httpMethod, path, dbConfig,
          body: JSON.parse(event.body || '{}'),
          userId: requireCognitoUserId(authContext),
          memberOrgIds: (authContext.organization_memberships || []).map(m => m.organization_id),
        });
        return { statusCode, headers, body: JSON.stringify({ data }) };
      } catch (error) {
        if (error.statusCode) {
          return { statusCode: error.statusCode, headers, body: JSON.stringify({ error: error.message }) };
        }
        throw error;
      }
    }

    // Positive Sum: goals, policies, options, approvals, opportunities
    if (path.includes('/positive-sum/')) {
      try {
        const { statusCode, data } = await handlePositiveSum({
          event, authContext, dbConfig,
          queueEmbedding: queueActionEmbedding,
          notify: action => notifyActionChanged(action, event),
        });
        return { statusCode, headers, body: JSON.stringify({ data }) };
      } catch (error) {
        if (error.statusCode) {
          return { statusCode: error.statusCode, headers, body: JSON.stringify({ error: error.message }) };
        }
        throw error;
      }
    }

    // Rewards of an action: GET the latest, POST to rebuild from its observations
    const rewardRoute = path.match(/\/actions\/([0-9a-f-]{36})\/reward$/);
    if (rewardRoute && (httpMethod === 'GET' || httpMethod === 'POST')) {
      try {
        const { statusCode, data } = await handleReward({
          httpMethod,
          body: JSON.parse(event.body || '{}'),
          actionId: rewardRoute[1],
          userId: requireCognitoUserId(authContext),
          accessibleOrgIds: allAccessibleOrgIds.length ? allAccessibleOrgIds : accessibleOrgIds,
          dbConfig,
        });
        return { statusCode, headers, body: JSON.stringify({ data }) };
      } catch (error) {
        if (error.statusCode) {
          return { statusCode: error.statusCode, headers, body: JSON.stringify({ error: error.message }) };
        }
        throw error;
      }
    }

    // My actions endpoint - filter by Cognito user ID
    if (httpMethod === 'GET' && path.includes('/my-actions')) {
      const { cognitoUserId } = queryStringParameters || {};
      if (!cognitoUserId) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: 'cognitoUserId parameter required' })
        };
      }

      const sql = `SELECT json_agg(row_to_json(t)) FROM (
        SELECT 
          a.*,
          om.full_name as assigned_to_name,
          CASE WHEN (
            EXISTS (SELECT 1 FROM analysis_contexts WHERE context_id = a.id AND context_service = 'action_score')
            OR EXISTS (SELECT 1 FROM action_scores WHERE action_id = a.id)
          ) THEN true ELSE false END as has_score,
          CASE WHEN updates.action_id IS NOT NULL THEN true ELSE false END as has_implementation_updates,
          COALESCE(
            (
              SELECT EXISTS(
                SELECT 1 FROM states s
                JOIN state_links sl ON s.id = sl.state_id
                JOIN state_risk_profiles srp ON s.id = srp.state_id
                WHERE sl.entity_type = 'action'
                  AND sl.entity_id = a.id
                  AND s.state_text = 'Shared narrative and impact overview for action'
                  AND srp.aggregate_risk = 0.0
              )
            ),
            false
          ) as shared_with_partners
        FROM actions a
        LEFT JOIN organization_members om ON a.assigned_to = om.user_id
        LEFT JOIN (
          SELECT DISTINCT entity_id as action_id
          FROM state_links
          WHERE entity_type = 'action'
        ) updates ON a.id = updates.action_id
        WHERE om.cognito_user_id = '${cognitoUserId}'
          AND ${NOT_FROM_TRANSACTION}
        ORDER BY a.created_at DESC
      ) t;`;
      
      const result = await queryJSON(sql);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: result?.[0]?.json_agg || [] })
      };
    }

    // Action implementation updates endpoint (now using states table)
    if (httpMethod === 'GET' && path.endsWith('/action_implementation_updates')) {
      const { action_id, limit = 50 } = queryStringParameters || {};
      
      if (!action_id) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ error: 'action_id parameter required' })
        };
      }
      
      const sql = `SELECT json_agg(row_to_json(t)) FROM (
        SELECT 
          s.id,
          sl.entity_id as action_id,
          COALESCE(
            s.state_text,
            (
              SELECT string_agg(sp.photo_description, E'\\n' ORDER BY sp.photo_order)
              FROM state_photos sp
              WHERE sp.state_id = s.id AND sp.photo_description IS NOT NULL AND sp.photo_description != ''
            ),
            ''
          ) as update_text,
          s.captured_by as updated_by,
          s.created_at,
          s.updated_at
        FROM states s
        JOIN state_links sl ON s.id = sl.state_id
        WHERE sl.entity_type = 'action'
          AND sl.entity_id = '${action_id}'
        ORDER BY s.created_at DESC 
        LIMIT ${limit}
      ) t;`;
      
      const result = await queryJSON(sql);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: result?.[0]?.json_agg || [] })
      };
    }

    // DELETE action
    if (httpMethod === 'DELETE' && path.includes('/actions/')) {
      const actionId = path.split('/actions/')[1];
      if (!isUuid(actionId)) {
        return { statusCode: 400, headers, body: JSON.stringify({ error: 'Invalid action id' }) };
      }
      const orgFilter = buildOrganizationFilter(authContext, 'actions');

      const deletedId = await withClient(dbConfig, client => deleteAction(client, actionId, orgFilter.condition));
      if (!deletedId) {
        return { statusCode: 404, headers, body: JSON.stringify({ error: 'Action not found' }) };
      }

      // Broadcast cache invalidation to WebSocket clients
      try {
        await broadcastInvalidation({
          entityType: 'action',
          entityId: actionId,
          mutationType: 'deleted',
          organizationId,
          excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
        });
      } catch (err) {
        console.error('[ACTIONS] Broadcast failed:', err.message);
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: { id: deletedId } })
      };
    }

    // POST/PUT toggle shared status of action (set state risk profile to 0.0)
    if ((httpMethod === 'POST' || httpMethod === 'PUT') && path.includes('/actions/') && path.endsWith('/toggle_shared_with_partners')) {
      const actionId = path.split('/actions/')[1].split('/')[0];
      const body = JSON.parse(event.body || '{}');
      const { shared_with_partners } = body;
      
      const targetRisk = shared_with_partners ? '0.0' : '0.8';

      // 1. Find or create a state for this action to represent the narrative
      const findStateSql = `
        SELECT s.id 
        FROM states s
        JOIN state_links sl ON s.id = sl.state_id
        WHERE sl.entity_type = 'action' AND sl.entity_id = '${actionId}'
        LIMIT 1
      `;
      const states = await queryJSON(findStateSql);
      
      let stateId;
      if (states && states.length > 0) {
        stateId = states[0].id;
      } else {
        // Create a new default operational/story state for this action
        stateId = require('crypto').randomUUID();
        const createStateSql = `
          INSERT INTO states (id, organization_id, state_text, captured_by, captured_at)
          VALUES ('${stateId}', '${organizationId}', 'Shared narrative and impact overview for action', '${requireCognitoUserId(authContext)}', NOW())
        `;
        await queryJSON(createStateSql);
        
        const createLinkSql = `
          INSERT INTO state_links (id, state_id, entity_type, entity_id)
          VALUES (gen_random_uuid(), '${stateId}', 'action', '${actionId}')
        `;
        await queryJSON(createLinkSql);
      }

      // 2. Insert or update the narrative's risk profile to targetRisk (0.0 for shared/public, 0.8 for private)
      const saveRiskSql = `
        INSERT INTO state_risk_profiles (state_id, aggregate_risk)
        VALUES ('${stateId}', ${targetRisk})
        ON CONFLICT (state_id) 
        DO UPDATE SET aggregate_risk = ${targetRisk}, updated_at = NOW()
        RETURNING *
      `;
      const riskProfile = await queryJSON(saveRiskSql);

      // 3. For any photos attached to this action, update their risk to 0.0 (if shared) or 0.8 (if private)
      const getPhotosSql = `
        SELECT photo_url FROM state_photos WHERE state_id = '${stateId}'
      `;
      const photos = await queryJSON(getPhotosSql);
      if (photos && photos.length > 0) {
        for (const p of photos) {
          const savePhotoRiskSql = `
            INSERT INTO photo_metadata_extractions (photo_url, aggregate_risk)
            VALUES ('${p.photo_url}', ${targetRisk})
            ON CONFLICT (photo_url)
            DO UPDATE SET aggregate_risk = ${targetRisk}, updated_at = NOW()
          `;
          await queryJSON(savePhotoRiskSql);
        }
      }

      // 4. Trigger RSP Worker via Outbox pattern if sharing is enabled
      if (shared_with_partners) {
        const idempotencyKey = require('crypto').createHash('sha256').update(stateId + '-' + Date.now()).digest('hex');
        const insertOutboxSql = `
          INSERT INTO rsp_outbox (state_id, idempotency_key, status, triggered_at)
          VALUES ('${stateId}', '${idempotencyKey}', 'PENDING', NOW())
          ON CONFLICT (idempotency_key) DO NOTHING
        `;
        await queryJSON(insertOutboxSql);
      }

      // Broadcast cache invalidation
      try {
        await broadcastInvalidation({
          entityType: 'action',
          entityId: actionId,
          mutationType: 'updated',
          organizationId,
          excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
        });
      } catch (err) {
        console.error('[ACTIONS] Broadcast failed:', err.message);
      }

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, shared_with_partners, riskProfile: riskProfile[0] })
      };
    }

    // PUT action by ID (update via path parameter)
    if (httpMethod === 'PUT' && path.includes('/actions/') && !path.endsWith('/toggle_shared_with_partners') && !path.endsWith('/toggle_public')) {
      const actionId = path.split('/actions/')[1].split('/')[0]; // Extract ID, handle trailing slashes
      const body = JSON.parse(event.body || '{}');
      const { created_by, updated_by, updated_at, completed_at, is_exploration, exploration_code, shared_with_partners, ...actionData } = body;
      
      // Identity comes from the authenticated session only; a client-sent
      // created_by/updated_by (destructured out above) is ignored.
      const userId = authContext.cognito_user_id;
      if (!userId) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: 'Authenticated user id is required to update an action' }) };
      }
      const orgId = accessibleOrgIds[0];
      
      // Get current action state before update
      const orgFilter = buildOrganizationFilter(authContext, 'actions');
      const currentActionSql = `SELECT * FROM actions WHERE id = '${actionId}' ${orgFilter.condition ? 'AND ' + orgFilter.condition : ''}`;
      const currentActionResult = await queryJSON(currentActionSql);
      
      if (!currentActionResult || currentActionResult.length === 0) {
        return {
          statusCode: 404,
          headers,
          body: JSON.stringify({ error: 'Action not found' })
        };
      }
      
      const currentAction = currentActionResult[0];
      
      // Execute dynamic sharing updates if shared_with_partners is specified
      if (shared_with_partners !== undefined) {
        const targetRisk = shared_with_partners ? '0.0' : '0.8';

        // 1. Find or create a state for this action to represent the narrative
        const findStateSql = `
          SELECT s.id 
          FROM states s
          JOIN state_links sl ON s.id = sl.state_id
          WHERE sl.entity_type = 'action' 
            AND sl.entity_id = '${actionId}'
            AND s.state_text = 'Shared narrative and impact overview for action'
          LIMIT 1
        `;
        const states = await queryJSON(findStateSql);
        
        let stateId;
        if (states && states.length > 0) {
          stateId = states[0].id;
        } else {
          // Create a new default operational/story state for this action so it can be shared
          stateId = require('crypto').randomUUID();
          const createStateSql = `
            INSERT INTO states (id, organization_id, state_text, captured_by, captured_at)
            VALUES ('${stateId}', '${orgId || organizationId}', 'Shared narrative and impact overview for action', '${requireCognitoUserId(authContext)}', NOW())
          `;
          await queryJSON(createStateSql);
          
          const createLinkSql = `
            INSERT INTO state_links (id, state_id, entity_type, entity_id)
            VALUES (gen_random_uuid(), '${stateId}', 'action', '${actionId}')
          `;
          await queryJSON(createLinkSql);
        }

        // 2. Insert or update the narrative's risk profile to targetRisk
        const saveRiskSql = `
          INSERT INTO state_risk_profiles (state_id, aggregate_risk)
          VALUES ('${stateId}', ${targetRisk})
          ON CONFLICT (state_id) 
          DO UPDATE SET aggregate_risk = ${targetRisk}, updated_at = NOW()
        `;
        await queryJSON(saveRiskSql);

        // 3. For any photos attached to this action, update their risk to targetRisk
        const getPhotosSql = `
          SELECT photo_url FROM state_photos WHERE state_id = '${stateId}'
        `;
        const photos = await queryJSON(getPhotosSql);
        if (photos && photos.length > 0) {
          for (const p of photos) {
            const savePhotoRiskSql = `
              INSERT INTO photo_metadata_extractions (photo_url, aggregate_risk)
              VALUES ('${p.photo_url}', ${targetRisk})
              ON CONFLICT (photo_url)
              DO UPDATE SET aggregate_risk = ${targetRisk}, updated_at = NOW()
            `;
            await queryJSON(savePhotoRiskSql);
          }
        }

        // 4. Trigger RSP Worker via Outbox pattern if sharing is enabled
        if (shared_with_partners) {
          const idempotencyKey = require('crypto').createHash('sha256').update(stateId + '-' + Date.now()).digest('hex');
          const insertOutboxSql = `
            INSERT INTO rsp_outbox (state_id, idempotency_key, status, triggered_at)
            VALUES ('${stateId}', '${idempotencyKey}', 'PENDING', NOW())
            ON CONFLICT (idempotency_key) DO NOTHING
          `;
          await queryJSON(insertOutboxSql);
        }
      }

      const updates = [];
      for (const [key, val] of Object.entries(actionData)) {
        if (val === undefined) continue;
        if (val === null) updates.push(`${key} = NULL`);
        else if (typeof val === 'string') updates.push(`${key} = '${val.replace(/'/g, "''")}'`);
        else if (typeof val === 'boolean') updates.push(`${key} = ${val}`);
        else if (Array.isArray(val)) {
          if (key === 'participants') {
            updates.push(`${key} = ARRAY[${val.map(v => `'${v}'`).join(',')}]::uuid[]`);
          } else if (key === 'required_tools' || key === 'attachments') {
            if (val.length === 0) {
              updates.push(`${key} = ARRAY[]::text[]`);
            } else {
              updates.push(`${key} = ARRAY[${val.map(v => `'${v.replace(/'/g, "''")}'`).join(',')}]::text[]`);
            }
          } else {
            updates.push(`${key} = '${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`);
          }
        } else if (typeof val === 'object') updates.push(`${key} = '${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`);
        else updates.push(`${key} = ${val}`);
      }
      
      // Handle is_exploration flag
      if (is_exploration !== undefined) {
        updates.push(`is_exploration = ${is_exploration}`);
      }
      
      let updatedAction = currentAction;
      let result = [];
      
      if (updates.length > 0) {
        updates.push(`updated_by = '${userId}'`);
        if (completed_at) updates.push(`completed_at = '${completed_at}'`);
        
        const set = `${updates.join(', ')}, updated_at = NOW()`;
        const where = `id = '${actionId}' ${orgFilter.condition ? 'AND ' + orgFilter.condition : ''}`;
        if (actionData.status === 'completed' && currentAction.status !== 'completed') {
          // Completing uses up the required stock in the same transaction.
          let completion;
          try {
            completion = await withClient(dbConfig, client => completeAction(client, {
              set, where,
              requiredStock: actionData.required_stock !== undefined ? actionData.required_stock : currentAction.required_stock,
              userId,
              actionTitle: actionData.title || currentAction.title || 'Unknown Action',
            }));
          } catch (err) {
            if (err.statusCode === 400) return { statusCode: 400, headers, body: JSON.stringify({ error: err.message }) };
            throw err;
          }
          result = completion.rows;
          for (const partId of completion.partIds) {
            try {
              await broadcastInvalidation({ entityType: 'part', entityId: partId, mutationType: 'updated', organizationId, excludeConnectionId: null });
            } catch (err) {
              console.error('[ACTIONS] Part broadcast failed:', err.message);
            }
          }
        } else {
          result = await queryJSON(`UPDATE actions SET ${set} WHERE ${where} RETURNING *`);
        }
      }

      // Completing an option's action completes the goals it served.
      if (actionData.status === 'completed' && currentAction.status !== 'completed') {
        try {
          await completeGoalsForOption(dbConfig, actionId, currentAction.organization_id);
        } catch (err) {
          console.error('[POSITIVE SUM] Failed to complete goals for option:', err.message);
        }
      }
      
      // Queue embedding generation if title or policy changed — those are the
      // only two fields action_policy is composed from (see
      // docs/specs/azolla-impact-power-model.md — "states as action context").
      // Fire-and-forget pattern to avoid blocking the response.
      if (result && result.length > 0) {
        const updatedAction = result[0];
        // policy_text/summary_policy_text are the exploration flow's logical
        // aliases for the same `policy` column (src/types/actions.ts) — a
        // policy edit can arrive under any of the three names depending on
        // which UI sent it.
        const embeddingRelevantFields = ['title', 'policy', 'policy_text', 'summary_policy_text'];
        const hasEmbeddingUpdate = embeddingRelevantFields.some(field => actionData[field] !== undefined);

        if (hasEmbeddingUpdate) {
          const embeddingSource = composeActionPolicySource(updatedAction);
          if (embeddingSource && embeddingSource.trim()) {
            sqs.send(new SendMessageCommand({
              QueueUrl: EMBEDDINGS_QUEUE_URL,
              MessageBody: JSON.stringify({
                entity_type: 'action_policy',
                entity_id: updatedAction.id,
                embedding_source: embeddingSource,
                organization_id: updatedAction.organization_id
              })
            }))
            .then(() => console.log('Queued action_policy embedding for action', updatedAction.id))
            .catch(error => console.error('Failed to queue action_policy embedding:', error));
          }
        }
      }

      // Handle exploration record if is_exploration is true
      // Note: Exploration records are created/updated via separate API endpoint
      // This prevents database constraint violations during action updates
      
      // Broadcast cache invalidation to WebSocket clients
      try {
        await broadcastInvalidation({
          entityType: 'action',
          entityId: actionId,
          mutationType: 'updated',
          organizationId,
          excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
        });
      } catch (err) {
        console.error('[ACTIONS] Broadcast failed:', err.message);
      }

      return { 
        statusCode: 200, 
        headers, 
        body: JSON.stringify({ 
          data: result && result.length > 0 ? result[0] : updatedAction
        }) 
      };
    }

    // POST/PUT action (create/update)
    if ((httpMethod === 'POST' || httpMethod === 'PUT') && path.endsWith('/actions')) {
      const body = JSON.parse(event.body || '{}');
      const { id, created_by, updated_by, updated_at, completed_at, is_exploration, exploration_code, shared_with_partners, ...actionData } = body;
      
      // Identity comes from the authenticated session only; a client-sent
      // created_by/updated_by (destructured out above) is ignored.
      const userId = authContext.cognito_user_id;
      if (!userId) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: 'Authenticated user id is required to create or update an action' }) };
      }
      const orgId = accessibleOrgIds[0] || organizationId;
      
      // Helper function to handle companion state and risk assessments
      const handleSharingUpdate = async (targetActionId, isShared) => {
        const targetRisk = isShared ? '0.0' : '0.8';

        // Find or create narrative state
        const findStateSql = `
          SELECT s.id 
          FROM states s
          JOIN state_links sl ON s.id = sl.state_id
          WHERE sl.entity_type = 'action' 
            AND sl.entity_id = '${targetActionId}'
            AND s.state_text = 'Shared narrative and impact overview for action'
          LIMIT 1
        `;
        const states = await queryJSON(findStateSql);
        
        let stateId;
        if (states && states.length > 0) {
          stateId = states[0].id;
        } else {
          stateId = require('crypto').randomUUID();
          const createStateSql = `
            INSERT INTO states (id, organization_id, state_text, captured_by, captured_at)
            VALUES ('${stateId}', '${orgId}', 'Shared narrative and impact overview for action', '${requireCognitoUserId(authContext)}', NOW())
          `;
          await queryJSON(createStateSql);
          
          const createLinkSql = `
            INSERT INTO state_links (id, state_id, entity_type, entity_id)
            VALUES (gen_random_uuid(), '${stateId}', 'action', '${targetActionId}')
          `;
          await queryJSON(createLinkSql);
        }

        // Insert or update narrative's risk profile
        const saveRiskSql = `
          INSERT INTO state_risk_profiles (state_id, aggregate_risk)
          VALUES ('${stateId}', ${targetRisk})
          ON CONFLICT (state_id) 
          DO UPDATE SET aggregate_risk = ${targetRisk}, updated_at = NOW()
        `;
        await queryJSON(saveRiskSql);

        // Update photo risk profiles
        const getPhotosSql = `
          SELECT photo_url FROM state_photos WHERE state_id = '${stateId}'
        `;
        const photos = await queryJSON(getPhotosSql);
        if (photos && photos.length > 0) {
          for (const p of photos) {
            const savePhotoRiskSql = `
              INSERT INTO photo_metadata_extractions (photo_url, aggregate_risk)
              VALUES ('${p.photo_url}', ${targetRisk})
              ON CONFLICT (photo_url)
              DO UPDATE SET aggregate_risk = ${targetRisk}, updated_at = NOW()
            `;
            await queryJSON(savePhotoRiskSql);
          }
        }

        // 4. Trigger RSP Worker via Outbox pattern if sharing is enabled
        if (isShared) {
          const idempotencyKey = require('crypto').createHash('sha256').update(stateId + '-' + Date.now()).digest('hex');
          const insertOutboxSql = `
            INSERT INTO rsp_outbox (state_id, idempotency_key, status, triggered_at)
            VALUES ('${stateId}', '${idempotencyKey}', 'PENDING', NOW())
            ON CONFLICT (idempotency_key) DO NOTHING
          `;
          await queryJSON(insertOutboxSql);
        }
      };

      if (id) {
        // Execute companion sharing updates if shared_with_partners is specified
        if (shared_with_partners !== undefined) {
          await handleSharingUpdate(id, shared_with_partners);
        }
        // Update
        const updates = [];
        for (const [key, val] of Object.entries(actionData)) {
          if (val === undefined) continue;
          if (val === null) updates.push(`${key} = NULL`);
          else if (typeof val === 'string') updates.push(`${key} = '${val.replace(/'/g, "''")}'`);
          else if (typeof val === 'boolean') updates.push(`${key} = ${val}`);
          else if (Array.isArray(val)) {
            if (key === 'participants') {
              updates.push(`${key} = ARRAY[${val.map(v => `'${v}'`).join(',')}]::uuid[]`);
            } else if (key === 'required_tools' || key === 'attachments') {
              updates.push(`${key} = ARRAY[${val.map(v => `'${v.replace(/'/g, "''")}'`).join(',')}]::text[]`);
            } else {
              updates.push(`${key} = '${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`);
            }
          } else if (typeof val === 'object') updates.push(`${key} = '${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`);
          else updates.push(`${key} = ${val}`);
        }
        
        // Handle is_exploration flag
        if (is_exploration !== undefined) {
          updates.push(`is_exploration = ${is_exploration}`);
        }
        
        updates.push(`updated_by = '${userId}'`);
        if (completed_at) updates.push(`completed_at = '${completed_at}'`);
        
        const sql = `UPDATE actions SET ${updates.join(', ')}, updated_at = NOW() WHERE id = '${id}' RETURNING *`;
        const result = await queryJSON(sql);
        
        // Broadcast cache invalidation to WebSocket clients
        try {
          await broadcastInvalidation({
            entityType: 'action',
            entityId: id,
            mutationType: 'updated',
            organizationId,
            excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
          });
        } catch (err) {
          console.error('[ACTIONS] Broadcast failed:', err.message);
        }

        return { statusCode: 200, headers, body: JSON.stringify({ data: result[0] }) };
      } else {
        // Create
        const uuid = require('crypto').randomUUID();
        const orgId = accessibleOrgIds[0]; // Use first accessible org
        const fields = ['id', 'created_by', 'updated_by', 'organization_id', ...Object.keys(actionData)];
        const values = [`'${uuid}'`, `'${userId}'`, `'${userId}'`, `'${orgId}'`];
        
        for (const [key, val] of Object.entries(actionData)) {
          if (val === null) {
            values.push('NULL');
          } else if (typeof val === 'string') {
            values.push(`'${val.replace(/'/g, "''")}'`);
          } else if (typeof val === 'boolean') {
            values.push(val);
          } else if (Array.isArray(val)) {
            if (key === 'participants') {
              values.push(`ARRAY[${val.map(v => `'${v}'`).join(',')}]::uuid[]`);
            } else if (key === 'required_tools' || key === 'attachments') {
              if (val.length === 0) {
                values.push(`ARRAY[]::text[]`);
              } else {
                values.push(`ARRAY[${val.map(v => `'${v.replace(/'/g, "''")}'`).join(',')}]::text[]`);
              }
            } else {
              values.push(`'${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`);
            }
          } else if (typeof val === 'object') {
            values.push(`'${JSON.stringify(val).replace(/'/g, "''")}'::jsonb`);
          } else {
            values.push(val);
          }
        }
        
        // Handle is_exploration flag
        if (is_exploration !== undefined) {
          fields.push('is_exploration');
          values.push(is_exploration);
        }

        // completed_at is destructured off actionData above (same as the
        // update branch does), so it has to be re-added explicitly here too
        // — otherwise a caller creating an already-completed action (e.g.
        // ExperiencePage's new-action flow) silently gets NULL back.
        if (completed_at) {
          fields.push('completed_at');
          values.push(`'${completed_at}'`);
        }

        const sql = `INSERT INTO actions (${fields.join(', ')}, created_at, updated_at) VALUES (${values.join(', ')}, NOW(), NOW()) RETURNING *`;
        const result = await queryJSON(sql);
        const newAction = result[0];
        
        // Execute companion sharing updates if shared_with_partners is specified
        if (shared_with_partners !== undefined) {
          await handleSharingUpdate(newAction.id, shared_with_partners);
        }
        
        // Queue embedding generation for the new action (fire-and-forget)
        const embeddingSource = composeActionPolicySource(newAction);
        if (embeddingSource && embeddingSource.trim()) {
          sqs.send(new SendMessageCommand({
            QueueUrl: EMBEDDINGS_QUEUE_URL,
            MessageBody: JSON.stringify({
              entity_type: 'action_policy',
              entity_id: newAction.id,
              embedding_source: embeddingSource,
              organization_id: orgId
            })
          }))
          .then(() => console.log('Queued embedding generation for action', newAction.id))
          .catch(error => console.error('Failed to queue embedding:', error));
        }
        
        // Broadcast cache invalidation to WebSocket clients
        try {
          await broadcastInvalidation({
            entityType: 'action',
            entityId: newAction.id,
            mutationType: 'created',
            organizationId,
            excludeConnectionId: event.headers?.['x-connection-id'] || event.headers?.['X-Connection-Id'] || null
          });
        } catch (err) {
          console.error('[ACTIONS] Broadcast failed:', err.message);
        }

        return { statusCode: 201, headers, body: JSON.stringify({ data: newAction }) };
      }
    }

    // List non-integrated explorations
    if (httpMethod === 'GET' && path.endsWith('/explorations/list')) {
      const { status = 'in_progress,ready_for_analysis', limit = 100, offset = 0 } = queryStringParameters || {};
      const requestId = require('crypto').randomUUID();
      
      console.log(`[${requestId}] GET /explorations/list - status: ${status}, limit: ${limit}, offset: ${offset}`);
      
      try {
        // Parse status filter
        const statuses = status.split(',').map(s => s.trim());
        const statusCondition = statuses.map(s => `'${s.replace(/'/g, "''")}'`).join(',');
        
        const sql = `SELECT json_agg(row_to_json(t)) FROM (
          SELECT 
            e.id,
            e.action_id,
            e.exploration_code,
            a.description as state_text,
            a.policy as summary_policy_text,
            e.exploration_notes_text,
            e.metrics_text,
            e.public_flag,
            e.status,
            COALESCE((
              SELECT COUNT(*) 
              FROM exploration 
              WHERE action_id IS NOT NULL
            ), 0) as action_count,
            e.created_at,
            e.updated_at
          FROM exploration e
          LEFT JOIN actions a ON e.action_id = a.id
          WHERE e.status IN (${statusCondition})
          ORDER BY e.created_at DESC
          LIMIT ${parseInt(limit)} OFFSET ${parseInt(offset)}
        ) t;`;
        
        console.log(`[${requestId}] Executing SQL for explorations list`);
        const result = await queryJSON(sql);
        const explorations = result?.[0]?.json_agg || [];
        
        console.log(`[${requestId}] Found ${explorations.length} explorations`);
        
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify({ 
            data: explorations,
            total: explorations.length,
            timestamp: new Date().toISOString(),
            requestId
          })
        };
      } catch (error) {
        console.error(`[${requestId}] Error listing explorations:`, error);
        return {
          statusCode: 500,
          headers,
          body: JSON.stringify({ 
            error: 'Failed to list explorations',
            code: 'LIST_EXPLORATIONS_ERROR',
            requestId
          })
        };
      }
    }

    // Exploration code validation endpoints
    if (httpMethod === 'GET' && path.includes('/explorations/check-code/')) {
      const code = decodeURIComponent(path.split('/explorations/check-code/')[1]);
      const sql = `SELECT EXISTS(SELECT 1 FROM exploration WHERE exploration_code = '${code.replace(/'/g, "''")}'::text) as exists`;
      const result = await queryJSON(sql);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ exists: result[0]?.exists || false })
      };
    }

    // Get exploration codes by prefix
    if (httpMethod === 'GET' && path.includes('/explorations/codes-by-prefix/')) {
      const prefix = decodeURIComponent(path.split('/explorations/codes-by-prefix/')[1]);
      const sql = `SELECT exploration_code FROM exploration WHERE exploration_code LIKE '${prefix.replace(/'/g, "''")}%' ORDER BY exploration_code`;
      const result = await queryJSON(sql);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ codes: result.map(r => r.exploration_code) || [] })
      };
    }

    // Actions endpoint
    if (httpMethod === 'GET' && path.endsWith('/actions')) {
      const { limit, offset = 0, assigned_to, status, linked_issue_id, asset_id, id, view_shared } = queryStringParameters || {};
      
      let whereConditions = [];
      // Actions the user is on, in whatever org: joining a proposed
      // collaboration makes it theirs to see, including from a member org.
      const me = authContext.cognito_user_id;
      const mineClause = isUuid(me) ? `('${me}'::uuid = ANY(a.participants) OR a.assigned_to::text = '${me}')` : '';
      if (organizationId && view_shared) {
        const sharedArray = Array.isArray(view_shared) ? view_shared : view_shared.split(',');
        const ownOrgChecked = sharedArray.map(s => s.trim()).includes(organizationId);
        const partnerOrgs = sharedArray.filter(id => id.trim() !== organizationId);
        const clauses = [];
        if (ownOrgChecked) {
          clauses.push(`a.organization_id::text = '${organizationId.replace(/'/g, "''")}'`);
        }
        if (partnerOrgs.length > 0) {
          const partnerOrgsStr = partnerOrgs.map(idStr => `'${idStr.trim().replace(/'/g, "''")}'`).join(',');
          clauses.push(`(
            a.organization_id::text IN (${partnerOrgsStr})
            AND EXISTS (
              SELECT 1 FROM states s
              JOIN state_links sl_e ON sl_e.state_id = s.id
                AND sl_e.entity_type = 'action' AND sl_e.entity_id = a.id
              JOIN state_links sl_o ON sl_o.state_id = s.id
                AND sl_o.entity_type = 'organization'
                AND sl_o.entity_id::text = '${organizationId.replace(/'/g, "''")}'
              WHERE NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = s.id)
            )
          )`);
        }
        whereConditions.push(clauses.length > 0 ? `(${clauses.join(' OR ')})` : 'false');
      } else if (id && accessibleOrgIds.length > 0) {
        // Direct lookup by id: allow any org the user can access, not just the
        // current org; an action the user is on; and a proposed collaboration
        // in an org one of the user's orgs is a member of (anyone who sees its
        // card on the Positive Sum page can open it).
        const accessible = accessibleOrgIds.map(o => `'${o.replace(/'/g, "''")}'`).join(',');
        whereConditions.push(`(
          a.organization_id::text IN (${accessible})
          ${mineClause ? `OR ${mineClause}` : ''}
          OR (
            a.organization_id IN (
              SELECT mo.organization_id FROM member_organizations mo WHERE mo.member_organization_id::text IN (${accessible})
            )
            AND EXISTS (
              SELECT 1 FROM state_links pl JOIN states ps ON ps.id = pl.state_id
              WHERE pl.entity_type = 'action' AND pl.entity_id = a.id
                AND ps.state_text LIKE '{"type":"positive_sum.collaboration"%'
            )
          )
        )`);
      } else {
        // Default: own org + shared actions from partner orgs
        const orgFilter = buildOrganizationFilter(authContext, 'a');
        const partnerOrgs = allAccessibleOrgIds.filter(id => id !== organizationId);
        if (partnerOrgs.length > 0) {
          const partnerOrgsStr = partnerOrgs.map(idStr => `'${idStr.replace(/'/g, "''")}'`).join(',');
          const clauses = [];
          if (orgFilter.condition) clauses.push(orgFilter.condition);
          clauses.push(`(
            a.organization_id::text IN (${partnerOrgsStr})
            AND EXISTS (
              SELECT 1 FROM states s
              JOIN state_links sl_e ON sl_e.state_id = s.id
                AND sl_e.entity_type = 'action' AND sl_e.entity_id = a.id
              JOIN state_links sl_o ON sl_o.state_id = s.id
                AND sl_o.entity_type = 'organization'
                AND sl_o.entity_id::text = '${organizationId.replace(/'/g, "''")}'
              WHERE NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = s.id)
            )
          )`);
          if (mineClause) clauses.push(mineClause);
          whereConditions.push(`(${clauses.join(' OR ')})`);
        } else if (orgFilter.condition) {
          whereConditions.push(mineClause ? `(${orgFilter.condition} OR ${mineClause})` : orgFilter.condition);
        }
      }
      if (id) {
        whereConditions.push(`a.id = '${id.replace(/'/g, "''")}'`);
      } else {
        whereConditions.push(NOT_FROM_TRANSACTION);
      }
      if (assigned_to) {
        whereConditions.push(`a.assigned_to = '${assigned_to.replace(/'/g, "''")}'`);
      }
      if (status) {
        if (status === 'unresolved') {
          whereConditions.push(`a.status IN ('not_started', 'in_progress', 'blocked')`);
        } else {
          whereConditions.push(`a.status = '${status.replace(/'/g, "''")}'`);
        }
      }
      if (linked_issue_id) {
        whereConditions.push(`a.linked_issue_id = '${linked_issue_id.replace(/'/g, "''")}'`);
      }
      if (asset_id) {
        whereConditions.push(`a.asset_id = '${asset_id.replace(/'/g, "''")}'`);
      }
      
      const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';
      const limitClause = limit ? `LIMIT ${limit} OFFSET ${offset}` : '';
      
      const sql = `SELECT json_agg(row_to_json(t)) FROM (
        SELECT 
          a.*,
          om.full_name as assigned_to_name,
          om.favorite_color as assigned_to_color,
          CASE WHEN (
            EXISTS (SELECT 1 FROM analysis_contexts WHERE context_id = a.id AND context_service = 'action_score')
            OR EXISTS (SELECT 1 FROM action_scores WHERE action_id = a.id)
          ) THEN true ELSE false END as has_score,
          CASE WHEN updates.action_id IS NOT NULL THEN true ELSE false END as has_implementation_updates,
          COALESCE(
            (
              SELECT EXISTS(
                SELECT 1 FROM states s
                JOIN state_links sl_e ON sl_e.state_id = s.id
                  AND sl_e.entity_type = 'action' AND sl_e.entity_id = a.id
                JOIN state_links sl_o ON sl_o.state_id = s.id
                  AND sl_o.entity_type = 'organization'
                  AND sl_o.entity_id::text != s.organization_id::text
                WHERE NOT EXISTS (SELECT 1 FROM state_links ended WHERE ended.entity_type = 'ends' AND ended.entity_id = s.id)
              )
            ),
            false
          ) as shared_with_partners,
          CASE WHEN a.organization_id::text != '${organizationId.replace(/'/g, "''")}' THEN true ELSE false END as is_shared_inbound,
          CASE WHEN a.asset_id IS NOT NULL THEN
            json_build_object('id', t.id, 'name', t.name, 'category', t.category)
          ELSE NULL END as asset
        FROM actions a
        LEFT JOIN profiles om ON a.assigned_to = om.user_id
        LEFT JOIN (
          SELECT DISTINCT entity_id as action_id
          FROM state_links
          WHERE entity_type = 'action'
        ) updates ON a.id = updates.action_id
        LEFT JOIN tools t ON a.asset_id = t.id
        ${whereClause} 
        ORDER BY a.created_at DESC 
        ${limitClause}
      ) t;`;
      
      console.log('Executing SQL:', sql);
      const result = await queryJSON(sql);
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ data: result?.[0]?.json_agg || [] })
      };
    }

    // Default 404
    return {
      statusCode: 404,
      headers,
      body: JSON.stringify({ error: 'Not found' })
    };

  } catch (error) {
    console.error('Error:', error);
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      },
      body: JSON.stringify({ error: error.message })
    };
  }
};