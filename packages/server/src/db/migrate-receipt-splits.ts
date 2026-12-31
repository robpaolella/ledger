import Database from 'better-sqlite3';

/**
 * Migration: splitting a matched charge by its receipt's items. It adds five columns to receipt_matches and one to
 * receipt_items, creates three tables (receipt_item_memory, receipt_split_before, receipt_split_unmatched) with
 * their indexes, a one-row-at-a-time write guard table (receipt_split_writing), and installs the triggers described
 * below. It rewrites no receipt, charge or match. On first run it can also tie saved earlier rows to their charge when
 * that is certain, and rebuild a table an earlier development build made with a cascade on the receipt, keeping
 * every row. It is safe on a fresh database, on a v1.0.2 upgrade and on one the earlier receipt migrations ran on.
 * A later boot adds nothing and ties no rows (it drops and recreates the triggers), but recovery described at
 * the end can still change a charge on a boot after the first when a record is still owed its restore.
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
 *    like any other reference instead of leaving a snapshot that can no longer be restored; a row is
 *    tied to the charge it was taken from (transaction_id) except rows an earlier build saved without one, which stay
 *    unidentified and are never touched. A receipt matched to another charge never touches a tied row. A tied row goes with its
 *    charge, or with its receipt unless a pending record keeps it, and when Unmatch, Undo or a hand edit ends the receipt's
 *    claim on that charge (unless the charge has a pending record).
 *
 * Everything below the added columns runs as one transaction.
 * Rolling back to code from before this migration: that code's Unmatch deletes the match without
 * restoring the charge, so a delete of a match that still holds a receipt-made split copies what it
 * held into receipt_split_unmatched (receipt_split_unmatched_keep), one record per receipt and charge, and nothing is
 * deleted with the match. Deleting a receipt keeps its pending record and its saved rows (the receipt link becomes null);
 * deleting one that was not unmatched drops its saved rows (receipt_split_before_receipt_deleted; rows tied to no charge are kept), except that a receipt
 * whose split sits on a charge that already has a pending record is journaled there first, so the replacement and the earlier split both stay on record.
 * Undo, Unmatch and refresh of such a receipt do the same (undoReceiptSplit), and a charge with two or more records is never restored.
 * The older code's category delete fails on the foreign key to a kept snapshot while it stands (a 500 that changes nothing).
 * On the next boot after the upgrade, and only once the verified safety copy exists, recoverUnmatchedSplits
 * (services/receiptSplit.ts) attempts to give a charge what Unmatch would have: the earlier category or split returns if the charge still
 * reads as the receipt wrote it, a charge a person edited is left alone (its saved rows and record are then deleted), a Review item is left as it is (older code never
 * recorded who took it over), and the saved rows go. Recovery acts only on a charge with exactly one record and no other
 * receipt's split on it (RECOVERABLE_UNMATCHED); anything else stays untouched, still holding the charge against receipt writes,
 * and so does an unrecoverable record. Any real change to a charge holding a receipt's allocation, live or pending, marks that record edited (receipt_split_pending_edit_*), even in the older app, so putting the values back later never makes it look untouched; the record stays until recovery, which then leaves the charge as the household has it and deletes the record. Saved rows nothing can tie to a charge never change. Deleting the charge drops everything with it.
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
  // Schema, first-time ownership and triggers commit together: a stop between them would leave the charge key present with nothing ever tying the rows to it.
  sqlite.transaction(() => migrateReceiptSplitTables(sqlite))();
}

function migrateReceiptSplitTables(sqlite: Database.Database): void {
  // Triggers go first: the tables below are rebuilt when an earlier development build made them with a cascade on the receipt.
  sqlite.exec(`
    DROP TRIGGER IF EXISTS receipt_split_before_cleanup;
    DROP TRIGGER IF EXISTS receipt_split_before_charge_deleted;
    DROP TRIGGER IF EXISTS receipt_split_unmatched_keep;
    DROP TRIGGER IF EXISTS receipt_split_before_receipt_deleted;
    DROP TRIGGER IF EXISTS receipt_split_pending_edit_legs_u;
    DROP TRIGGER IF EXISTS receipt_split_pending_edit_legs_d;
    DROP TRIGGER IF EXISTS receipt_split_pending_edit_legs_i;
    DROP TRIGGER IF EXISTS receipt_split_pending_edit_txn;
    CREATE TABLE IF NOT EXISTS receipt_item_memory (
      store_key TEXT NOT NULL,
      item_key TEXT NOT NULL,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (store_key, item_key)
    );
  `);
  const hadKey = (sqlite.prepare('PRAGMA table_info(receipt_split_before)').all() as { name: string }[]).some((c) => c.name === 'transaction_id');
  rebuildIfCascading(sqlite, 'receipt_split_before', `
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
  // Once, when the column first appears: a snapshot taken before that belongs to the charge the receipt's current split was made on,
  // else to the one charge an older Unmatch left pending for it. Later splits could never be told apart from it, so any later boot
  // (and a table rebuild) leaves rows still unowned exactly as they are, and recovery and receipt deletion leave them alone.
  if (!hadKey) sqlite.exec(`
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
      INSERT OR IGNORE INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (OLD.receipt_id, OLD.transaction_id, OLD.split_json);
    END;
    CREATE TRIGGER receipt_split_before_receipt_deleted BEFORE DELETE ON receipts
    BEGIN
      INSERT OR IGNORE INTO receipt_split_unmatched (receipt_id, transaction_id, split_json)
        SELECT m.receipt_id, m.transaction_id, m.split_json FROM receipt_matches m
        WHERE m.receipt_id = OLD.id AND m.split_json IS NOT NULL
          AND EXISTS (SELECT 1 FROM receipt_split_unmatched u WHERE u.transaction_id = m.transaction_id AND u.receipt_id IS NOT m.receipt_id);
      DELETE FROM receipt_split_before WHERE receipt_id = OLD.id AND transaction_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM receipt_split_unmatched u WHERE u.receipt_id = OLD.id AND u.transaction_id = receipt_split_before.transaction_id);
    END;
  `);
  // Whoever writes a charge that holds a receipt's allocation, live or pending (the older app included), takes it over, even if the
  // values are later put back; only a write that really changes something counts, and the receipt's own writes (receipt_split_writing) never do.
  sqlite.exec('CREATE TABLE IF NOT EXISTS receipt_split_writing (id INTEGER PRIMARY KEY AUTOINCREMENT)');
  const own = (txn: string) => `UPDATE receipt_split_unmatched SET split_json = json_set(split_json, '$.edited', json('true')) WHERE transaction_id = ${txn};
      UPDATE receipt_matches SET split_json = json_set(split_json, '$.edited', json('true')) WHERE transaction_id = ${txn} AND split_json IS NOT NULL;`;
  const idle = 'NOT EXISTS (SELECT 1 FROM receipt_split_writing)';
  if (hasTable(sqlite, 'transaction_splits')) sqlite.exec(`
    CREATE TRIGGER receipt_split_pending_edit_legs_u AFTER UPDATE ON transaction_splits
    WHEN ${idle} AND (OLD.category_id IS NOT NEW.category_id OR OLD.amount IS NOT NEW.amount OR OLD.merchant_id IS NOT NEW.merchant_id OR OLD.note IS NOT NEW.note)
    BEGIN ${own('NEW.transaction_id')} END;
    CREATE TRIGGER receipt_split_pending_edit_legs_d AFTER DELETE ON transaction_splits WHEN ${idle}
    BEGIN ${own('OLD.transaction_id')} END;
    CREATE TRIGGER receipt_split_pending_edit_legs_i AFTER INSERT ON transaction_splits WHEN ${idle}
    BEGIN ${own('NEW.transaction_id')} END;
    CREATE TRIGGER receipt_split_pending_edit_txn AFTER UPDATE OF category_id, amount ON transactions
    WHEN ${idle} AND (OLD.category_id IS NOT NEW.category_id OR OLD.amount IS NOT NEW.amount)
    BEGIN ${own('NEW.id')} END;
  `);
}

const hasTable = (sqlite: Database.Database, name: string): boolean => !!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** Tables an earlier development build made with the receipt's rows cascading away are rebuilt so a pending restore outlives its receipt. */
function rebuildIfCascading(sqlite: Database.Database, table: string, create: string, copy: string, extra: string[]): void {
  const fks = sqlite.prepare(`PRAGMA foreign_key_list(${table})`).all() as { table: string; on_delete: string }[];
  const old = fks.find((f) => f.table === 'receipts');
  // An earlier build also made the pending table unique on the charge alone, which could only keep one of two receipts' records.
  const onlyChargeUnique = (sqlite.prepare(`PRAGMA index_list(${table})`).all() as { name: string; unique: number }[])
    .some((ix) => ix.unique === 1 && (sqlite.prepare(`PRAGMA index_info(${ix.name})`).all() as { name: string }[]).map((c) => c.name).join() === 'transaction_id');
  if (!onlyChargeUnique && (!old || old.on_delete === 'SET NULL')) return;
  const have = new Set((sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  const cols = [copy, ...extra.filter((c) => have.has(c))].join(', ');
  sqlite.transaction(() => {
    sqlite.exec(create);
    sqlite.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table}`);
    sqlite.exec(`DROP TABLE ${table}`);
    sqlite.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
  })();
}

/**
 * A pending record whose saved rows can be given back. Only a charge with exactly one record qualifies, and only while no other
 * receipt's split is on it: with two records, or a replacement already written, nothing says which saved allocation is the
 * household's, so they all stay as they are. Its rows are the ones tied to this receipt and charge, or the earlier allocation
 * was empty. Rows nothing could tie to a charge are never touched: restoring "nothing" would strip the receipt's allocation and lose them.
 */
export const RECOVERABLE_UNMATCHED = `
  SELECT u.* FROM receipt_split_unmatched u
  WHERE (SELECT COUNT(*) FROM receipt_split_unmatched x WHERE x.transaction_id = u.transaction_id) = 1
    AND NOT EXISTS (SELECT 1 FROM receipt_matches m WHERE m.transaction_id = u.transaction_id AND m.split_json IS NOT NULL)
    AND (EXISTS (SELECT 1 FROM receipt_split_before b WHERE b.receipt_id IS u.receipt_id AND b.transaction_id = u.transaction_id)
      OR NOT EXISTS (SELECT 1 FROM receipt_split_before b WHERE b.receipt_id IS u.receipt_id AND b.transaction_id IS NULL))`;
