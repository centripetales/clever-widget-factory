# Store checkout with points

A buyer at the store shows what they are taking, confirms a tally, and pays
with points. It happens in the Sari Sari chat page, on a shared iPad or old
phone.

## Flow

1. The buyer signs in (card tap, or Google).
2. The chat asks: "Hi, what did you pick up today? Snap a photo of it and tell
   me what you've got."
3. It reads the photo and the words, matches items to sellable products, and
   asks only about what it cannot tell (weight, which of two similar items).
4. It shows the tally. The buyer changes it by saying so. If it comes to more
   than their points, it says so lightly and asks: cover the rest with cash or
   GCash, or drop or reduce something?
5. The buyer confirms, then chooses points (their balance shows), cash or
   GCash. Cash is photographed before it goes in the box; the cashier says what
   it sees and goes ahead only if it is enough. The purchase goes
   through at once.
6. The device signs the buyer out.

Every item must show clearly in a photo before it can be paid for, over as many
photos as needed. The cashier is friendly: when a photo does not match, it asks
what happened and helps take another, and Confirm stays off until then. Claude's
reading is a draft; the buyer corrects it. Review happens afterwards.

A buyer can also add items from the product cards. That fills the same tally,
and each item still has to show in a photo.

What matters is that it is the same thing, not an exact match. When in doubt the
buyer can explain; the cashier weighs that with their history (contributions,
purchases that stood or were undone) and tells them why it trusts them or asks
for more. A photo is still required.

The cashier runs on Claude Sonnet 4.6 on Bedrock.

On the store page, Points cannot be tapped when the balance is below the total,
so going below zero and paying part in points are not offered there for now.

Cash goes into numbered boxes 1 to 10, taken in turn; the screen names the box and
the purchase records it.

## After paying

A buyer who has not joined is only invited to (fixed wording that says what is
kept), and nothing is asked or logged. Joining is a `positive_sum.joined` row in
`states`. For members, the cashier chats as a person: warm, unhurried, never pushy. It may offer a tea
that is in inventory (the store is self-service),
ask what would make life easier or what they would like in the store. It uses judgment and lets a hurried person go. The
offers are listed in its instructions (`HOST_PROMPT`). Chats are not saved as
observations. Both sides, and the words exchanged during checkout, are only in the
server log ("store-chat"), which members cannot read. Each wording of the
cashier's instructions is saved in `llm_generation_configs`, and each logged
reply names the one it used. The cashier does not yet
remember earlier visits.

## What a purchase records

One row in `states`, as Positive Sum bookkeeping already does, so no new table:

- buyer, items (part, quantity, price at the time), total points, seller
  organization of each item
- the photo in `state_photos` (items are not linked to the parts, so purchases
  stay out of each part's history)
- hidden from observation lists and search, like other `positive_sum.` rows

A purchase paid fully in points makes no financial record. A part paid in cash
or GCash makes one, for that amount only.

A person's points = rewards earned − points spent, one balance across all their
organizations, spendable on any item. It is worked out each time, never stored.

## Earned trust

Someone who has earned it may go below zero.

- Claude judges how far, from the expected value they generate for the group
  and their history at the store. No fixed formula. New buyers start at zero.
- The purchase saves the allowance and the reason, so it can be reviewed.
- No fixed limit. The principle is that nobody damages the system. Room
  depends on contributions and context, so it can be very large for someone who
  carries the system. Claude is careful with people it knows little about.
- The safeguard is review afterwards, with Undo.

## Changes

1. **Purchase route** (`cwf-actions-lambda`): in one database transaction, lock
   the buyer, work out the points, ask Claude for the
   allowance when short, lower stock with its history entry, save the
   purchase. Prices come from the database, not from the chat.
2. **Points**: subtract purchases where the balance is worked out
   (`src/lib/positiveSumBalance.ts` and the service), so the store header and
   the checkout agree.
3. **Store chat**: photo upload (existing `useImageUpload`), photo reading, a
   tally with a Confirm button. Only the button makes the purchase; the model
   cannot.
4. **Review**: a list of recent purchases with photos, and Undo (returns stock
   and points).

To verify: a test purchase lowers the stock and the points by the tally, a
second tap does not charge twice, and Undo restores both and removes the
financial record of a cash or GCash sale.

## Assumptions to check

- **Seller:** the organization that owns the item receives the points. A person
  who puts their own product in the store is not covered yet.
- **Price:** one point is one peso, at the product's current price.

## To check before building

- Google sign-in has a button in the app. The written requirement
  (`.kiro/specs/google-auth-and-invite-flow`) allows only invited people, so a
  new buyer may need an invite. Not tested.
- A card tap signs a person into the whole app. On a shared device they should
  get the store only.
- `src/pages/SariSariChat.tsx` has uncommitted changes (rentals, Wanted,
  paging). This work builds on them, so they should be committed first.

## Left for later

Product history in the chat, a public MCP server for buyers' own Claude, cash
or GCash sales by name only, cashing out points, help calls.
