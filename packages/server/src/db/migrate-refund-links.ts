import Database from 'better-sqlite3';

/**
 * Migration: refund_links — which purchase a credit refunds. Add-only: it
 * creates one table and its indexes, and never rewrites or deletes a row of any
 * existing table, so it is safe on a live database and on a fresh one.
 *
 * Both rows stay in `transactions` in their own month with their own amount; a
 * link only records the pairing. One purchase can have many refunds (their
 * amounts total at most the purchase's, checked where links are written), and a
 * refund links to one purchase.
 *
 * `status` keeps a pair the person pulled apart as 'declined' so it is never
 * suggested again. A declined row with a NULL purchase means "none of the
 * suggestions was right" for that credit, which stops Ledger asking again.
 * `category_before` is the credit's category before pairing copied one onto it
 * (NULL when it had none), which Unlink restores while the credit still has
 * `category_copied`, the category pairing gave it. `confidence_before` and
 * `review_before` keep how sure that earlier category was and whether it still
 * owed a person's review, so Unlink can give both back. Idempotent.
 */
export function migrateRefundLinks(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS refund_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
      refund_transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
      amount REAL NOT NULL,                     -- positive: how much of the purchase this refund covers
      linked_by TEXT NOT NULL DEFAULT 'auto',   -- auto | manual
      status TEXT NOT NULL DEFAULT 'linked',    -- linked | declined
      category_before INTEGER REFERENCES categories(id) ON DELETE SET NULL,
      category_copied INTEGER REFERENCES categories(id) ON DELETE SET NULL, -- the category pairing gave the credit; NULL when it changed nothing
      confidence_before REAL,                   -- the credit's category confidence before pairing copied a category
      review_before INTEGER,                    -- 1 when that earlier category still awaited review
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      unlinked_at TEXT
    );
    -- A credit is paired with one purchase at a time.
    CREATE UNIQUE INDEX IF NOT EXISTS refund_links_refund_idx
      ON refund_links(refund_transaction_id) WHERE status = 'linked';
    -- One verdict per pair: re-linking a declined pair flips this row back.
    CREATE UNIQUE INDEX IF NOT EXISTS refund_links_pair_idx
      ON refund_links(purchase_transaction_id, refund_transaction_id)
      WHERE purchase_transaction_id IS NOT NULL;
    -- One "none of these" per credit.
    CREATE UNIQUE INDEX IF NOT EXISTS refund_links_none_idx
      ON refund_links(refund_transaction_id) WHERE purchase_transaction_id IS NULL;
    CREATE INDEX IF NOT EXISTS refund_links_purchase_idx
      ON refund_links(purchase_transaction_id) WHERE status = 'linked';
  `);
  // Databases that ran the first version of this migration lack the two columns.
  const cols = (sqlite.prepare("PRAGMA table_info('refund_links')").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('confidence_before')) sqlite.exec('ALTER TABLE refund_links ADD COLUMN confidence_before REAL');
  if (!cols.includes('review_before')) sqlite.exec('ALTER TABLE refund_links ADD COLUMN review_before INTEGER');
}
