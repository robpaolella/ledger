# Design decisions: Receipts

- Design issue: #457
- Revision: 1; replaces: none
- Maker: claude-sonnet-5-5 (Claude Sonnet 5.5), crewmate task for plan part "receipt-plan-design"

## Status
**Approved by Robert's merge of PR #458** (revision 1, final version 3b67aa0), with exclusions. Not approved: the AI receipt reader Settings card, the Receipts panel location (call 8), the desktop add drop zone (call 4), several files (call 5) and the two-charge pick (call 6). Calls 1, 3 and 9 are also unanswered. See Approval.

## Choices made in the design that the plan did not settle
Each is open for Robert to change; the default shown is what the prototype draws.

| # | Decision | Drawn as | Alternative |
| --- | --- | --- | --- |
| 1 | Where Receipts lives | Its own sidebar page after Import, count = receipts needing you; phone: in the menu drawer, plus a camera button in the phone header | A tab inside Import |
| 2 | Inbox layout | One list in four groups under Transactions-style group bands with counts, Needs you first, a warning strip like the Budget and Review notice, and a Status filter button (same Filters button and bottom sheet pattern as Transactions). Revised after Robert's review: the first version used a grid of four tabs, which Ledger has nowhere else | Tabs |
| 3 | Receipt screen | A page (picture left, what was read, match and items right; stacked on phone) | A side window over the inbox |
| 4 | Adding on desktop | Drop zone plus Choose files; the camera appears only on phone | A webcam option on desktop |
| 5 | Several files | Each file becomes its own receipt; Combine into one receipt for pages of one receipt. Camera: one receipt with a page strip | Ask each time |
| 6 | Two charges fit | Radio cards with clue chips; nothing preselected; Search other transactions | Preselect the closest date |
| 7 | Item categories without AI | Item shows "Pick a category" in amber; picks are remembered per store; split waits | Put the item in an Uncategorized part and split anyway |
| 8 | Settings | Receipts panel under Household, shown to people who can edit transactions (like Merchants and Rules), holding the two switches; AI receipt reader card under Optional extras (owner and admin) | Put the switches in Optional extras (admin only) |
| 9 | Delete | Uploader, admin, owner or anyone with Delete transactions | Uploader only |

## Revision after Robert's first look
- The four-tab status grid was replaced with groups plus a Status filter, built from Ledger's own list bands, notice strip and filter button.
- The confirmation message now matches Ledger's real toast (elevated card, tone icon, dismiss button, top right), not a white pill.

## Facts found while designing (where the plan needed care)
- Ledger has no bottom tab bar on phones, only a drawer, so "snap right after buying" is two taps (menu, Receipts) plus Add receipt; the header camera button on Receipts is one tap once there. The later mobile app should put capture on its home screen.
- The AI receipt reader reuses the AI categorizing Ollama address; it needs a vision model, which is a different download from a text model. The card says so.
- Matching text says "never on amount alone" and that a hand pick attaches even if the amount differs and notes the difference; confirm that second rule when the matching part is built.

## What was not done
- No independent critique by a model from another company was run (none available to this task). Robert's own review is the gate; the conductor may add one.
- No picture-for-picture comparison with live pages: these screens do not exist yet.
- Screenshots in `screenshots/all` have the prototype bar hidden; `screenshots/approved` holds the copies of them that Robert approved, with its checklist in `screenshots/approved/manifest.json`.

## Approval
Robert merged PR #458 into `package/457-receipts` on the merge card for its final version (3b67aa0, merged as b28e066). The record treats that merge as the design approval.

What the records settle, and what they do not:
- Settled by Robert's review: the inbox layout (call 2), which changed after his first look and his phone feedback.
- Settled by the approved plan (LEDG-41): the two Settings switches, and the item category pick when no AI is set up. The plan lets the uploader or anyone with Delete transactions delete; the design also gives admin and owner that right, which the plan does not mention (call 9).
- Conflict: the AI receipt reader Settings card needs a vision model. LEDG-41's approved reader choice is a built-in reader for everyone, with a local model optional for items. The card is excluded from the approved set until resolved.
- Not answered by any record: calls 1, 3, 4, 5, 6, 8 and 9. Calls 4, 5, 6 and 8 are excluded from `screenshots/approved/manifest.json`. Calls 1, 3 and 9 are not excluded state by state, because they cross many states; they need Robert's answer.
