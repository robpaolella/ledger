import type Database from 'better-sqlite3';

/**
 * Migration: receipt_item_memory, the category a person gave an item at a store (keys are the
 * normalized spellings in services/receiptItemMemory.ts). Purely additive: it creates one table if
 * absent and touches no existing row, so it is safe on a fresh database, on a v1.0.2 upgrade and on
 * a second boot. Deleting a category deletes what was remembered for it.
 */
export function migrateReceiptItemMemory(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS receipt_item_memory (
      store_key TEXT NOT NULL,
      item_key TEXT NOT NULL,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (store_key, item_key)
    );
  `);
}
