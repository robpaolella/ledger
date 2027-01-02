import { formatMoney } from '@ledger/shared';

export type ReceiptStage = 'needs' | 'waiting' | 'matched' | 'aside';
export type ReceiptReason =
  | 'reading' | 'unreadable' | 'pick' | 'paid_cash' | 'not_card' | 'split_tender' | 'possible_duplicate' | 'no_charge_yet' | 'waiting_for_bank' | null;
export type CardClue = 'match' | 'conflict' | 'new' | 'unknown';

export interface ReceiptSummary {
  id: number;
  uploadedBy: number | null;
  state: 'open' | 'cash' | 'aside';
  readStatus: 'queued' | 'reading' | 'read' | 'typed' | 'unreadable';
  storeName: string | null;
  purchaseDate: string | null;
  total: number | null;
  tax: number | null;
  tip: number | null;
  cardCharge: number | null;
  cardLastFour: string | null;
  tender: string | null;
  isRefund: boolean;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  pages: number;
  itemCount: number;
  transactionId: number | null;
  firstFileId: number | null;
  stage: ReceiptStage;
  reason: ReceiptReason;
  /** Asked with a charge (`fits=`): how the receipt's card agrees with that charge's account. */
  fitCard?: CardClue;
}

export interface ReceiptItem {
  id: number; position: number; description: string; quantity: number | null; amount: number; taxed: boolean | null;
}
export interface ReceiptFile { id: number; page: number; kind: string; width: number | null; height: number | null; hasPreview: boolean; missing: boolean }
export interface ChargeInfo { description: string; date: string; amount: number; accountId: number; accountName: string; accountLastFour: string | null }
export interface MatchClues { amount: 'match' | 'differs'; amountDifference: number | null; dateDays: number | null; card: CardClue; store: boolean; noted: { lastFour: string; accountName: string } | null }

export interface ReceiptDetail extends Omit<ReceiptSummary, 'pages' | 'itemCount' | 'transactionId' | 'firstFileId'> {
  readError: string | null;
  subtotal: number | null;
  files: ReceiptFile[];
  items: ReceiptItem[];
  fields: Record<string, { source: string; confidence: number | null }>;
  possibleDuplicateOf: number | null;
  match: null | {
    transactionId: number; transaction: ChargeInfo | null; matchedBy: 'auto' | 'manual'; createdAt: string;
    clues: MatchClues | null;
    card: { clue: CardClue; accountId: number | null; accountName: string | null } | null;
  };
}

export interface Candidate {
  transactionId: number; accountId: number; date: string; amount: number;
  tipSuggestion: boolean; adjusted: boolean; card: CardClue; store: boolean; charge: ChargeInfo | null;
}

/** A receipt's amounts are what the card paid, so they read as plain dollars rather than money in or out. */
export const fmtReceiptMoney = (n: number | null | undefined): string => (n == null ? '—' : formatMoney(Math.abs(n), { kind: 'balance' }).text);

const parts = (ymd: string) => new Date(`${ymd}T00:00:00`);
export const fmtShortDate = (ymd: string): string => parts(ymd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
export const fmtLongDate = (ymd: string): string => parts(ymd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
export const fmtAdded = (iso: string): string => {
  // The server stores UTC "YYYY-MM-DD HH:MM:SS" without a zone.
  const d = new Date(`${iso.replace(' ', 'T')}Z`);
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
/** A receipt's files in words: photos, or files once one of them is a PDF, which is not a photo. */
export const countFiles = (files: { kind: string }[]): string => {
  const noun = files.some((f) => f.kind === 'pdf') ? 'file' : 'photo';
  return `${files.length} ${noun}${files.length === 1 ? '' : 's'}`;
};

export const STAGES: { id: ReceiptStage; label: string }[] = [
  { id: 'needs', label: 'Needs you' },
  { id: 'waiting', label: 'Waiting for the bank' },
  { id: 'matched', label: 'Matched' },
  { id: 'aside', label: 'Set aside' },
];

/** The short chip beside a receipt in the inbox, and why it needs a person. */
export function reasonChip(r: Pick<ReceiptSummary, 'stage' | 'reason' | 'state'>): { text: string; tone: 'warn' | 'wait' | 'ok' | 'muted' } {
  if (r.stage === 'matched') return { text: 'Matched', tone: 'ok' };
  if (r.stage === 'aside') return { text: r.state === 'cash' ? 'Paid cash' : 'Set aside', tone: 'muted' };
  switch (r.reason) {
    case 'reading': return { text: 'Reading…', tone: 'wait' };
    case 'unreadable': return { text: 'Couldn’t read this photo', tone: 'warn' };
    case 'pick': return { text: 'Pick the charge', tone: 'warn' };
    case 'paid_cash': return { text: 'Paid cash?', tone: 'warn' };
    case 'not_card': return { text: 'Not a card payment', tone: 'warn' };
    case 'split_tender': return { text: 'Check how it was paid', tone: 'warn' };
    case 'possible_duplicate': return { text: 'Possible duplicate', tone: 'warn' };
    case 'no_charge_yet': return { text: 'No charge in 14 days', tone: 'warn' };
    default: return { text: 'Waiting for the bank', tone: 'wait' };
  }
}

export const receiptTitle = (r: { storeName: string | null; pages?: number; files?: unknown[] }): string => {
  if (r.storeName) return r.storeName;
  const n = r.pages ?? r.files?.length ?? 1;
  return n > 1 ? 'Unreadable photos' : 'Unreadable photo';
};

export const RECEIPTS_CHANGED = 'receipts-changed';
export const notifyReceiptsChanged = (): void => { window.dispatchEvent(new Event(RECEIPTS_CHANGED)); };
