# Design decisions: Receipts

- Design issue: #457
- Revision: 1; replaces: none
- Maker: claude-sonnet-5-5 (Claude Sonnet 5.5), crewmate task for plan part "receipt-plan-design"

## Status
**Approved by Robert's merge of PR #458** (revision 1, final version 3b67aa0), with one held-back part: the AI receipt reader Settings card. Calls 1 and 3 were answered as drawn. Calls 4, 5, 6, 8 and 9 are settled by the accepted plan. See Approval.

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

Robert's answers, given on the approval card for PR #463:
- Call 1, where Receipts lives: its own sidebar page after Import, as drawn. Phone: in the menu drawer, with a camera button in the header.
- Call 3, receipt screen: a page, picture on the left and the read details and match on the right, stacked on phone, as drawn.

Settled by the accepted plan (LEDG-41), not by a separate answer:
- Call 2, inbox layout: the groups and Status filter replaced the four-tab grid after Robert's first look and his phone feedback.
- Call 4, desktop adds files with no webcam: the plan takes photos on the phone and files from a computer.
- Call 5, several files become separate receipts unless combined: the merged intake defaults to one receipt per file.
- Call 6, two charges that fit with none preselected: matching never attaches on amount alone and refuses ties.
- Call 8, Receipts panel for people who can edit transactions: the plan says Edit transactions covers matching and correcting.
- Call 9, delete: the plan lets the uploader or anyone with Delete transactions delete; admin and owner already hold that permission.
- Item categories without AI: the plan says items wait for the person's pick when no AI is set up.

Held back:
- The AI receipt reader Settings card (12 pictures in `screenshots/approved/manifest.json`, `excluded`). Its wording predates the approved reader choice: a built-in reader for everyone, with an optional local model for items. It is not approved until its wording matches.
- Left out of the manual-only receipts build at Robert's choice (18 pictures, also in `excluded`): the Review item for an automatic match (`review-auto`), split by item (`split-review`, `split-pick`, `split-applied`) and the camera on desktop (`add-camera` at 1440). Ledger does not attach receipts by itself, split by item is not built, and Add receipt on desktop offers choosing files only. Each is held until that work is built and approved.
