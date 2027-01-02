# Receipts inbox and review

Use only the [verification launch](../SKILL.md) and invented receipts. Sign in as an owner,
admin or a member with Edit transactions to add, type and attach receipts. A member without
Edit transactions still sees Receipts in the sidebar, the inbox, each receipt page and its
pictures, but gets no Add receipt, no Attach and no Settings > Receipts.

- **Inbox** (`/receipts`): grouped bands Needs you, Waiting for the bank, Matched and Set aside;
  Status filter, search, a warning bar that jumps to Needs you, and an Add receipt button
  (a camera action on phones). The sidebar badge counts receipts that need a person.
- **Receipt page** (`/receipts/:id`): the picture on one side and a status card on the other.
  When more than one charge fits, nothing is preselected and Attach stays disabled until a
  person picks. Matched receipts show why they fit, with Change match and Unmatch. Unreadable
  receipts offer Type the details, Add another photo and Read again. Until Ledger has a date,
  total or card, the line under the title says how many photos were added and when; a receipt of
  several photos says "N photos, one receipt" beside its page strip (files, once one is a PDF).
  Correct and Type the details
  put Cancel and Save beside What Ledger read, and the status card steps aside until the
  correction is saved or cancelled; a failed save keeps what was typed. A PDF has no picture: it
  shows as a PDF tile in the inbox and on its page, where Download PDF saves the file as it was
  uploaded. Ledger never opens an uploaded file in a browser tab.
- **Transactions**: a matched charge shows a receipt icon beside its amount, and its detail
  window has a Receipt section with View picture and Unmatch. An unmatched charge offers
  the open receipts whose own page lists it as a charge to pick (the same date window and
  money-in or money-out rules; cash, other-tender and unreadable receipts are not offered),
  and Add a receipt only to people who can edit. A receipt that may be a duplicate, or whose
  card belongs to another account, says so and offers Open receipt instead of Attach. Editing
  the charge's date, amount, description or store asks again while the window stays open.
- **Settings > Receipts**: read-only reader status. There are no toggles.

`node e2e/receipt-screens.cjs /absolute/verification-evidence /absolute/new-output` runs against a
running launch in a local Chrome (install `playwright-core` in a scratch prefix and set
`NODE_PATH`). Set `CAPTURE_THEME=dark` for the dark set. It adds two charges to the sample data,
so use a fresh launch for each run, and clean the launch up afterwards. As the owner it checks
the inbox bands, sidebar badge, Status filter and search; a receipt with two fitting charges,
none preselected and Attach disabled until a pick; the matched card's Change match and Unmatch,
with no link to search Transactions; the transaction's receipt icon, Receipt section and Unmatch,
and the suggestion that comes back after Unmatch; Type the details on the unreadable receipt, with
the status card gone and Cancel and Save beside What Ledger read at both widths; Set aside and Delete; a PDF receipt's tile in the inbox and on its page, and
that Download PDF saves the exact uploaded file without opening a tab; a receipt of two blank
photos, titled Unreadable photo in the inbox and on its page, with "2 photos · added <time>" under its title and "2 photos, one receipt" beside its page
strip at both widths, then deleted again; and Settings > Receipts.
It then signs in as the sample member, who can edit, and checks the inbox offers Add receipt.

It does not check these; try them by hand on the same launch:

1. Open a charge a receipt fits and keep its window open. Change the charge's date by a week:
   the suggestion and its Attach go away. Change it back and they return.
2. Type the details of a second receipt with the same store, date and total: the suggestion
   says Possible duplicate and offers Open receipt instead of Attach. A receipt whose card
   number belongs to another account says Different card the same way.
3. Turn off Edit transactions for the sample member, then sign in as them: Receipts, its
   inbox and pictures show, with no Add receipt, Attach or Settings > Receipts.

Split by item is not part of these screens yet.
