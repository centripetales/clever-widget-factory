# Clever Widget Factory

An app for recording farm work as reinforcement-learning data, and for building the incentives that let a group of people share that data. It is being developed on a working farm in Capiz, Philippines, with subsistence-farming neighbors as the first participants.

## The idea

Every piece of work is modeled the way a reinforcement-learning problem is:

- **Observation:** what was seen, often with a photo (state).
- **Action:** what was done, logged with when and by whom.
- **Experience:** a write-up that ties together the starting state, the actions taken, and the observations that followed. This is the unit of value. The farm has thousands of raw records but only 28 curated experiences, because one well-recorded experience, including a failed one, teaches more than many vague logs.
- **Policy:** a rule or practice the group has agreed to follow, which actions can reference.
- **Reward:** the incentive layer. The principle is that value flows to people who create value for others, measured as the expected impact of what they did compared with their next best action, using observations anyone can check. This is the current work.

Current scale on the farm: 4,482 actions, 7,897 observations (7,630 photos), 3,718 financial records, 28 experiences, 7 active policies.

## A worked example: the azolla pond

- **Starting state (Nov 16, 2026):** the azolla in the pond was brown and unhealthy, with sparse rosettes and algae-like filaments.
- **Action:** about half a liter of aged compost was added.
- **Result, four days later:** dense, bright green mats with plump fronds. The write-up notes that the two photos were taken in different light and that photos alone don't prove the compost was the cause.
- **Follow-up (Nov 28):** some azolla was brown again. A visiting neighbor recommended putting compost at the bottom of the pond, and this became a new action whose result will be recorded as its own observation.

Neighbors keep their own azolla containers in the same system. 11 of the 28 experiences are on their containers, so the data comes from more than one person.

## How people use it

The intended interface is Claude, through the MCP server in this repo. People describe what they did in their own words and the structured record is built from that, with no forms to fill in. Gemini or ChatGPT can also be used through the same server. Currently the Claude interface does not upload images, so Claude provides links where one can upload photos and add descriptions.

Lowering the friction of tracking is the easy part. The current experiments are focused on complex problems: creating communities where people are fairly compensated for value they provide to others.

## What this software is for

The goal is to help people notice and connect needs, useful knowledge, and excess surplus in their community. Members can make resources and capabilities visible, coordinate ways to help one another, and learn whether the help had the impact they expected. People should record information because it is useful to them or because they think someone else may want to know it—not simply to collect data for its own sake.

Impact starts as an expectation. Tracking actions and observations gives contributors and recipients a way to show what happened and refine that expectation over time. The community can use this evidence to recognize and compensate contributions that benefit others. Value need not be limited to cash: access to tools, plants, products, skills, knowledge, and reliable relationships can help members act even when money for investments is scarce.

Claude is intended to make participation easier. People can describe what they are doing or need in ordinary language and work with the assistant to create, update, and make sense of useful records. The purpose is to lower the effort of coordinating and learning together, while people decide what is worth recording and sharing.

### Examples in an organic farming community

- **Share planting material:** A new farm may otherwise spend a day traveling to Roxas to find seedlings or risk buying unsuitable or fraudulent items online. Members who have mani-mani starters, madre de cacao, banana plants, or other planting material can make them discoverable to neighbors.
- **Share equipment and skills:** A member can lend a fruit-picking tool that helps several farms harvest more, or offer chainsaw skills, carabao access, or expertise in using a carabao.
- **Run a shared experiment:** Members can try drying and processing locally available corn and cassava into chicken feed, record what they expected and observed, and learn together whether it works for their animals and conditions.
- **Build a community store:** Members can make their products available in one place, helping buyers find local goods and helping producers reach customers.
- **Strengthen trust and quality:** Transparent prices and contacts make suppliers easier to compare. Evidence that a supplier delivered the agreed amount of sand can help the buyer assess a transaction and help future customers. If members help that supplier improve, the benefit can extend to everyone who buys from them.

These are examples of the community the software aims to support, not a claim that every workflow described here is already implemented. The project is a framework for experimenting with transparency, quality, accountability, and ways to recognize positive impact so value can flow through the community.

## Current Architecture (Post-Migration)

**⚠️ IMPORTANT: We are NO LONGER using Supabase. The application has been migrated to AWS infrastructure.**

### Technology Stack
- **Frontend**: React + TypeScript + Vite (runs on port 8080)
- **Backend API**: AWS API Gateway + Lambda
- **Database**: AWS RDS PostgreSQL
- **Authentication**: AWS Cognito
- **File Storage**: AWS S3
- **Infrastructure**: Fully AWS-based

## Local Development Setup

### Prerequisites
- Node.js & npm installed - [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating)

### Development Setup

1. **Clone and install**:
   ```bash
   git clone <YOUR_GIT_URL>
   cd clever-widget-factory
   npm i
   ```

2. **Start the frontend**:
   ```bash
   npm run dev
   ```
   This starts the Vite dev server on http://localhost:8080

### API Configuration

**IMPORTANT**: The `VITE_API_BASE_URL` should NOT include the `/api` suffix:
- ✅ Correct: `https://xxx.execute-api.us-west-2.amazonaws.com/prod`
- ❌ Wrong: `https://xxx.execute-api.us-west-2.amazonaws.com/prod/api`

The apiService automatically adds `/api` to all endpoints.

### API Endpoints
The AWS API Gateway provides these endpoints:
- `GET /health` - Health check
- `GET /api/actions` - Get all actions
- `POST /api/actions` - Create action
- `PUT /api/actions/{id}` - Update action
- `DELETE /api/actions/{id}` - Delete action
- `GET /api/organization_members` - Get organization members
- `GET /api/tools` - Get tools
- `GET /api/parts` - Get parts
- `POST /api/query` - Execute custom SQL queries
- `POST /api/semantic-search` - Semantic search using Bedrock embeddings

#### `/api/tools` response
Tools are served by the `cwf-core-lambda` function which queries the AWS RDS instance. A tool's condition is recorded as observations (states) linked to it; there is no checkout/checkin tracking.

### Database Connection
- **All environments**: AWS RDS PostgreSQL instance

### Database Migrations
Run database migrations using the Lambda function:
```bash
aws lambda invoke --function-name cwf-db-migration --payload '{"sql":"YOUR_SQL_HERE"}' response.json --region us-west-2 --cli-binary-format raw-in-base64-out
```

### API Gateway Management

**Adding new endpoints:**
```bash
# Add endpoint with authorizer
./scripts/add-api-endpoint.sh /api/your-endpoint GET

### Lambda Deployment

For deploying backend Lambda updates (`lambda/core/index.js`, etc.) to AWS, two deployment scripts are provided:

#### 1. Fast Code Update (1–3 seconds)
Uses the AWS CLI to update only your handler code, completely bypassing zipping `node_modules` (since dependencies are housed in the Lambda Layer). This is the recommended loop during active backend code development:
```bash
./scripts/deploy/deploy-lambda-fast.sh <lambda-dir> <function-name>
# Example:
./scripts/deploy/deploy-lambda-fast.sh core cwf-core-lambda
```

#### 2. Full Build & Deployment (20–45 seconds)
Performs a clean production build (`npm install --production`), packages all local dependencies, updates function code, and synchronizes layers, environment variables, timeouts, and memory configurations:
```bash
./scripts/deploy/deploy-lambda-with-layer.sh <lambda-dir> <function-name>
# Example:
./scripts/deploy/deploy-lambda-with-layer.sh core cwf-core-lambda
```
*Use this script when you add new npm packages, modify package.json dependencies, or update environment variables.*

**Verify all endpoints have authorizers:**
```bash
./scripts/verify-api-authorizers.sh
```

**Important:** All API endpoints (except `/api/health` and `/api/schema`) MUST have the authorizer configured. The verification script runs weekly via GitHub Actions.

### Migration Status
✅ **COMPLETED**: Migrated from Supabase to AWS infrastructure
- Frontend updated to use API service instead of Supabase client
- Database migrated to PostgreSQL
- Authentication moved to AWS Cognito
- File storage moved to AWS S3
- Policy agreement system implemented (actions now use `policy_agreed_at`/`policy_agreed_by` fields)

### User ID Migration Reference
During Cognito migration, user IDs were updated. Reference for any remaining migrations:

| User | Old UUID | New Cognito UUID |
|------|----------|------------------|
| Malone | `4d7124f9-c0f2-490d-a765-3a3f8d1dbad8` | `989163e0-7011-70ee-6d93-853674acd43c` |
| Lester Paniel | `7dd4187f-ff2a-4367-9e7b-0c8741f25495` | `68d173b0-60f1-70ea-6084-338e74051fcc` |
| Mae Dela Torre | `48155769-4d22-4d36-9982-095ac9ad6b2c` | `1891f310-c071-705a-2c72-0d0a33c92bf0` |
| Stefan Hamilton | `b8006f2b-0ec7-4107-b05a-b4c6b49541fd` | `08617390-b001-708d-f61e-07a1698282ec` |

## Development Best Practices

### TanStack Query Cache Pattern

**Problem:** Storing entity objects in local state creates stale snapshots that don't update when the cache refetches.

**Solution:** Store IDs in state, look up entities from cache.

```typescript
// ❌ BAD - Creates stale snapshot
const [editingAction, setEditingAction] = useState<Action | null>(null);
<Dialog action={editingAction} />

// ✅ GOOD - Always fresh from cache
const [editingActionId, setEditingActionId] = useState<string | null>(null);
const editingAction = actions.find(a => a.id === editingActionId);
<Dialog action={editingAction} />
```

**When to use:**
- Edit dialogs (Actions, Missions, Issues, Tools, etc.)
- Any component that displays cached data that can be updated elsewhere
- Forms that stay open during save operations

**Implementation:**
- Store only the ID in `useState`
- Look up the entity from the TanStack Query cache using `find()`
- The lookup always returns fresh data after refetches

See `src/pages/Actions.tsx` for reference implementation.

## What technologies are used for this project?

This project is built with:

- **Frontend**: React 18, TypeScript, Vite
- **UI Components**: shadcn-ui, Radix UI, Tailwind CSS
- **Database**: AWS RDS PostgreSQL
- **Authentication**: AWS Cognito
- **State Management**: React Query (TanStack Query)
- **Forms**: React Hook Form with Zod validation
- **Rich Text**: Tiptap editor
- **Image Processing**: Browser Image Compression
- **Date Handling**: date-fns
- **Icons**: Lucide React

## Testing

Run the test suite:
```bash
npm test                    # Run all tests
npm run test:watch          # Watch mode
npm run test:ui             # UI mode
npm run test:coverage       # With coverage
```

### API Endpoint Tests

Test specific API endpoints:
```bash
# Get auth token from browser (copy from Network tab)
TOKEN="Bearer eyJraWQ..."

# Test action_implementation_updates endpoint
./tests/api/action-implementation-updates-502.test.sh "$TOKEN"
```

See [`docs/README.md`](docs/README.md) for the full documentation index —
architecture references, design docs, and archived specs.

### Legacy Files (To Be Removed)
The following files are legacy from the Supabase era and should be ignored:
- `supabase/` directory
- Any files referencing `@supabase/supabase-js`
- `SUPABASE_TO_AWS_MIGRATION_PLAN.md` (migration is complete)

### Semantic Search

The application uses AWS Bedrock Titan embeddings for semantic search across tools and parts.

**Architecture:**
- `cwf-semantic-search` Lambda: Handles search requests, generates embeddings via Bedrock, queries vector database
- `cwf-embeddings-lambda`: Standalone Lambda for generating embeddings (used by backfill scripts)
- VPC Endpoint: `bedrock-runtime` endpoint allows Lambda in VPC to access Bedrock
- Database: PostgreSQL with pgvector extension for vector similarity search
- **Embedding Model**: Amazon Titan Text Embeddings v1 (1536 dimensions)
- **Indexed Fields**: Only `name` and `description` fields are embedded for semantic search

**Backfill embeddings:**
```bash
./backfill-embeddings-full-context.sh
```

This generates embeddings for all tools and parts using their name and description fields.

**Search endpoint:**
```bash
POST /api/semantic-search
{
  "query": "search text",
  "table": "parts" | "tools",
  "limit": 10
}
```

### TODO / Known Issues

#### Database Functions & Triggers

  - **Important**: All Lambda functions MUST pass `organization_id` explicitly from the authorizer context. The stub function is ONLY for legacy triggers.
  - **Proper Fix Needed**: 
    1. Find all triggers using `get_user_organization_id()` (see `find-triggers-using-org-id.sql`)
    2. Remove triggers or update them to not use this function
    3. Verify all Lambda INSERT statements explicitly include `organization_id` from authorizer context (NOT from request body)
    4. Remove stub function once triggers are cleaned up
  - **Files**: `fix-get-user-org-id.sql`, `find-triggers-using-org-id.sql`
