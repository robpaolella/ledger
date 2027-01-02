import Database from 'better-sqlite3';

/**
 * Migration: receipt_items.after_subtotal, 1 for a fee the receipt prints below its subtotal (the subtotal
 * does not include it), 0 for every other line. Purely additive: it adds one column with a default, so every
 * stored line reads as it did (above the subtotal) and no row is rewritten. A second boot finds the column
 * and does nothing, and a later migration that names the same column skips it the same way.
 */
export function migrateReceiptAfterSubtotal(sqlite: Database.Database): void {
  const have = (sqlite.prepare('PRAGMA table_info(receipt_items)').all() as { name: string }[]).some((c) => c.name === 'after_subtotal');
  if (!have) sqlite.exec('ALTER TABLE receipt_items ADD COLUMN after_subtotal INTEGER NOT NULL DEFAULT 0');
}
