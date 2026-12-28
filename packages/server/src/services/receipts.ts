import type Database from 'better-sqlite3';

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
  categoryId?: number | null;
  categorySource?: 'remembered' | 'ai' | 'typed' | null;
}

/** Replace a receipt's item lines. */
export function replaceItems(sqlite: Database.Database, receiptId: number, items: ItemInput[], source: FieldSource): void {
  const insert = sqlite.prepare(`
    INSERT INTO receipt_items (receipt_id, position, description, quantity, amount, taxed, category_id, category_source, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  sqlite.transaction(() => {
    sqlite.prepare('DELETE FROM receipt_items WHERE receipt_id = ?').run(receiptId);
    items.forEach((it, i) => insert.run(
      receiptId, i, it.description, it.quantity ?? null, it.amount,
      it.taxed === undefined || it.taxed === null ? null : it.taxed ? 1 : 0,
      it.categoryId ?? null, it.categoryId ? (it.categorySource ?? null) : null, source,
    ));
    sqlite.prepare('UPDATE receipts SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(receiptId);
  })();
}

export function hasTypedItems(sqlite: Database.Database, receiptId: number): boolean {
  return sqlite.prepare("SELECT 1 FROM receipt_items WHERE receipt_id = ? AND source = 'typed' LIMIT 1").get(receiptId) !== undefined;
}
