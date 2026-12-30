# Transactions and import

## Sub-features

- Transaction search, account/type/category/date filters, pagination, manual add/edit.
- Splits, refunds, transfers, bulk editing and deletion (role-dependent).
- CSV upload/mapping/review/import; duplicate and transfer detection; bank-sync tab.

## How to get to it (user POV)

Desktop: Transactions or Import in the sidebar. Dashboard also has Transaction
and View All. Phone: Transactions tab and floating + Transaction; More → Import.
Routes are `/transactions`, `/import`, and `/` for the dashboard entry points.

## Driving it with chrome-devtools-axi

- As John, snapshot Transactions. Fill **Search transactions...** with `Costco`;
  expect matching rows/cards; clear it, select All Time, and record the displayed total.
  It is about 150 rows per month across nine months, with the launch month through today.
- Choose **Add Transaction** (phone: **+ Transaction**), fill the visible account,
  date, description, category and amount controls. Use a unique synthetic description.
  Save, search for it, reload, and reopen it: all entered values must persist.
- Open **Amazon — Mixed Order** to inspect split categories. Search **Amazon Refund**
  to confirm a negative expense remains an expense, not income. Those seeded credits
  were inserted before refund pairing existed and stay **Not paired** (Filters, Refunds);
  only a credit that arrives later is paired or asked about.
- Import: choose CSV, upload a synthetic CSV saved under the evidence folder via
  `upload @<current-file-input-ref> <path>`, map date/description/amount columns,
  select a seeded account, review category/duplicate/transfer flags, then import.
  Return to Transactions and find the new rows. Repeat the CSV to prove duplicate
  handling. Use a tiny file, e.g. Date,Description,Amount with one synthetic purchase.
- Refund pairing (credits are assessed when they are added, imported or synced, not when edited).
  With synthetic data: add a purchase (`Refund Demo Shop`, 25.00, an expense category), then a credit
  of -25.00 on the same account and seller. It is paired by itself: Transactions shows
  **Refund** on the credit and **Refunded** on the purchase, and the credit takes the purchase's
  category. Add a second 25.00 `Refund Demo Shop` purchase first and the credit instead becomes a
  Review item, reason **Possible refund**, with up to three nearest candidates, **Find another
  purchase** and **None of these**. Approve all must leave it. To reach a split purchase, add a
  purchase and use **Split**; a credit equal to one part takes that part's category. Check the
  Refund section in the panel (Pair, Change purchase, Unlink), Filters, Refunds (Need you, Paired,
  Not paired), and Settings, Rules, **Pair sure refunds by itself** (admin only; off turns sure cases
  into questions). Unlink restores the earlier category and the pair is never suggested again.
- Bank-sync arrival (the sample feeds use `demo://` addresses and cannot sync): with the app running,
  take `database` from the launch's `run.json` (the launcher's own scratch file, never `data/`), save a
  throwaway script under the evidence folder, and run it with
  `DATABASE_PATH=<that file> npx tsx <script>` from `packages/server`. It calls the production
  `commitSync({ transactions: [...] })` from `src/services/simplefinSync.ts` with synthetic rows
  (`simplefinId`, `accountId` of a seeded account, `date`, `description`, `rawDescription`, `amount`,
  optional `categoryId`): a purchase and an equal credit give a paired refund; two equal purchases and
  a credit give a Possible refund question. Reload Transactions and Review and check the tags, the
  Review count in the badge, chip and strip, and that no standalone Refunds header chip or phone strip
  from the unbuilt layout appears. For an Amazon conflict, add a refund charge whose card contradicts
  the credit's account in the same way; the credit must read as a question, never **Refund**.
- As member, Add Transaction remains available; Bulk Edit/delete must not be available.
  Capture the allowed and restricted states rather than treating hidden controls as errors.

## Gotchas

Use All Time or a month in the nine-month window ending at the launch month for seed data. Select category type,
not amount sign, to distinguish income/expense. Bank and card CSV signs differ;
include parenthesized negatives if changing import parsing. Never upload real CSVs
or configure SimpleFIN. Transfers and splits need their own proof when touched;
this starter recipe is not a substitute for the reimbursement-splits e2e check.
