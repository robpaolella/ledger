import Database from 'better-sqlite3';

/**
 * Migration: splitting a matched charge by its receipt's items. It adds five columns to receipt_matches,
 * one to receipt_items, three tables, four indexes and two triggers. It rewrites no existing receipt, charge or
 * match, so it is safe on a fresh database, on a v1.0.2 upgrade and on one the earlier receipt migrations already
 * ran on. A second boot changes no data: it only recreates the two triggers. (A table an earlier development build
 * made with a cascade on the receipt is rebuilt once with all its rows, and in that same first run rows saved
 * without their charge are tied to it when that is certain; later boots never tie them.)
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
 * held into receipt_split_unmatched (receipt_split_unmatched_keep), one row per receipt and charge (two receipts can leave one charge pending), and nothing is
 * deleted with the match. Deleting the receipt afterwards leaves the pending row and the saved rows
 * (their receipt becomes null); deleting a receipt that was not unmatched drops its saved rows
 * (receipt_split_before_receipt_deleted; rows tied to no charge are kept). The older code's category delete fails on the foreign key to a
 * kept snapshot while it stands (a 500 that changes nothing). On the next boot after the upgrade, and
 * only once the verified safety copy exists, recoverUnmatchedSplits (services/receiptSplit.ts) gives the
 * charge what Unmatch would have: the earlier category or split returns if the charge still reads as the
 * receipt wrote it, a charge a person edited is left alone, a Review item is left as it is (older code
 * never recorded who took it over), and the saved rows go. If the copy fails nothing changes, and until
 * recovery runs no receipt may write to that charge nor delete its saved rows. Saved rows nothing can
 * tie to a charge (RECOVERABLE_UNMATCHED) are never touched. Deleting the charge drops everything with it.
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
  // Triggers go first: the tables below are rebuilt when an earlier development build made them with a cascade on the receipt.
  sqlite.exec(`
    DROP TRIGGER IF EXISTS receipt_split_before_cleanup;
    DROP TRIGGER IF EXISTS receipt_split_before_charge_deleted;
    DROP TRIGGER IF EXISTS receipt_split_unmatched_keep;
    DROP TRIGGER IF EXISTS receipt_split_before_receipt_deleted;
    CREATE TABLE IF NOT EXISTS receipt_item_memory (
      store_key TEXT NOT NULL,
      item_key TEXT NOT NULL,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (store_key, item_key)
    );
  `);
  const hadKey = (sqlite.prepare('PRAGMA table_info(receipt_split_before)').all() as { name: string }[]).some((c) => c.name === 'transaction_id');
  const rebuilt = rebuildIfCascading(sqlite, 'receipt_split_before', `
    CREATE TABLE receipt_split_before_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
      transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('category', 'leg')),
      category_id INTEGER NOT NULL REFERENCES categories(id),
      merchant_id INTEGER REFERENCES merchants(id),
      amount REAL NOT NULL DEFAULT 0,
      note TEXT
    )`, 'id, receipt_id, kind, category_id, merchant_id, amount, note', ['transaction_id']);
  rebuildIfCascading(sqlite, 'receipt_split_unmatched', `
    CREATE TABLE receipt_split_unmatched_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      split_json TEXT NOT NULL,
      UNIQUE (receipt_id, transaction_id)
    )`, 'receipt_id, transaction_id, split_json', []);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS receipt_split_before (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
      transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('category', 'leg')),
      category_id INTEGER NOT NULL REFERENCES categories(id),
      merchant_id INTEGER REFERENCES merchants(id),
      amount REAL NOT NULL DEFAULT 0,
      note TEXT
    );
    CREATE TABLE IF NOT EXISTS receipt_split_unmatched (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      split_json TEXT NOT NULL,
      UNIQUE (receipt_id, transaction_id)
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_receipt ON receipt_split_before(receipt_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_category ON receipt_split_before(category_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_merchant ON receipt_split_before(merchant_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_txn ON receipt_split_before(transaction_id);
  `);
  // Once, when rows first learn their charge: a snapshot taken before that belongs to the charge the receipt's current split was made on,
  // else to the one charge an older Unmatch left pending for it. Later splits could never be told apart from it, so a second boot
  // leaves rows still unowned exactly as they are, and recovery and receipt deletion leave them alone.
  if (!hadKey || rebuilt) sqlite.exec(`
    UPDATE receipt_split_before SET transaction_id = COALESCE(
      (SELECT transaction_id FROM receipt_matches m WHERE m.receipt_id = receipt_split_before.receipt_id AND m.split_json IS NOT NULL),
      (SELECT MIN(transaction_id) FROM receipt_split_unmatched u WHERE u.receipt_id = receipt_split_before.receipt_id
         HAVING COUNT(*) = 1 AND NOT EXISTS (SELECT 1 FROM receipt_matches m WHERE m.receipt_id = receipt_split_before.receipt_id AND m.split_json IS NOT NULL)))
    WHERE transaction_id IS NULL AND receipt_id IS NOT NULL;
  `);
  sqlite.exec(`
    CREATE TRIGGER receipt_split_unmatched_keep BEFORE DELETE ON receipt_matches
    WHEN OLD.split_json IS NOT NULL AND EXISTS (SELECT 1 FROM transactions WHERE id = OLD.transaction_id) AND EXISTS (SELECT 1 FROM receipts WHERE id = OLD.receipt_id)
    BEGIN
      INSERT OR REPLACE INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (OLD.receipt_id, OLD.transaction_id, OLD.split_json);
    END;
    CREATE TRIGGER receipt_split_before_receipt_deleted BEFORE DELETE ON receipts
    BEGIN
      DELETE FROM receipt_split_before WHERE receipt_id = OLD.id AND transaction_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM receipt_split_unmatched u WHERE u.receipt_id = OLD.id AND u.transaction_id = receipt_split_before.transaction_id);
    END;
  `);
}

/** Tables an earlier development build made with the receipt's rows cascading away are rebuilt so a pending restore outlives its receipt. */
function rebuildIfCascading(sqlite: Database.Database, table: string, create: string, copy: string, extra: string[]): boolean {
  const fks = sqlite.prepare(`PRAGMA foreign_key_list(${table})`).all() as { table: string; on_delete: string }[];
  const old = fks.find((f) => f.table === 'receipts');
  if (!old || old.on_delete === 'SET NULL') return false;
  const have = new Set((sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  const cols = [copy, ...extra.filter((c) => have.has(c))].join(', ');
  sqlite.transaction(() => {
    sqlite.exec(create);
    sqlite.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table}`);
    sqlite.exec(`DROP TABLE ${table}`);
    sqlite.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
  })();
  return true;
}

/**
 * A charge an older Unmatch left pending whose saved rows can be given back: some row is tied to the charge, or the earlier
 * allocation was empty. Rows nothing could tie to a charge stay put untouched, since restoring "nothing" would strip the
 * receipt's allocation and lose them.
 */
export const RECOVERABLE_UNMATCHED = `
  SELECT u.* FROM receipt_split_unmatched u
  WHERE EXISTS (SELECT 1 FROM receipt_split_before b WHERE b.transaction_id = u.transaction_id)
     OR NOT EXISTS (SELECT 1 FROM receipt_split_before b WHERE b.receipt_id IS u.receipt_id AND b.transaction_id IS NULL)`;
