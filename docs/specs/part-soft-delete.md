# Parts: remove instead of delete

**Status:** draft, for review. Nothing is built.

## Problem

Deleting a part erases it and its history for good. `DELETE /parts/{id}` in `lambda/core/index.js` deletes the rows in `parts_history` and `parts_orders`, then the part. Purchase lines that pointed at it lose the link (`ON DELETE SET NULL`). The MCP `delete_part` already shows what will go and asks for `confirm`; the app's delete does not. A part was deleted by accident in the app on 2026-12-12 and could only be recovered from a database backup.

Tools do not have this problem: they are *removed* (status `removed`), hidden from the lists, and shown again by "Show Removed".

## Proposal

1. **Removing a part hides it; it does not delete it.** The part, its stock history, orders and purchase links stay.
2. **Permanent delete stays, but only for parts with no history** (no stock changes beyond creation, no orders, no purchase lines).
3. **A removed part can be restored.** The same action that removes it is undone from "Show Removed".

## Change

- **One new column:** `parts.removed_at timestamptz NULL`. Its use is recovery and keeping history; no other new fields. Null means in use.
- **App:** the delete button on a part becomes "Remove". "Show Removed" in Filters (today it only affects tools) also lists removed parts, each with a "Restore" action. Permanent delete appears only on a part with no history.
- **Core lambda:** `DELETE /parts/{id}` sets `removed_at` when the part has history, and deletes the rows only when it has none. A restore sets it back to null.
- **MCP:** `delete_part` and `delete_parts` follow the same rule. Their current "show what goes, then confirm" step is replaced by: remove if there is history, delete if there is none. A removed part is restored with `update_asset`.
- **Where removed parts must disappear** (each query gets `removed_at IS NULL`):
  - the app's lists: `useCombinedAssets`, low stock, inventory summary
  - MCP `search_assets` (all branches, including `sellable`), `search_vendor_parts`
  - Sari Sari: `lambda/sari-sari-product-search`
  - semantic search: `unified-search` and `maxwell-unified-search`
  - the other lambdas that read `parts`, checked one by one
- **Embeddings:** a removed part keeps its search data, so restoring needs no regeneration. Search queries filter it out.

## Left alone

- Tools are unchanged.
- No change to how stock, orders or purchases are recorded.
- Parts already deleted stay deleted. This does not bring them back.

## Open questions

1. Should removing a part that is still in stock ask for confirmation, or just proceed?
2. Should a removed part with a vendor purchase still count toward spending reports? The default here is yes, since the purchase happened.
3. Should removed parts ever be cleaned up automatically after some time? The default here is no.
