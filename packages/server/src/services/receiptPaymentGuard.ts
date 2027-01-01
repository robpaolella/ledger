/**
 * Fail-closed check on a slip's payment words: a slip is read as a card payment only when it shows
 * one clearly recognized bank-card payment (a phone wallet is the same card). Anything that hints
 * at another payment, or at a payment the reader cannot name, is marked so Needs you says why a
 * person must pick its charge. Every receipt waits for a pick; this only decides the reason shown.
 * It looks at the printed words only and never changes what the reader read, so the card's amount
 * and digits stay as the suggestion.
 */
const CARD_WORDS = '(?:visa|master\\s?card|mc|amex|american\\s+express|discover|debit|credit|card|apple\\s+pay|google\\s+pay|samsung\\s+pay|contactless|chip|tap|swipe|pin|ending|account)';
// Words that follow a payment label without naming a payment ("PAYMENT APPROVED").
const STATUS_WORDS = '(?:approved|accepted|complete|completed|successful|received|thank|processed|processing)';
const FEE_WORD = /\b(?:surcharge|service\s+(?:charge|fee)|processing\s+fee|convenience\s+fee|fee)\b/i;
const MASK = /(?:\*{2,}|x{2,}|•{2,}|\.{3,}|\bx|\bending(?:\s+in)?:?\s*)\s?(\d{4})\b/gi;
const BRANDS: [string, RegExp][] = [['visa', /\bvisa\b/i], ['mastercard', /\bmaster\s?card\b/i], ['amex', /\bamex|american\s+express\b/i], ['discover', /\bdiscover\b/i]];

/** Why a receipt may not attach by itself, or null when it shows one recognized card payment. */
export function mixedPaymentCue(text: string): string | null {
  const lines = text.split(/\r?\n/);
  if (/\bcash\s*back\b/i.test(text)) return 'cash back';
  if (/\b(?:gift\s*(?:card|cert\w*)|e-?gift|store\s*credit|credit\s*memo|merchandise\s+credit|ebt|food\s*stamps?|money\s*order|voucher)\b/i.test(text)) return 'gift card, store credit or other tender';
  if (/\bcash\b(?!\s*(?:back|ier|register))/i.test(text)) return 'cash';
  if (BRANDS.filter(([, re]) => re.test(text)).length > 1) return 'two card brands';
  if (/\bdebit\b/i.test(text) && /\bcredit\b/i.test(text)) return 'debit and credit';
  const masks = new Set([...text.matchAll(MASK)].map((m) => m[1]));
  if (masks.size > 1) return 'more than one card number';
  // Separately priced payment entries are separate payments even at equal amounts ("VISA ****1111 42.00 VISA 42.00"). Only a later row with the same amount that is an AMOUNT row or carries the same number repeats one payment.
  const entry = /\b(?:visa|master\s?card|amex|american\s+express|discover|debit|credit|card(?=[^\d\n]*(?:\*{2,}|x+)\s?\d{4}))\b/gi;
  const seen: { amount: string; mask: string | null; row: number }[] = [];
  lines.forEach((l, row) => {
    const at = [...l.matchAll(entry)].map((m) => m.index ?? 0);
    at.forEach((from, i) => {
      const part = l.slice(from, at[i + 1] ?? l.length);
      const price = /\d+\.\d{2}\b/.exec(part);
      if (!price) return;
      const mask = new RegExp(MASK.source, 'i').exec(part)?.[1] ?? null;
      const amount = Number(price[0]).toFixed(2);
      const repeat = seen.some((e) => e.row !== row && e.amount === amount && (/^\s*amount\b/i.test(l) || (mask !== null && mask === e.mask)));
      if (!repeat) seen.push({ amount, mask, row });
    });
  });
  if (seen.length > 1) return 'two priced payments';
  const payment = new RegExp(`\\b(?:visa|master\\s?card|amex|discover|debit|credit|card|paid|payment|apple\\s+pay|google\\s+pay)\\b`, 'i');
  if (lines.some((l) => FEE_WORD.test(l) && payment.test(l))) return 'fee on a payment line';
  const label = /\b(?:paid\s+(?:by|with|via)|payment(?:\s+(?:by|with|via|method|type))?|tender(?:ed)?(?:\s+(?:by|with|type))?)\s*:?\s*([a-z][a-z-]*)/gi;
  const known = new RegExp(`^(?:${CARD_WORDS}|${STATUS_WORDS}|by|with|via|total|due|summary|details?|info|amount|card)$`, 'i');
  for (const m of text.matchAll(label)) if (!known.test(m[1])) return 'unrecognized payment word';
  return null;
}

/** The tender to store: a card (or unread) tender with any payment cue is stored as split, so the slip waits in Needs you. */
export const failClosedTender = <T extends string | null>(tender: T, text: string): T | 'split' => ((tender === 'card' || tender === null) && mixedPaymentCue(text) ? 'split' : tender);
