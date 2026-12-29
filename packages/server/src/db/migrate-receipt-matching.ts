import Database from 'better-sqlite3';

/**
 * Migration: what receipt matching learns. Purely additive, so it is safe on a fresh database,
 * on a v1.0.2 upgrade and on one the storage migration already ran on, and a second boot is a no-op.
 *
 *  - receipts.card_brand / receipts.wallet: what the reader saw printed (VISA, APPLE PAY, ...).
 *    Hints only; the reader can misread them, so matching never lets them contradict.
 *  - receipt_card_evidence: one row per matched receipt saying which digits it printed, which
 *    account it matched and how the match was made. A card number is trusted from these rows
 *    (see services/receiptCards.ts), never from a counter, so undoing a match forgets what only
 *    that match taught.
 *  - receipt_card_refusals: "Not this card" - automatic matching never learns these digits for
 *    that account again.
 *  - A trigger deletes a receipt's evidence whenever its match row goes (unmatch, Undo, Change
 *    match, deleting the transaction), including cascades, so no code path can forget to.
 *    Deleting the receipt cascades to its evidence directly.
 */
function addColumn(sqlite: Database.Database, table: string, column: string, definition: string): void {
  const have = (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
  if (!have) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export function migrateReceiptMatching(sqlite: Database.Database): void {
  addColumn(sqlite, 'receipts', 'card_brand', 'TEXT');
  addColumn(sqlite, 'receipts', 'wallet', 'TEXT');
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS receipt_card_evidence (
      receipt_id INTEGER PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      last_four TEXT NOT NULL CHECK (length(last_four) = 4),
      brand TEXT,
      how TEXT NOT NULL CHECK (how IN ('auto','picked','confirmed','typed')),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_card_evidence_card ON receipt_card_evidence(last_four, account_id);

    CREATE TABLE IF NOT EXISTS receipt_card_refusals (
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      last_four TEXT NOT NULL CHECK (length(last_four) = 4),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (account_id, last_four)
    );

    CREATE TRIGGER IF NOT EXISTS trg_receipt_match_forgets_card
    AFTER DELETE ON receipt_matches
    BEGIN
      DELETE FROM receipt_card_evidence WHERE receipt_id = OLD.receipt_id;
    END;
  `);
}
