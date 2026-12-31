import Database from 'better-sqlite3';

/**
 * Migration: splitting a matched charge by its receipt's items. It adds five columns to receipt_matches,
 * one to receipt_split_before, one to receipt_items, three tables, four indexes and one trigger, and rewrites no existing row
 * (a snapshot row a development build saved is only tied to its charge), so it
 * is safe on a fresh database, on a v1.0.2 upgrade and on one the earlier receipt migrations already
 * ran on, and a second boot is a no-op.
 *
 *  - receipt_item_memory: the category a person (or a reviewed split) gave an item at a store, so
 *    the same item at the same store is categorized without asking again. Both keys are the
 *    normalized spellings in services/receiptSplit.ts.
 *  - receipt_matches.split_kind / split_json: what the receipt made on the charge ('split' with its
 *    legs as written, or 'category' with the one category it set), kept so Unmatch removes exactly
 *    that and a later hand edit is recognized and left alone. split_declined: the person undid the
 *    split, so it is not made again by itself. review_owned: the Review item the split opened is still
 *    the split's to close (a person acting on it clears this for good). split_unsupported: a split was taken
 *    back because the receipt no longer explains the charge, so the receipt stays under Needs you even
 *    with Split by item automatically off.
 *  - receipt_items.after_subtotal: the line is a fee the receipt prints below its subtotal, so the subtotal
 *    does not count it (0 for every line already stored, which is how they were read).
 *  - receipt_split_before: the category (one 'category' row) or split legs (one 'leg' row each) the
 *    charge had before the receipt replaced them, which Undo split and Unmatch put back. They are real
 *    rows, not JSON, so deleting a category or merchant they name is refused or repointed
 *    like any other reference instead of leaving a snapshot that can no longer be restored; each is
 *    tied to the charge it was taken from (transaction_id), so a receipt matched to another charge never
 *    touches it, and it goes with that charge or the receipt, and when Unmatch or a hand edit ends the
 *    receipt's claim on that charge.
 *
 * Rolling back to code from before this migration: that code's Unmatch deletes the match without
 * restoring the charge, so a delete of a match that still holds a receipt-made split copies what it
 * held into receipt_split_unmatched (the trigger below), and no snapshot is deleted when only the
 * match goes. The older code's category delete fails on the foreign key to a kept snapshot while it
 * stands (a 500 that changes nothing). On the next boot after the upgrade, recoverUnmatchedSplits
 * (services/receiptSplit.ts) gives the charge what Unmatch would have: the earlier category or
 * split returns if the charge still reads as the receipt wrote it, a charge a person edited is left
 * alone, and the saved rows go; a Review item stays as it is, since older code never recorded who took it over.
 * The step first takes the verified safety copy the other row-deleting migrations take, and if that
 * fails it changes nothing (a charge with saved rows waiting is not split again by a receipt until
 * the next start). Deleting the charge or the receipt drops the rows with it.
 */
function addColumn(sqlite: Database.Database, table: string, column: string, definition: string): void {
  const have = (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  if (!have) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function migrateReceiptSplits(sqlite: Database.Database): void {
  addColumn(sqlite, 'receipt_matches', 'split_kind', 'TEXT');
  addColumn(sqlite, 'receipt_matches', 'split_json', 'TEXT');
  addColumn(sqlite, 'receipt_matches', 'split_declined', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(sqlite, 'receipt_matches', 'review_owned', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(sqlite, 'receipt_matches', 'split_unsupported', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(sqlite, 'receipt_items', 'after_subtotal', 'INTEGER NOT NULL DEFAULT 0');
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS receipt_item_memory (
      store_key TEXT NOT NULL,
      item_key TEXT NOT NULL,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (store_key, item_key)
    );

    CREATE TABLE IF NOT EXISTS receipt_split_before (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
      transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('category', 'leg')),
      category_id INTEGER NOT NULL REFERENCES categories(id),
      merchant_id INTEGER REFERENCES merchants(id),
      amount REAL NOT NULL DEFAULT 0,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_receipt ON receipt_split_before(receipt_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_category ON receipt_split_before(category_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_merchant ON receipt_split_before(merchant_id);
    CREATE TABLE IF NOT EXISTS receipt_split_unmatched (
      receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      split_json TEXT NOT NULL,
      PRIMARY KEY (receipt_id, transaction_id)
    );
    DROP TRIGGER IF EXISTS receipt_split_before_cleanup;
    CREATE TRIGGER IF NOT EXISTS receipt_split_unmatched_keep BEFORE DELETE ON receipt_matches
    WHEN OLD.split_json IS NOT NULL AND EXISTS (SELECT 1 FROM transactions WHERE id = OLD.transaction_id) AND EXISTS (SELECT 1 FROM receipts WHERE id = OLD.receipt_id)
    BEGIN
      INSERT OR REPLACE INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (OLD.receipt_id, OLD.transaction_id, OLD.split_json);
    END;
    DROP TRIGGER IF EXISTS receipt_split_before_charge_deleted;
  `);
  // A database a development build already migrated has snapshot rows without their charge: tie them to the one they were taken from.
  addColumn(sqlite, 'receipt_split_before', 'transaction_id', 'INTEGER REFERENCES transactions(id) ON DELETE CASCADE');
  sqlite.exec(`
    UPDATE receipt_split_before SET transaction_id = COALESCE(
      (SELECT transaction_id FROM receipt_matches m WHERE m.receipt_id = receipt_split_before.receipt_id),
      (SELECT transaction_id FROM receipt_split_unmatched u WHERE u.receipt_id = receipt_split_before.receipt_id LIMIT 1))
    WHERE transaction_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_txn ON receipt_split_before(transaction_id);
  `);
}
