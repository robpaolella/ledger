import type Database from 'better-sqlite3';
import { aiDigitsOnly } from './receiptCards.js';

/** Data access shared by the receipt routes and the reader. */

export type FieldSource = 'builtin' | 'pdf' | 'ai' | 'typed';

/** Receipt field name -> column. Every column here also has a row in receipt_fields recording its source. */
export const FIELD_COLUMNS = {
  storeName: 'store_name',
  purchaseDate: 'purchase_date',
  total: 'total',
  subtotal: 'subtotal',
  tax: 'tax',
  tip: 'tip',
  cardCharge: 'card_charge',
  cardLastFour: 'card_last_four',
  cardBrand: 'card_brand',
  wallet: 'wallet',
  tender: 'tender',
  isRefund: 'is_refund',
} as const;
export type FieldName = keyof typeof FIELD_COLUMNS;
export type FieldValues = Partial<Record<FieldName, string | number | boolean | null>>;

/**
 * Write field values with their source. A value a person typed is never replaced by a
 * reader (`source` other than 'typed'), so a reread cannot undo a correction.
 */
export function applyFields(
  sqlite: Database.Database, receiptId: number, values: FieldValues, source: FieldSource,
  confidence: Record<string, number> = {},
): void {
  const typedNames = new Set(
    (sqlite.prepare("SELECT name FROM receipt_fields WHERE receipt_id = ? AND source = 'typed'").all(receiptId) as { name: string }[])
      .map((r) => r.name),
  );
  const setField = sqlite.prepare(`
    INSERT INTO receipt_fields (receipt_id, name, source, confidence) VALUES (?, ?, ?, ?)
    ON CONFLICT(receipt_id, name) DO UPDATE SET source = excluded.source, confidence = excluded.confidence, updated_at = CURRENT_TIMESTAMP
  `);
  sqlite.transaction(() => {
    for (const [name, value] of Object.entries(values) as [FieldName, FieldValues[FieldName]][]) {
      const column = FIELD_COLUMNS[name];
      if (!column || value === undefined) continue;
      if (source !== 'typed' && typedNames.has(name)) continue;
      const stored = typeof value === 'boolean' ? (value ? 1 : 0) : value;
      sqlite.prepare(`UPDATE receipts SET ${column} = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(stored, receiptId);
      setField.run(receiptId, name, source, confidence[name] ?? null);
    }
  })();
}

export interface ItemInput {
  description: string;
  quantity?: number | null;
  amount: number;
  taxed?: boolean | null;
  /** A fee printed below the receipt's subtotal, which the subtotal does not include. */
  afterSubtotal?: boolean;
  categoryId?: number | null;
  categorySource?: 'remembered' | 'ai' | 'typed' | null;
  /** Who read this line, when it differs from the list's source (a model-read line beside built-in ones). */
  source?: FieldSource;
}

/**
 * Replace a receipt's item lines. A person's list is recorded as a typed 'items' field, so it
 * stays theirs even when they emptied it on purpose.
 */
export function replaceItems(sqlite: Database.Database, receiptId: number, items: ItemInput[], source: FieldSource): void {
  const insert = sqlite.prepare(`
    INSERT INTO receipt_items (receipt_id, position, description, quantity, amount, taxed, category_id, category_source, source, after_subtotal)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  sqlite.transaction(() => {
    sqlite.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(receiptId);
    items.forEach((it, i) => insert.run(
      receiptId, i, it.description, it.quantity ?? null, it.amount,
      it.taxed === undefined || it.taxed === null ? null : it.taxed ? 1 : 0,
      it.categoryId ?? null, it.categoryId ? (it.categorySource ?? null) : null, it.source ?? source, it.afterSubtotal ? 1 : 0,
    ));
    if (source === 'typed') {
      sqlite.prepare(`
        INSERT INTO receipt_fields (receipt_id, name, source) VALUES (?, 'items', 'typed')
        ON CONFLICT(receipt_id, name) DO UPDATE SET source = 'typed', updated_at = CURRENT_TIMESTAMP
      `).run(receiptId);
    }
    sqlite.prepare('UPDATE receipts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(receiptId);
  })();
}

export function hasTypedItems(sqlite: Database.Database, receiptId: number): boolean {
  return sqlite.prepare("SELECT 1 FROM receipt_fields WHERE receipt_id = ? AND name = 'items' AND source = 'typed'").get(receiptId) !== undefined
    || sqlite.prepare("SELECT 1 FROM receipt_items WHERE receipt_id = ? AND source = 'typed' LIMIT 1").get(receiptId) !== undefined;
}

/**
 * Forget what a reader found, because the pictures it read have changed. Typed values and a
 * typed item list stay; the receipt is marked for reading again.
 */
export function resetReading(sqlite: Database.Database, receiptId: number): void {
  sqlite.transaction(() => {
    // A pick or confirmation made while the digits were only the AI's guess was never about verified digits: drop it before the guess's source is forgotten, so a later built-in read of the same number cannot revive it.
    sqlite.prepare(`UPDATE receipt_matches SET card_decision = NULL, card_decision_digits = NULL
      WHERE receipt_id = ? AND EXISTS (SELECT 1 FROM receipts x WHERE x.id = receipt_matches.receipt_id AND ${aiDigitsOnly('x')})`).run(receiptId);
    sqlite.prepare(`DELETE FROM receipt_card_evidence WHERE receipt_id = ? AND EXISTS (SELECT 1 FROM receipts x WHERE x.id = receipt_card_evidence.receipt_id AND ${aiDigitsOnly('x')})`).run(receiptId);
    const names = (sqlite.prepare("SELECT name FROM receipt_fields WHERE receipt_id = ? AND source != 'typed'").all(receiptId) as { name: FieldName }[]);
    for (const { name } of names) {
      const column = FIELD_COLUMNS[name];
      if (column) sqlite.prepare(`UPDATE receipts SET ${column} = ${column === 'is_refund' ? '0' : 'NULL'} WHERE id = ?`).run(receiptId);
    }
    sqlite.prepare("DELETE FROM receipt_fields WHERE receipt_id = ? AND source != 'typed'").run(receiptId);
    // What a match learned from digits that were just discarded is withdrawn with them; digits a person typed stay. A person's pick or confirmation stays too, with the brand it was recorded with: the reread keeps it for the same number and withdraws it for another.
    sqlite.prepare("DELETE FROM receipt_card_evidence WHERE receipt_id = ? AND how NOT IN ('picked', 'confirmed') AND last_four IS NOT (SELECT card_last_four FROM receipts WHERE id = ?)").run(receiptId, receiptId);
    if (!hasTypedItems(sqlite, receiptId)) sqlite.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(receiptId);
    sqlite.prepare("UPDATE receipts SET read_status = 'queued', read_error = NULL, reader = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(receiptId);
  })();
}
