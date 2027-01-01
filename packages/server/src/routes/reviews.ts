import { Router, Request, Response } from 'express';
import { sqlite } from '../db/index.js';
import { requirePermission } from '../middleware/permissions.js';
import { reviewTakenOver } from '../services/receiptMatch.js';
import { flagReview, resolveReview, assignReview, setReviewNote, reopenReview, isUncategorized, isUncategorizedSql } from '../services/reviews.js';
import { recordCategoryFeedback } from '../services/feedback.js';
import { POSSIBLE_REFUND_REASON, answered as answeredRefund, refundQuestionInvalid } from '../services/refundPairing.js';

/** Resolving a review on a categorized txn = confirming its category — a
 *  positive learning signal. Skipped for big bulk resolves (queue-clearing). */
function recordConfirmation(txnId: number, userId: number): void {
  const row = sqlite.prepare('SELECT category_id FROM transactions WHERE id = ?').get(txnId) as { category_id: number | null } | undefined;
  if (row?.category_id != null) {
    recordCategoryFeedback(sqlite, { txnId, newCategoryId: row.category_id, kind: 'confirmation', userId });
  }
}

const router = Router();

const ASK_REFUND_FIRST = 'Answer the refund question first: pair the credit with its purchase, or choose None of these.';

/** A "Possible refund" question closes only when it is answered, never by Approve all or Mark reviewed. */
const asksAboutRefund = (txnId: number): boolean => !!sqlite.prepare(
  "SELECT 1 FROM transaction_reviews WHERE transaction_id = ? AND status = 'open' AND reason = ?",
).get(txnId, POSSIBLE_REFUND_REASON);

const NEEDS_CATEGORY_ONE = 'Choose a category for this transaction before marking it reviewed.';
const NEEDS_CATEGORY_MANY = 'Choose a category for these transactions before marking them reviewed.';

interface QueueRow {
  review_id: number; status: string; reason: string; note: string | null; created_at: string; resolved_at: string | null;
  assignee_id: number | null; assignee_name: string | null;
  flagged_by: number | null; flagged_by_name: string | null;
  txn_id: number; date: string; description: string; amount: number;
  merchant_id: number | null; merchant_name: string | null; merchant_logo: string | null;
  account_id: number; account_name: string; account_last_four: string | null;
  account_avatar: string | null; account_inst_logo: string | null; account_inst_color: string | null;
  category_id: number | null; category_group_name: string | null; category_sub_name: string | null;
  category_display_name: string | null; category_type: string | null;
  needs_category: number;
}

const mapRow = (r: QueueRow) => ({
  reviewId: r.review_id,
  status: r.status,
  reason: r.reason,
  note: r.note,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
  assignee: r.assignee_id != null ? { id: r.assignee_id, displayName: r.assignee_name } : null,
  needsCategory: r.needs_category === 1,
  flaggedBy: r.flagged_by != null ? { id: r.flagged_by, displayName: r.flagged_by_name } : null,
  transaction: {
    id: r.txn_id, date: r.date, description: r.description, amount: r.amount,
    merchant: r.merchant_id != null ? { id: r.merchant_id, name: r.merchant_name, logoUrl: r.merchant_logo ?? null } : null,
    account: { id: r.account_id, name: r.account_name, lastFour: r.account_last_four, logoUrl: r.account_avatar || r.account_inst_logo || null, color: r.account_inst_color ?? null },
    category: r.category_id != null ? {
      id: r.category_id, groupName: r.category_group_name, subName: r.category_sub_name,
      displayName: r.category_display_name, type: r.category_type,
    } : null,
  },
});

/** A real calendar date written YYYY-MM-DD (rejects 2026-02-30). */
function isYmd(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

// GET /api/reviews?status=open|resolved|all&assignee=me|unassigned|<id>&from&to&limit&offset
// from/to: inclusive transaction-date range. Only used when both are valid and from <= to;
// otherwise ignored (the unfiltered list), never an error.
router.get('/', (req: Request, res: Response) => {
  try {
    const { status = 'open', assignee, limit: limitStr, offset: offsetStr } = req.query as Record<string, string | undefined>;
    const limit = Math.max(1, Math.min(parseInt(limitStr || '200', 10) || 200, 500));
    const offset = Math.max(0, parseInt(offsetStr || '0', 10) || 0);

    const where: string[] = [];
    const params: (string | number)[] = [];
    if (status === 'open' || status === 'resolved') { where.push('r.status = ?'); params.push(status); }
    if (assignee === 'me') { where.push('r.assignee_id = ?'); params.push(req.user!.userId); }
    else if (assignee === 'unassigned') { where.push('r.assignee_id IS NULL'); }
    else if (assignee && !isNaN(Number(assignee))) { where.push('r.assignee_id = ?'); params.push(Number(assignee)); }
    const { from, to } = req.query;
    if (isYmd(from) && isYmd(to) && from <= to) { where.push('t.date >= ? AND t.date <= ?'); params.push(from, to); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const base = `
      FROM transaction_reviews r
      JOIN transactions t ON r.transaction_id = t.id
      JOIN accounts a ON t.account_id = a.id
      LEFT JOIN financial_institutions afi ON a.institution_id = afi.id
      LEFT JOIN categories c ON t.category_id = c.id
      LEFT JOIN merchants m ON t.merchant_id = m.id
      LEFT JOIN users ua ON r.assignee_id = ua.id
      LEFT JOIN users uf ON r.flagged_by = uf.id
      ${whereSql}
    `;
    const rows = sqlite.prepare(`
      SELECT r.id AS review_id, r.status, r.reason, r.note, r.created_at, r.resolved_at,
             r.assignee_id, ua.display_name AS assignee_name,
             r.flagged_by, uf.display_name AS flagged_by_name,
             t.id AS txn_id, t.date, t.description, t.amount,
             t.merchant_id, m.name AS merchant_name, m.logo_url AS merchant_logo,
             a.id AS account_id, a.name AS account_name, a.last_four AS account_last_four,
             a.avatar_url AS account_avatar, afi.logo_url AS account_inst_logo, afi.color AS account_inst_color,
             c.id AS category_id, c.group_name AS category_group_name, c.sub_name AS category_sub_name,
             c.display_name AS category_display_name, c.type AS category_type,
             ${isUncategorizedSql('t')} AS needs_category
      ${base}
      ORDER BY (r.status = 'open') DESC, t.date DESC, r.id DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as QueueRow[];
    const { n } = sqlite.prepare(`SELECT COUNT(*) AS n ${base}`).get(...params) as { n: number };

    res.json({ data: rows.map(mapRow), total: n });
  } catch (err) {
    console.error('GET /reviews error:', err);
    res.status(500).json({ error: 'Failed to fetch reviews' });
  }
});

// GET /api/reviews/count → { open, assignedToMe, unassigned, receiptLooks }
// `receiptLooks` is separate from the three Review-item counts: it counts automatic receipt matches awaiting Looks right or Undo,
// each of which may or may not have a Review item of its own.
router.get('/count', (req: Request, res: Response) => {
  try {
    const open = (sqlite.prepare("SELECT COUNT(*) AS n FROM transaction_reviews WHERE status='open'").get() as { n: number }).n;
    const assignedToMe = (sqlite.prepare("SELECT COUNT(*) AS n FROM transaction_reviews WHERE status='open' AND assignee_id = ?").get(req.user!.userId) as { n: number }).n;
    const unassigned = (sqlite.prepare("SELECT COUNT(*) AS n FROM transaction_reviews WHERE status='open' AND assignee_id IS NULL").get() as { n: number }).n;
    const receiptLooks = (sqlite.prepare("SELECT COUNT(*) AS n FROM receipt_matches WHERE matched_by = 'auto'").get() as { n: number }).n;
    res.json({ data: { open, assignedToMe, unassigned, receiptLooks } });
  } catch (err) {
    console.error('GET /reviews/count error:', err);
    res.status(500).json({ error: 'Failed to count reviews' });
  }
});

const selectReview = (txnId: number) => {
  const r = sqlite.prepare(`
    SELECT r.id AS review_id, r.status, r.reason, r.note, r.created_at, r.resolved_at,
           r.assignee_id, ua.display_name AS assignee_name, r.flagged_by, uf.display_name AS flagged_by_name,
           t.id AS txn_id, t.date, t.description, t.amount, t.merchant_id, m.name AS merchant_name, m.logo_url AS merchant_logo,
           a.id AS account_id, a.name AS account_name, a.last_four AS account_last_four,
           a.avatar_url AS account_avatar, afi.logo_url AS account_inst_logo, afi.color AS account_inst_color,
           c.id AS category_id, c.group_name AS category_group_name, c.sub_name AS category_sub_name,
           c.display_name AS category_display_name, c.type AS category_type,
             ${isUncategorizedSql('t')} AS needs_category
    FROM transaction_reviews r
    JOIN transactions t ON r.transaction_id = t.id
    JOIN accounts a ON t.account_id = a.id
    LEFT JOIN financial_institutions afi ON a.institution_id = afi.id
    LEFT JOIN categories c ON t.category_id = c.id
    LEFT JOIN merchants m ON t.merchant_id = m.id
    LEFT JOIN users ua ON r.assignee_id = ua.id
    LEFT JOIN users uf ON r.flagged_by = uf.id
    WHERE r.transaction_id = ?
  `).get(txnId) as QueueRow | undefined;
  return r ? mapRow(r) : null;
};

// POST /api/reviews/flag { transactionId, assigneeId?, note? }
router.post('/flag', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  try {
    const { transactionId, assigneeId, note } = req.body as { transactionId?: number; assigneeId?: number | null; note?: string | null };
    if (!transactionId) return res.status(400).json({ error: 'transactionId is required' });
    const txn = sqlite.prepare('SELECT id FROM transactions WHERE id = ?').get(transactionId);
    if (!txn) return res.status(404).json({ error: 'Transaction not found' });
    if (assigneeId != null && !sqlite.prepare('SELECT 1 FROM users WHERE id = ? AND is_active = 1').get(assigneeId)) return res.status(400).json({ error: 'assigneeId is not an active user' });
    sqlite.transaction(() => {
      reviewTakenOver(sqlite, transactionId);
      // A user-created review with no explicit assignee goes to the creator.
      flagReview(sqlite, { txnId: transactionId, reason: 'manual', flaggedBy: req.user!.userId, assigneeId: assigneeId ?? req.user!.userId, note: note ?? null });
    })();
    res.status(201).json({ data: selectReview(transactionId) });
  } catch (err) {
    console.error('POST /reviews/flag error:', err);
    res.status(500).json({ error: 'Failed to flag transaction' });
  }
});

// POST /api/reviews/resolve { transactionId } | { transactionIds: [] }  (= mark reviewed / unflag / bulk)
router.post('/resolve', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  try {
    const { transactionId, transactionIds } = req.body as { transactionId?: number; transactionIds?: number[] };
    const ids = transactionIds && Array.isArray(transactionIds) ? transactionIds : (transactionId ? [transactionId] : []);
    if (ids.length === 0) return res.status(400).json({ error: 'transactionId or transactionIds required' });
    // Uncategorized ones stay open; the rest resolve. Refuse if nothing can.
    const asking = ids.filter(asksAboutRefund);
    const ready = ids.filter((id) => !isUncategorized(sqlite, id) && !asking.includes(id));
    const needsCategory = ids.filter((id) => isUncategorized(sqlite, id) && !asking.includes(id)).length;
    if (ready.length === 0) {
      if (ids.every((id) => asking.includes(id))) return res.status(400).json({ error: ASK_REFUND_FIRST });
      return res.status(400).json({ error: ids.length === 1 ? NEEDS_CATEGORY_ONE : NEEDS_CATEGORY_MANY });
    }
    sqlite.transaction(() => {
      for (const id of ready) {
        if (ids.length <= 20) recordConfirmation(id, req.user!.userId);
        resolveReview(sqlite, { txnId: id, resolvedBy: req.user!.userId });
      }
    })();
    res.json({ data: { resolved: ready.length, needsCategory } });
  } catch (err) {
    console.error('POST /reviews/resolve error:', err);
    res.status(500).json({ error: 'Failed to resolve reviews' });
  }
});

// PATCH /api/reviews/:transactionId { assigneeId?, note?, status? }
router.patch('/:transactionId', requirePermission('transactions.edit'), (req: Request, res: Response) => {
  try {
    const txnId = parseInt(req.params.transactionId as string, 10);
    const existing = sqlite.prepare('SELECT status, reason FROM transaction_reviews WHERE transaction_id = ?').get(txnId) as { status: string; reason: string } | undefined;
    if (!existing) return res.status(404).json({ error: 'Review not found' });
    const { assigneeId, note, status } = req.body as { assigneeId?: number | null; note?: string | null; status?: string };
    if (assigneeId != null && !sqlite.prepare('SELECT 1 FROM users WHERE id = ? AND is_active = 1').get(assigneeId)) return res.status(400).json({ error: 'assigneeId is not an active user' });
    if (status !== undefined && status !== 'open' && status !== 'resolved') return res.status(400).json({ error: 'status must be open or resolved' });
    // A refund question is answered by Pair or None of these, or closed when the row stops being a credit;
    // reopening either would leave a question nothing can close.
    if (status === 'open' && existing.status === 'resolved' && existing.reason === POSSIBLE_REFUND_REASON) {
      if (answeredRefund(sqlite, txnId)) return res.status(400).json({ error: 'This refund question is already answered. Unlink the refund to be asked again.' });
      if (refundQuestionInvalid(sqlite, txnId)) return res.status(400).json({ error: 'This credit can no longer be a refund, so there is no question to reopen.' });
    }
    if (status === 'resolved' && asksAboutRefund(txnId)) return res.status(400).json({ error: ASK_REFUND_FIRST });
    if (status === 'resolved' && isUncategorized(sqlite, txnId)) return res.status(400).json({ error: NEEDS_CATEGORY_ONE });

    sqlite.transaction(() => {
      reviewTakenOver(sqlite, txnId);
      if (status === 'resolved' && existing.status === 'open') recordConfirmation(txnId, req.user!.userId);
      if (status === 'resolved') resolveReview(sqlite, { txnId, resolvedBy: req.user!.userId });
      else if (status === 'open') reopenReview(sqlite, txnId);
      if (note !== undefined) setReviewNote(sqlite, txnId, note && note.trim() ? note.trim() : null);
      if (assigneeId !== undefined) assignReview(sqlite, txnId, assigneeId ?? null);
    })();
    res.json({ data: selectReview(txnId) });
  } catch (err) {
    console.error('PATCH /reviews/:transactionId error:', err);
    res.status(500).json({ error: 'Failed to update review' });
  }
});

export default router;
