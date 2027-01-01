import Database from 'better-sqlite3';

/**
 * Migration: receipt tables. Purely additive (CREATE ... IF NOT EXISTS), so it is
 * safe on a fresh database and on a v1.0.2 upgrade, and a second boot is a no-op.
 *
 *  - receipts: one purchase; the typed-or-read values matching looks at live here.
 *  - receipt_files: its pictures/PDF pages. `sha256` is the fingerprint of the bytes
 *    the person uploaded and is UNIQUE, so one file is stored once however it arrives.
 *  - receipt_fields: where each value came from (builtin reader, AI, typed) — typed
 *    values are never overwritten by a later read.
 *  - receipt_items: the lines of the receipt; `taxed` is NULL when the receipt marks none.
 *  - account_card_numbers: extra last-four numbers added to an account by hand (Apple Pay,
 *    replacement or a partner's card). Receipt matching treats them as trusted but writes none;
 *    what a match teaches goes in receipt_card_evidence, which Undo can take back.
 *  - receipt_matches: the link to a transaction plus `before_json`, the transaction's category
 *    and splits when the match was made. Matching changes neither, so nothing restores from it;
 *    what a receipt's split replaced is kept in receipt_split_before (migrate-receipt-splits.ts),
 *    and that is what Undo split and Unmatch put back. Deleting the transaction deletes only
 *    this row, which returns the receipt to the inbox.
 */
export function migrateReceipts(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','cash','aside')),
      read_status TEXT NOT NULL DEFAULT 'queued' CHECK (read_status IN ('queued','reading','read','unreadable','typed')),
      read_error TEXT,
      reader TEXT,
      store_name TEXT,
      purchase_date TEXT,
      total REAL,
      subtotal REAL,
      tax REAL,
      tip REAL,
      card_charge REAL,
      card_last_four TEXT,
      is_refund INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_receipts_state ON receipts(state, read_status);
    CREATE INDEX IF NOT EXISTS idx_receipts_total ON receipts(total);

    CREATE TABLE IF NOT EXISTS receipt_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
      page INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('jpeg','png','webp','pdf')),
      bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      has_preview INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_files_receipt ON receipt_files(receipt_id, page);

    CREATE TABLE IF NOT EXISTS receipt_fields (
      receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('builtin','pdf','ai','typed')),
      confidence REAL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (receipt_id, name)
    );

    CREATE TABLE IF NOT EXISTS receipt_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      receipt_id INTEGER NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      description TEXT NOT NULL,
      quantity REAL,
      amount REAL NOT NULL,
      taxed INTEGER,
      category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      category_source TEXT CHECK (category_source IN ('remembered','ai','typed')),
      source TEXT NOT NULL DEFAULT 'builtin' CHECK (source IN ('builtin','pdf','ai','typed'))
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_items_receipt ON receipt_items(receipt_id, position);

    CREATE TABLE IF NOT EXISTS account_card_numbers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      last_four TEXT NOT NULL CHECK (length(last_four) = 4),
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(account_id, last_four)
    );

    CREATE TABLE IF NOT EXISTS receipt_matches (
      receipt_id INTEGER PRIMARY KEY REFERENCES receipts(id) ON DELETE CASCADE,
      transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      matched_by TEXT NOT NULL DEFAULT 'auto' CHECK (matched_by IN ('auto','manual')),
      confidence REAL,
      clues_json TEXT,
      before_json TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_receipt_matches_txn ON receipt_matches(transaction_id);
  `);
}
