import { Router, Request, Response } from 'express';
import { sqlite } from '../db/index.js';
import { requirePermission, requireRole } from '../middleware/permissions.js';
import {
  assessCredit, linkRefund, unlinkRefund, dismissCredit, refundCounts,
  autoPairEnabled, setAutoPair, sellerNamesAgree, POSSIBLE_REFUND_REASON, MAX_SUGGESTIONS, WINDOW_DAYS,
  type LinkError,
} from '../services/refundPairing.js';
import { likeEscape } from '../utils/validate.js';

const router = Router();

interface PurchaseDto {
  id: number; date: string; description: string; amount: number;
  merchant: { id: number; name: string; logoUrl: string | null } | null;
  account: { id: number; name: string; lastFour: string | null };
  category: { id: number; displayName: string; subName: string } | null;
}

function purchaseDtos(ids: number[]): Map<number, PurchaseDto> {
  const map = new Map<number, PurchaseDto>();
  if (ids.length === 0) return map;
  const rows = sqlite.prepare(`
    SELECT t.id, t.date, t.description, t.amount, t.merchant_id, m.name AS merchant_name, m.logo_url AS merchant_logo,
           a.id AS acct_id, a.name AS acct_name, a.last_four, c.id AS cat_id, c.display_name, c.sub_name
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN merchants m ON m.id = t.merchant_id LEFT JOIN categories c ON c.id = t.category_id
    WHERE t.id IN (${ids.map(() => '?').join(',')})
  `).all(...ids) as {
    id: number; date: string; description: string; amount: number; merchant_id: number | null; merchant_name: string | null; merchant_logo: string | null;
    acct_id: number; acct_name: string; last_four: string | null; cat_id: number | null; display_name: string | null; sub_name: string | null;
  }[];
  for (const r of rows) {
    map.set(r.id, {
      id: r.id, date: r.date, description: r.description, amount: r.amount,
      merchant: r.merchant_id != null ? { id: r.merchant_id, name: r.merchant_name ?? '', logoUrl: r.merchant_logo ?? null } : null,
      account: { id: r.acct_id, name: r.acct_name, lastFour: r.last_four },
      category: r.cat_id != null ? { id: r.cat_id, displayName: r.display_name ?? '', subName: r.sub_name ?? '' } : null,
    });
  }
  return map;
}

const ERRORS: Record<LinkError, string> = {
  'not-a-credit': 'Only a credit (money in) can be a refund.',
  'not-a-purchase': 'A refund can only be paired with a purchase (money out).',
  'too-large': 'That purchase is not big enough to hold this refund beside the ones already paired with it.',
  'before-purchase': 'A refund cannot come before the purchase it refunds.',
  'declined-credit': 'This credit was marked as not a refund.',
  transfer: 'This credit is one side of a transfer.',
  'not-found': 'Transaction not found',
};

const txnId = (req: Request): number => parseInt(req.params.id as string, 10);

// GET /api/refunds/counts → { need, paired, unpaired } for the Refunds filter
router.get('/counts', (_req: Request, res: Response) => {
  try {
    res.json({ data: refundCounts(sqlite) });
  } catch (err) {
    console.error('GET /refunds/counts error:', err);
    res.status(500).json({ error: 'Failed to count refunds' });
  }
});

// GET /api/refunds/settings → { autoPair }
router.get('/settings', (_req: Request, res: Response) => {
  res.json({ data: { autoPair: autoPairEnabled(sqlite) } });
});

// PUT /api/refunds/settings { autoPair }
router.put('/settings', requireRole('admin'), (req: Request, res: Response) => {
  const { autoPair } = req.body as { autoPair?: unknown };
  if (typeof autoPair !== 'boolean') return res.status(400).json({ error: 'autoPair (boolean) is required' });
  setAutoPair(sqlite, autoPair);
  res.json({ data: { autoPair } });
});

// GET /api/refunds/:id — what the transaction panel's Refund section shows
router.get('/:id', (req: Request, res: Response) => {
  try {
    const id = txnId(req);
    const txn = sqlite.prepare(`
      SELECT t.id, t.amount, t.date, c.type AS ctype FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.id = ?
    `).get(id) as { id: number; amount: number; date: string; ctype: string | null } | undefined;
    if (!txn) return res.status(404).json({ error: 'Transaction not found' });

    if (txn.amount > 0) {
      const refunds = sqlite.prepare(`
        SELECT rl.refund_transaction_id AS id, rl.amount, rl.linked_by AS linkedBy FROM refund_links rl
        WHERE rl.status = 'linked' AND rl.purchase_transaction_id = ? ORDER BY (SELECT date FROM transactions WHERE id = rl.refund_transaction_id), rl.id
      `).all(id) as { id: number; amount: number; linkedBy: string }[];
      if (refunds.length === 0) return res.json({ data: { role: 'none' } });
      const dtos = purchaseDtos(refunds.map((r) => r.id));
      const covered = refunds.reduce((s, r) => s + r.amount, 0);
      return res.json({ data: {
        role: 'purchase',
        amount: txn.amount, refunded: covered, remaining: Math.max(0, txn.amount - covered),
        status: covered >= txn.amount - 0.005 ? 'refunded' : 'partly',
        refunds: refunds.map((r) => ({ ...dtos.get(r.id)!, linkedBy: r.linkedBy, covers: r.amount })),
      } });
    }

    const link = sqlite.prepare(`
      SELECT purchase_transaction_id AS purchaseId, linked_by AS linkedBy, category_copied AS copied
      FROM refund_links WHERE status = 'linked' AND refund_transaction_id = ?
    `).get(id) as { purchaseId: number; linkedBy: string; copied: number } | undefined;
    if (link) {
      const purchase = purchaseDtos([link.purchaseId]).get(link.purchaseId)!;
      return res.json({ data: { role: 'credit', state: 'paired', purchase, linkedBy: link.linkedBy, categoryCopied: link.copied === 1 ? purchase.category : null } });
    }

    if (txn.ctype === 'transfer' || txn.ctype === 'income') return res.json({ data: { role: 'none' } });
    const asked = !!sqlite.prepare(
      "SELECT 1 FROM transaction_reviews WHERE transaction_id = ? AND status = 'open' AND reason = ?",
    ).get(id, POSSIBLE_REFUND_REASON);
    const verdict = assessCredit(sqlite, id);
    const dismissed = !!sqlite.prepare('SELECT 1 FROM refund_links WHERE refund_transaction_id = ? AND purchase_transaction_id IS NULL').get(id);
    if (asked && verdict && verdict.candidates.length > 0 && verdict.tier !== 'excluded') {
      const shown = verdict.candidates.slice(0, MAX_SUGGESTIONS);
      const dtos = purchaseDtos(shown.map((c) => c.id));
      const note = (sqlite.prepare('SELECT note FROM transaction_reviews WHERE transaction_id = ?').get(id) as { note: string | null } | undefined)?.note ?? null;
      return res.json({ data: {
        role: 'credit', state: 'question', reason: note,
        candidates: shown.map((c) => ({ ...dtos.get(c.id)!, sameAccount: c.sameAccount, days: c.days, exact: c.exact })),
        more: verdict.candidates.length - shown.length,
      } });
    }
    const reason = dismissed ? 'You chose None of these for this credit.'
      : verdict?.tier === 'excluded' ? 'This looks like a transfer or a payment from a person, not a store refund.'
      : 'No purchase from the same seller fits this amount.';
    return res.json({ data: { role: 'credit', state: 'unpaired', reason } });
  } catch (err) {
    console.error('GET /refunds/:id error:', err);
    res.status(500).json({ error: 'Failed to read refund' });
  }
});

// GET /api/refunds/:id/purchases?q= — the picker: purchases the credit could refund
router.get('/:id/purchases', (req: Request, res: Response) => {
  try {
    const id = txnId(req);
    const credit = sqlite.prepare('SELECT id, amount, date, description FROM transactions WHERE id = ? AND amount < 0').get(id) as
      { id: number; amount: number; date: string; description: string } | undefined;
    if (!credit) return res.status(404).json({ error: 'Credit not found' });
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const size = Math.abs(credit.amount);
    const from = new Date(Date.parse(`${credit.date}T00:00:00Z`) - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
    const needle = `%${likeEscape(q)}%`;
    const rows = sqlite.prepare(`
      SELECT t.id, t.description, t.date, t.amount, m.name AS merchant,
             t.amount - COALESCE((SELECT SUM(rl.amount) FROM refund_links rl WHERE rl.status = 'linked' AND rl.purchase_transaction_id = t.id AND rl.refund_transaction_id != ?), 0) AS room
      FROM transactions t LEFT JOIN merchants m ON m.id = t.merchant_id LEFT JOIN categories c ON c.id = t.category_id
      WHERE t.amount > 0 AND t.date >= ? AND t.date <= ? AND t.id != ?
        AND (c.type IS NULL OR c.type NOT IN ('transfer', 'income'))
        ${q ? `AND (t.description LIKE ? ESCAPE '\\' OR m.name LIKE ? ESCAPE '\\' OR t.date LIKE ? ESCAPE '\\' OR printf('%.2f', t.amount) LIKE ? ESCAPE '\\')` : ''}
      ORDER BY t.date DESC, t.id DESC LIMIT 300
    `).all(...[id, from, credit.date, id, ...(q ? [needle, needle, needle, needle] : [])]) as
      { id: number; description: string; date: string; amount: number; merchant: string | null; room: number }[];
    const fitting = rows.filter((r) => r.room >= size - 0.005);
    const sameSeller = (r: { description: string; merchant: string | null }) =>
      sellerNamesAgree(credit.description, r.description) || (r.merchant != null && sellerNamesAgree(credit.description, r.merchant));
    // Same seller first, then nearest before the credit.
    const ordered = [...fitting.filter(sameSeller), ...fitting.filter((r) => !sameSeller(r))].slice(0, 30);
    const dtos = purchaseDtos(ordered.map((r) => r.id));
    res.json({ data: ordered.map((r) => ({ ...dtos.get(r.id)!, sameSeller: sameSeller(r) })) });
  } catch (err) {
    console.error('GET /refunds/:id/purchases error:', err);
    res.status(500).json({ error: 'Failed to search purchases' });
  }
});

// POST /api/refunds/:id/pair { purchaseId } — pair a credit with a purchase by hand
router.post('/:id/pair', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  try {
    const { purchaseId } = req.body as { purchaseId?: number };
    if (!Number.isInteger(purchaseId)) return res.status(400).json({ error: 'purchaseId is required' });
    const result = linkRefund(sqlite, { creditId: txnId(req), purchaseId: purchaseId!, by: 'manual', userId: req.user!.userId });
    if (!result.ok) return res.status(result.error === 'not-found' ? 404 : 400).json({ error: ERRORS[result.error] });
    res.status(201).json({ data: result });
  } catch (err) {
    console.error('POST /refunds/:id/pair error:', err);
    res.status(500).json({ error: 'Failed to pair refund' });
  }
});

// DELETE /api/refunds/:id — Unlink: restore the earlier category and never suggest this purchase again
router.delete('/:id', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  try {
    const out = unlinkRefund(sqlite, { creditId: txnId(req) });
    if (!out) return res.status(404).json({ error: 'This credit is not paired with a purchase' });
    res.json({ data: out });
  } catch (err) {
    console.error('DELETE /refunds/:id error:', err);
    res.status(500).json({ error: 'Failed to unlink refund' });
  }
});

// POST /api/refunds/:id/dismiss — "None of these"
router.post('/:id/dismiss', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  try {
    const id = txnId(req);
    const credit = sqlite.prepare('SELECT 1 FROM transactions WHERE id = ? AND amount < 0').get(id);
    if (!credit) return res.status(404).json({ error: 'Credit not found' });
    const verdict = assessCredit(sqlite, id);
    // Everything offered is declined with it, so the credit is never asked about again.
    sqlite.transaction(() => {
      for (const c of verdict?.candidates ?? []) {
        sqlite.prepare(`
          INSERT INTO refund_links (purchase_transaction_id, refund_transaction_id, amount, linked_by, status)
          VALUES (?, ?, 0, 'manual', 'declined') ON CONFLICT(purchase_transaction_id, refund_transaction_id) WHERE purchase_transaction_id IS NOT NULL DO NOTHING
        `).run(c.id, id);
      }
      dismissCredit(sqlite, id, req.user!.userId);
    })();
    res.json({ data: { id } });
  } catch (err) {
    console.error('POST /refunds/:id/dismiss error:', err);
    res.status(500).json({ error: 'Failed to dismiss' });
  }
});

export default router;
