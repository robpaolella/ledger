# Design decisions: Receipts

- Design issue: #457
- Revision: 1; replaces: none
- Maker: claude-sonnet-5-5 (Claude Sonnet 5.5), crewmate task for plan part "receipt-plan-design"

## Status
**Awaiting Robert's approval.** Nothing here is approved until Robert says so; the build screens (part 6) do not start before then.

## Choices made in the design that the plan did not settle
Each is open for Robert to change; the default shown is what the prototype draws.

| # | Decision | Drawn as | Alternative |
| --- | --- | --- | --- |
| 1 | Where Receipts lives | Its own sidebar page after Import, count = receipts needing you; phone: in the menu drawer, plus a camera button in the phone header | A tab inside Import |
| 2 | Inbox layout | Four tabs with counts (Needs you, Waiting for the bank, Matched, Set aside), one list at a time, each with a one-line explanation | One long list grouped by headings |
| 3 | Receipt screen | A page (picture left, what was read, match and items right; stacked on phone) | A side window over the inbox |
| 4 | Adding on desktop | Drop zone plus Choose files; the camera appears only on phone | A webcam option on desktop |
| 5 | Several files | Each file becomes its own receipt; Combine into one receipt for pages of one receipt. Camera: one receipt with a page strip | Ask each time |
| 6 | Two charges fit | Radio cards with clue chips; nothing preselected; Search other transactions | Preselect the closest date |
| 7 | Item categories without AI | Item shows "Pick a category" in amber; picks are remembered per store; split waits | Put the item in an Uncategorized part and split anyway |
| 8 | Settings | Receipts panel under Household, shown to people who can edit transactions (like Merchants and Rules), holding the two switches; AI receipt reader card under Optional extras (owner and admin) | Put the switches in Optional extras (admin only) |
| 9 | Delete | Uploader, admin, owner or anyone with Delete transactions | Uploader only |

## Facts found while designing (where the plan needed care)
- Ledger has no bottom tab bar on phones, only a drawer, so "snap right after buying" is two taps (menu, Receipts) plus Add receipt; the header camera button on Receipts is one tap once there. The later mobile app should put capture on its home screen.
- The AI receipt reader reuses the AI categorizing Ollama address; it needs a vision model, which is a different download from a text model. The card says so.
- Matching text says "never on amount alone" and that a hand pick attaches even if the amount differs and notes the difference; confirm that second rule when the matching part is built.

## What was not done
- No independent critique by a model from another company was run (none available to this task). Robert's own review is the gate; the conductor may add one.
- No picture-for-picture comparison with live pages: these screens do not exist yet.
- Screenshots in `screenshots/all` have the prototype bar hidden; `screenshots/approved` will be copied from them when Robert approves.

## Approval
Robert's approval is recorded here when given: (pending)
