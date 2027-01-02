# Design: Receipts

> **Current behavior (amendment).** Ledger no longer attaches receipts by itself. Every receipt waits in the inbox until a person picks its charge; a likely charge is shown under Needs you, and Unmatch still undoes a pick. Card digits that only the AI reader supplied are a hint and are never saved as verified. The lines below that say a receipt is matched "with no further tap", that describe the automatic-match switch, or that show the automatic-match Review row describe the earlier design; the screens and wording for the new flow are separate follow-up work.


- Design issue: #457 (the plan issue; this design is part 2 of its breakdown)
- Revision: 1
- Replaces: none
- Source plan: https://github.com/robpaolella/ledger/issues/457
- Base: `package/457-receipts` (cut from `feature/platform-retheme`)

## Job and audience
Someone buys a mixed basket at a store, takes a picture of the receipt, and later picks the bank's charge from a short list of likely ones; the receipt is then attached to it, optionally split by item with the tax shared.

- **Who adds receipts:** anyone who can edit transactions (owner, admin, member), mostly on a phone right after buying, sometimes on a desktop from a PDF or screenshot.
- **Who reads them:** everyone who can see transactions (decision 4 of the plan).
- **Who sets the receipt settings and the AI reader:** the Receipts panel is for people who can edit transactions (like Merchants and Rules). Current flow: there is no automatic-matching switch, because nothing attaches by itself; the split switch and the reading status stay. The AI receipt reader is under Optional extras, owner and admin only.
- **Success:** a receipt added at the till waits in the inbox with its likely charge listed under Needs you; one pick attaches it and it can be split, and anything Ledger is unsure of states the reason.

## Boundaries and visual authority
- `PRODUCT.md`: Settings rules (hide what a person can't use; plain status messages), Money rules, Safety (in-app confirmation, no browser dialogs).
- `DESIGN.md` and `.github/design-system.jsx` win on look; `.github/mobile-prototype.jsx` for phone.
- Reused patterns: sidebar and phone drawer, `Card`, segmented control, list rows, `ResponsiveModal` (bottom sheet on phones), Settings panel layout, Optional extras card (`ExtraCard` with switch), `Switch`, category picker.
- **Must not change:** existing pages other than the three small additions below (a Receipts nav item, a Receipt tag on transaction rows and a Receipt section in the transaction window, a Receipt-matched item in Review).
- **New kinds of element for Robert to approve:**
  1. A Receipts nav item with a count of what needs him.
  2. The receipt picture viewer: the picture on a dark mat, a page strip for multi-photo receipts.
  3. Match clue chips (Amount, Date, Card, Store) with a tick or cross, used when two charges fit.
  4. A source chip beside an item's category: Remembered at Target, AI suggested, Your pick, Needs your pick.
  5. A "Receipt" tag on transaction rows.
  6. The phone camera screen with a page counter, and the Add receipt sheet / desktop drop zone.
- **Built from the app's tokens, not captured pages.** None of these screens exist yet, so the design is hand-built HTML using Ledger's tokens, fonts, light and dark values and component patterns (see `.pi/skills/verify-ledger/page-snapshot.md` for the capture recipe, which fits redesigns of existing pages). The sidebar, header and list rows are therefore close approximations. The build screens must follow the real components, not this file's markup.
- All data is synthetic (Target, Publix, Walgreens, Costco and a made-up hardware store; sample household members).

## Covers
| Build issue (of #457) | Part of this feature |
| --- | --- |
| 6 Screens | Everything in this design: adding, inbox, match, correct, unmatch, rematch, transaction panel, item split review, Paid cash, Set aside, Settings |
| 3, 4, 5 Server | Behaviour only; the design shows it (clues, states, wording) but sets none of it |

## States, themes and content
Themes: light and dark. Widths: 390×844 and 1440×900. Every state in every theme and width; owner unless stated. Phone-only and desktop-only states render the other width's equivalent.

| State | Shows | Actions |
| --- | --- | --- |
| add-menu | Add receipt: phone sheet (Take photo, Choose from Photos, Choose files); desktop drop zone with Choose files | Opens camera or picker |
| add-camera | Phone camera, receipt in frame, "1 taken", Done | Shutter adds a page |
| add-pages | One receipt, 2 photos (multi-photo), Add another photo | Done uses 1 receipt |
| add-several | Three files chosen (HEIC, PNG screenshot, PDF) with upload progress; each is its own receipt unless combined | Add 3 receipts, Combine |
| add-done | Back on the inbox with "3 receipts added. Reading them now." | |
| inbox-all | One list in four groups (Needs you, Waiting for the bank, Matched, Set aside), each under a group band with its count, and a warning strip for what needs you | Open a receipt, Status filter |
| inbox-status | The Status filter open (bottom sheet on phone) | Pick a group |
| inbox-needs / waiting / matched / aside | The list filtered to one group; the Status button shows the filter | Clear |
| inbox-empty | First-run empty state | Add receipt |
| receipt-pick | Two charges fit (same card, same amount, two dates), clue chips, nothing preselected | Pick, Attach, Search other transactions |
| receipt-unread | Built-in reader could not read the photos; type store, date, total, card digits | Save, Add another photo |
| receipt-waiting | Read, no posted charge yet | Paid cash, Set aside, Match by hand |
| receipt-edit | Correct what Ledger read | Save, Cancel |
| receipt-stale | 14 days with no charge; Ledger still looks for 60 | Search, Paid cash, Set aside |
| receipt-matched | Matched charge with its clues | Split by item, Change match, Unmatch |
| receipt-unmatch | Confirmation: what Ledger puts back | Keep match, Unmatch and pick again |
| receipt-rematch | After unmatching: pick the right charge again | Pick, Attach |
| receipt-cash | Paid cash: add as a transaction, or set aside | Choose one |
| receipt-aside | Set aside, with how to bring it back | Bring back, Add as a transaction |
| txn-receipt | Transactions page, transaction window with Receipt section (picture, items, parts) | View picture, Unmatch |
| txn-none | Same window with no receipt; one inbox receipt fits | Attach, Add a receipt |
| review-auto | Historical (an earlier design, not built as drawn): Review item for a receipt matched by itself; only matches made by an earlier version still show it | Looks right, Undo |
| split-review | Item-by-item split with tax shares (AI on): remembered and suggested categories, parts, total equals the charge | Apply split |
| split-pick | AI off: an item the reader found but nothing categorized needs a pick; the split waits | Pick a category |
| split-applied | Split applied, parts listed | Undo split |
| settings-index | Settings menu with Receipts under Household | |
| settings-receipts | Historical two-switch drawing: today the automatic-match switch is gone (it can only be off); the split switch, reading status and how long Ledger looks remain | Toggle |
| settings-extras / settings-extras-off | AI receipt reader card set up / not set up | Switch, Connect, Test |
| member-*, admin-* | Member: no Optional extras, can't delete another person's receipt; admin: full extras | |

## Roles
- **Owner and admin:** everything above. Admin and owner differ only in Users & permissions, not in this feature.
- **Member** (with Edit transactions, the Everyday preset): adds, matches, corrects and splits; sees the Receipts panel; does not see Optional extras; may delete only receipts they added (or with Delete transactions).
- **Member without Edit transactions:** sees receipts and pictures, no Add receipt, no Attach, no Receipts panel (follows the plan: Edit transactions covers adding and correcting). Not drawn separately; it is these screens with the actions removed.

## Interaction notes for the build
- Nothing attaches on amount alone; when two charges fit, none is preselected.
- Matches an earlier version made by itself appear in Review with Undo; Unmatch restores the transaction's earlier category or split and anything a person changed by hand stays.
- Without AI, an item with no remembered category waits for a pick; the split happens when every item has one.
- Paid cash and Set aside are the only ways to leave a receipt unmatched on purpose.
- Prototype only: the state picker, role picker and theme buttons in the yellow bar are not product UI.
