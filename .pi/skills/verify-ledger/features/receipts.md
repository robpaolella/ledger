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
  receipts offer Type the details, Add another photo and Read again.
- **Transactions**: a matched charge shows a receipt icon beside its amount, and its detail
  window has a Receipt section with View picture and Unmatch. An unmatched charge offers
  the open receipts whose own page lists it as a charge to pick (the same date window and
  money-in or money-out rules; cash, other-tender and unreadable receipts are not offered),
  and Add a receipt only to people who can edit. A receipt that may be a duplicate, or whose
  card belongs to another account, says so and offers Open receipt instead of Attach. Editing
  the charge's date, amount, description or store asks again while the window stays open.
- **Settings > Receipts**: read-only reader status. There are no toggles.

`node e2e/receipt-screens.cjs /absolute/verification-evidence /absolute/new-output` drives all
of the above against a running launch in a local Chrome (install `playwright-core` in a scratch
prefix and set `NODE_PATH`). Set `CAPTURE_THEME=dark` for the dark set. It adds two charges to
the sample data, so use a fresh launch for each run, and clean the launch up afterwards.
Split by item is not part of these screens yet.
