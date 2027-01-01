import type Database from 'better-sqlite3';
import { normalizeMerchantName } from './merchantNormalize.js';

/**
 * What a household has told Ledger about an item at a store: the category a person (or a reviewed
 * split) gave it, so the same item at the same store is categorized without asking again. Both keys
 * are normalized spellings, so "DOVE DEO STICK 00123456" and "Dove Deo Stick" are one item.
 */

export const storeKey = (name: string | null): string => normalizeMerchantName(name).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Long digit runs (UPCs, SKUs) and punctuation are dropped. */
export const itemKey = (description: string): string =>
  description.toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((t) => t && !/^\d{3,}$/.test(t)).join(' ');

export function rememberItem(sqlite: Database.Database, store: string | null, description: string, categoryId: number): void {
  const s = storeKey(store);
  const i = itemKey(description);
  if (!s || !i) return;
  sqlite.prepare(`
    INSERT INTO receipt_item_memory (store_key, item_key, category_id) VALUES (?, ?, ?)
    ON CONFLICT(store_key, item_key) DO UPDATE SET category_id = excluded.category_id, updated_at = CURRENT_TIMESTAMP
  `).run(s, i, categoryId);
}

export function remembered(sqlite: Database.Database, store: string | null, description: string): number | null {
  const s = storeKey(store);
  const i = itemKey(description);
  if (!s || !i) return null;
  const row = sqlite.prepare('SELECT category_id FROM receipt_item_memory WHERE store_key = ? AND item_key = ?').get(s, i) as { category_id: number } | undefined;
  return row?.category_id ?? null;
}
