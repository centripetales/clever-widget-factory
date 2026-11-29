# Build plan: a policy links to its state

**Status:** built. Deployed per the order below, except `lambda/unified-search`, whose live function predates other changes in the repo and is left alone; no app caller asks it for states.

## Design

- A policy says what to do in a state, and why: *"Wash berries before freezing to prevent juice loss when washing."*
- Its **state** is a row in `states`. Several policies can share one.
- Its **reasoning** holds the model: assumptions and estimates, in plain words.
- People read the sentence. Reasoning is there when they want to judge differently.
- Action plans (`actions`) are unchanged and keep linking policies through `action_policies`.

Not included: bringing a policy up when an observation matches its state (policies surface at planning only), desired state, structured models, followed/departed tracking, sharing across organizations, cleanup of action fields.

## Success criteria

1. Each policy has a state, shown with it in the app and in Claude.
2. A policy state never appears as an observation, counts as evidence of a capability, or can be changed except through its policy.
3. Policies and their states have search data, and planning lists the policies with the closest states first.
4. `npm run test:run` and the changed services' tests pass.

## Steps

### 1. Database (migration 043)

`ALTER TABLE policy ADD COLUMN state_id uuid REFERENCES states(id) ON DELETE RESTRICT;` and an index on it.

### 2. Policies service (`lambda/policies`)

- Create takes `state` (text) or `state_id` (a state another policy in the organization already uses). One is required.
- Editing `state` changes it in place, or makes a new state if another policy shares it.
- Reads return `state_id` and `state`.
- Queue search data for the state and the policy on create and on text changes. The service queues none today.

### 3. Keep policy states apart

One rule: **a state that a policy points to is not an observation.** No prefix in its text and no new column on `states`.

| Place | Change |
|---|---|
| Observation list (`lambda/states`) | Leave them out |
| Edit and delete (`lambda/states`) | Refuse: change it through the policy |
| Claude's observation search, planning and experiences (`mcp-server.js`) | Leave them out |
| Policy sources (`lambda/policies`) | Cannot be a source |
| Daily summaries (`lambda/time-perspective-worker`) | Leave them out |
| Capability evidence (`lambda/capability`, search and `fetchEvidenceStateIds`) | Leave them out; they would otherwise count for whoever wrote the policy |
| App search (`lambda/unified-search`, `lambda/maxwell-unified-search`) | Leave them out of state results |

Observation analysis needs no change: it is queued by the states service, which the policies service does not use to save a state. Before finishing, go through every other query on `states` for ones this table misses.

### 4. Claude connector (`lambda/mcp-server`)

- `list_policies`, `create_policy`, `update_policy` take and return the state.
- Their descriptions: text is one short sentence with the action and why; the situation goes in `state`; reasoning holds the assumptions and estimates the person shares.
- `get_planning_context`: compare policy states with the searches and the action's existing state, and list the closest first. Linked policies stay on top. Still up to 10, none filtered out.
- Present the sentence; give reasoning when asked.

### 5. App

A required State field in the policy form, and the state shown on an opened policy.

### 6. Your three policies

Rewritten through `update_policy` after deploy, which also creates their search data.

| Title | State | Text | Reasoning |
|---|---|---|---|
| Wash berries before freezing | Wine berries were sorted | Wash berries before freezing to prevent juice loss when washing. | Washing 5 L takes about 5 minutes either way. About 1% of juice is lost washing before freezing, 4% after. |
| Making bignay wine (Mae's recipe) | 5 kg of bignay wine berries are available | Current recipe, without "When making bignay wine." | Unchanged |
| Fueling a vehicle | A vehicle needs fuel *(proposed wording)* | Unchanged | Unchanged |

### 7. Require the state (migration 044)

`ALTER TABLE policy ALTER COLUMN state_id SET NOT NULL;` It fails if any organization still has a policy without one.

## Deploy order

1. Migration 043.
2. The exclusions in step 3 (states, capability, daily summaries, search) and the connector, so they are in place before any policy state exists.
3. The policies service, which needs permission to send to the embeddings queue and the shared composition layer.
4. The app.
5. Rewrite the three policies, then run migration 044.

## To confirm

- "A vehicle needs fuel" as the fueling state.
- Policies will start appearing in app search and learning suggestions once they have search data.
