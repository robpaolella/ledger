import Database from 'better-sqlite3';

/**
 * Migration: splitting a matched charge by its receipt's items. Purely additive, so it is safe on a
 * fresh database, on a v1.0.2 upgrade and on one the earlier receipt migrations already ran on, and
 * a second boot is a no-op. Nothing existing is rewritten.
 *
 *  - receipt_item_memory: the category a person (or a reviewed split) gave an item at a store, so
 *    the same item at the same store is categorized without asking again. Both keys are the
 *    normalized spellings in services/receiptSplit.ts.
 *  - receipt_matches.split_kind / split_json: what the receipt made on the charge ('split' with its
 *    legs as written, or 'category' with the one category it set), kept so Unmatch removes exactly
 *    that and a later hand edit is recognized and left alone. split_declined: the person undid the
 *    split, so it is not made again by itself. review_taken: a person acted on the Review item, so
 *    the receipt never closes it, whatever the split does afterward.
 *  - receipt_split_before: the category (one 'category' row) or split legs (one 'leg' row each) the
 *    charge had before the receipt replaced them, which Undo split and Unmatch put back. They are real
 *    rows, not JSON, so deleting a category or merchant they name is refused or repointed
 *    like any other reference instead of leaving a snapshot that can no longer be restored; they go
 *    with the match.
 */
function addColumn(sqlite: Database.Database, table: string, column: string, definition: string): void {
  const have = (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  if (!have) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function migrateReceiptSplits(sqlite: Database.Database): void {
  addColumn(sqlite, 'receipt_matches', 'split_kind', 'TEXT');
  addColumn(sqlite, 'receipt_matches', 'split_json', 'TEXT');
  addColumn(sqlite, 'receipt_matches', 'split_declined', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(sqlite, 'receipt_matches', 'review_taken', 'INTEGER NOT NULL DEFAULT 0');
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
      kind TEXT NOT NULL CHECK (kind IN ('category', 'leg')),
      category_id INTEGER NOT NULL REFERENCES categories(id),
      merchant_id INTEGER REFERENCES merchants(id),
      amount REAL NOT NULL DEFAULT 0,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_receipt ON receipt_split_before(receipt_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_category ON receipt_split_before(category_id);
    CREATE INDEX IF NOT EXISTS idx_receipt_split_before_merchant ON receipt_split_before(merchant_id);
    CREATE TRIGGER IF NOT EXISTS receipt_split_before_cleanup AFTER DELETE ON receipt_matches
    BEGIN
      DELETE FROM receipt_split_before WHERE receipt_id = OLD.receipt_id;
    END;
  `);
}
