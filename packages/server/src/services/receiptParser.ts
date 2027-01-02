/**
 * Rule-based reading of receipt text (from Tesseract or a text PDF). No model involved:
 * everything here is a pattern over lines of text, so a result is repeatable and a
 * misread digit stays unknown instead of being guessed.
 */

export interface ParsedItem {
  description: string;
  quantity: number | null;
  /** Dollars; negative for a coupon or discount line. */
  amount: number;
  /** true/false when the receipt marks the line, null when it marks none. */
  taxed: boolean | null;
  /** A fee printed below the subtotal: part of the bill, but not of the subtotal the item lines add up to. */
  afterSubtotal?: boolean;
}

/** card: one bank card payment; cash: cash only; other: gift card or store credit only; split: several payments, or a bank card beside a gift or cash payment without its own amount, which one is whose is left to a person. */
export type Tender = 'card' | 'cash' | 'other' | 'split';
export type CardBrand = 'VISA' | 'MASTERCARD' | 'AMEX' | 'DISCOVER';
export type Wallet = 'APPLE PAY' | 'GOOGLE PAY' | 'SAMSUNG PAY';

export interface ParsedReceipt {
  storeName: string | null;
  /** ISO yyyy-mm-dd, as printed (no time zone is applied). */
  purchaseDate: string | null;
  total: number | null;
  subtotal: number | null;
  tax: number | null;
  tip: number | null;
  /** The amount on the card tender line, which differs from the total when several payments were used. */
  cardCharge: number | null;
  /** The card took only part of the bill: a cash, gift or store-credit payment is printed beside it (several cards are a split tender, not this). */
  partialCard: boolean;
  cardLastFour: string | null;
  /** VISA, MASTERCARD, AMEX or DISCOVER, as printed on a card line; a hint only, since it can be misread. */
  cardBrand: CardBrand | null;
  /** APPLE PAY, GOOGLE PAY or SAMSUNG PAY when a tender line says the phone paid. */
  wallet: Wallet | null;
  /** How the receipt was paid, null when the payment is unreadable. */
  tender: Tender | null;
  isRefund: boolean;
  /** Fee-looking rows printed below the subtotal were left out because the receipt's own totals do not support them; a person should look. */
  feesWithheld: boolean;
  items: ParsedItem[];
  /** 0..1 per field name, for the fields that were found. */
  confidence: Record<string, number>;
}

const MONEY = String.raw`-?\$?\s?\d{1,3}(?:,\d{3})*\.\d{2}|-?\$?\s?\d+\.\d{2}`;
const MONEY_G = new RegExp(MONEY, 'g');
const toNumber = (s: string): number => Number(s.replace(/[$,\s]/g, ''));
const cents = (n: number): number => Math.round(n * 100) / 100;

function moneyIn(line: string): number[] {
  return (line.match(MONEY_G) ?? []).map(toNumber).filter(Number.isFinite);
}

const SUBTOTAL_RE = /\bsub\s*-?\s*total\b/i;
const TOTAL_RE = /\b(?:grand\s+)?total\b/i;
const NOT_TOTAL_RE = /sub\s*-?\s*total|total\s+(?:savings|items?|number|discounts?|saved|tax|points|qty|quantity)|\bsavings\b|\byou\s+saved\b/i;
const TENDER_RE = /\b(visa|master\s*card|mastercard|mc|amex|american\s+express|discover|debit|credit|apple\s*pay|google\s*pay|samsung\s*pay|chip\s*read)\b/i;
// Whole words only: a prefix test would drop products such as CASHEWS, APPLES or TENDERLOIN.
const NON_ITEM_RE = /^(sub\s*-?\s*total|total|grand|tax(?:able)?|change|cash|visa|master\s*card|mastercard|master|amex|american|discover|debit|credit|balance|amount|tender|payment|you\s+saved|apple\s*pay|card|auth|aid|ref|rec|tip|gratuity|savings|items?\s+sold|number\s+of\s+items)\b/i;

/** Lines ending in a price, with the tax mark either before or after it. */
const PRICE_END_RE = new RegExp(String.raw`^(.*?\S)\s+(${MONEY})(?:\s*-)?(?:\s+([A-Za-z]{1,2}))?$`);
const QTY_RE = /^\s*(\d+(?:\.\d+)?)\s*(?:@|at|x)\s*\$?\d/i;
const TAXED_MARKS = new Set(['T']);
const UNTAXED_MARKS = new Set(['N', 'F', 'X', 'E']);

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function isoDate(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function datesIn(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g)) {
    const d = isoDate(Number(m[1]), Number(m[2]), Number(m[3])); if (d) out.push(d);
  }
  // US order, as printed by the stores this household shops at.
  for (const m of line.matchAll(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/g)) {
    const d = isoDate(Number(m[3]), Number(m[1]), Number(m[2])); if (d) out.push(d);
  }
  for (const m of line.matchAll(/\b([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/g)) {
    const mi = MONTHS.indexOf(m[1].toLowerCase());
    const d = mi >= 0 ? isoDate(Number(m[3]), mi + 1, Number(m[2])) : null; if (d) out.push(d);
  }
  return out;
}

/** A row of store details, not an item, by what it prints rather than a word it contains: a date, a web address, a store or document number, a phone number or a street address. */
export const isHeaderRow = (raw: string): boolean => headerShape(raw.trim());
const headerShape = (line: string): boolean => datesIn(line).length > 0
  || /\b(www\.|\.com)/i.test(line)
  || /^(store|invoice|receipt|order|transaction|trans|ticket|check|register|reg|terminal)\b\W*(no\b|number\b|#)?\W*[\w-]*\d[\w-]*\W*(\(?(copy|duplicate|reprint|original)\)?\W*)?$/i.test(line)
  || /\b(tel|phone)\b\W*\(?\d|\(?\b\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/i.test(line)
  || /^\d+\s+\w+\s+(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|hwy)\b/i.test(line);

function storeRow(lines: string[]): string | null {
  for (const line of lines.slice(0, 8)) {
    const letters = (line.match(/[A-Za-z]/g) ?? []).length;
    if (letters < 3 || letters / line.length < 0.5) continue;
    if (datesIn(line).length || /\b(welcome|thank|receipt|invoice|tel|phone|www\.|\.com|store\s*#)\b/i.test(line)) continue;
    if (/^\d+\s+\w+\s+(st|street|ave|avenue|rd|road|blvd|dr|drive|ln|lane|hwy)\b/i.test(line)) continue;
    return line;
  }
  return null;
}

function findStore(lines: string[]): string | null {
  return storeRow(lines)?.replace(/\s+#?\d{2,}$/, '').trim() ?? null;
}

/** The printed row the store name is taken from, as the parser reads it (spacing collapsed), so a caller can tell that row from an item. */
export const storeRowOf = (text: string): string | null => storeRow(text.split(/\r?\n/).map((l) => withoutBalanceNote(l.replace(/\s+/g, ' ').trim())).filter(Boolean));

/** A price followed by a tax mark, or a leading product code: an item line, never a tender line. */
const ITEM_LINE_RE = /\d\.\d{2}\s*-?\s+[A-Za-z]$|\s[A-Za-z]\s+-?\$?\d+\.\d{2}$|^\s*\d{6,}\s/;

/** A gift card or store credit is a payment, not the card that paid the rest. */
// A signed price (a space after the minus included, as moneyIn reads it), with or without a thousands separator, is never part of an identifier.
const PRICE = '-?\\$?\\s?(?:\\d{1,3}(?:,\\d{3})+|\\d+)\\.\\d{2}\\b';
// A gift card holder, sleeve or envelope is merchandise, not a gift payment.
const GIFT_MERCHANDISE = '(?:holder|sleeve|envelope|wrap(?:per|ping)?|box|bag)';
// A gift word outside parentheses makes a gift payment unless the text before the row's first price describes merchandise, and a leading PAID or PAYMENT label always makes it a payment. A parenthesized footer never decides.
const DESCRIPTION = `(?:(?!${PRICE}).)*`;
const GIFT_ROW = `(?=[^(]*\\bgift\\b)(?:(?=\\s*(?:paid|payment|tendered?)\\b)|(?!${DESCRIPTION}\\b${GIFT_MERCHANDISE}\\b))`;
const NOT_CARD_TENDER_RE = new RegExp(`^${GIFT_ROW}|store\\s*credit|\\bcredit\\s+memo\\b`, 'i');
const PAID_BY = '(?:(?:paid|payment|tendered?)\\s+(?:(?:by|with|via)\\s+)?)?';
const CASH_TENDER_RE = new RegExp(`^\\s*${PAID_BY}cash\\b(?!\\s*back)`, 'i');

/**
 * The lines from the first tender on, which is below the total unless the total is printed after the payments: brand, digits, wallet and the charged amount
 * all come from there, so a product line such as "VISA GIFT CARD" above the total cannot stand in
 * for what the card paid. Without a total or amount-due line the whole text is searched.
 */
function tenderLines(lines: string[], totalAt: number): string[] {
  return (totalAt >= 0 ? lines.slice(totalAt + 1) : lines).map(tenderText).filter((l) => l && !isFeeRow(l) && !DUE_ROW_RE.test(l));
}

const isCardTenderLine = (line: string): boolean =>
  TENDER_RE.test(line) && !ITEM_LINE_RE.test(line) && !NOT_CARD_TENDER_RE.test(line);

/** A tip line is labelled as one; a product such as BEEF TIPS is not. */
const TIP_LABEL_RE = /^\s*(?:(?:additional|add|server|driver|customer|card|cc)\s+)?(?:tips?|gratuity)\b(?!.*\b(?:appreciated|not\s+included|thank|suggest|guide|no\s+tip)\b)(?!.*%)/i;

interface CardPayment { amount: number | null; lines: string[]; ambiguous: boolean }

const BRAND_WORDS: [CardBrand, RegExp][] = [['VISA', /\bvisa\b/i], ['MASTERCARD', /\bmaster\s*card\b|\bmc\b/i], ['AMEX', /\bamex\b|\bamerican\s+express\b/i], ['DISCOVER', /\bdiscover\b/i]];
/**
 * A loyalty, rewards or membership number, and a reference number (ref, order, auth, ...), printed
 * beside the payment are identifiers, never a card. Only the label and its whole number are removed,
 * spaces and dashes inside the number included, so the payment on the same line keeps its amount and clues.
 */
// An X run counts as a mask only when it starts a word; a later segment never starts at a price.
const ID_SEGMENT = '(?:(?<![a-z])x+|[*#.\\-\\d])(?:x|[*#.\\-\\d])*';
const LABEL_SRC = '\\b(?:loyalty|rewards?|member(?:ship)?|club|points?|fuel\\s*saver|ref(?:erence)?|order|invoice|trans(?:action)?|auth(?:orization)?|approval|seq|ticket|terminal|check)\\b'
  + '(?:\\s*:?\\s*(?:account|acct|card|number|no\\.?|id|code|#|ending(?:\\s+in)?))*';
const LABELLED_ID_SRC = LABEL_SRC + '\\s*:?\\s*'
  + `(?!${PRICE})(?=[*#.\\-x\\d\\s]*\\d{3})${ID_SEGMENT}(?:\\s*-\\s*(?!${PRICE})${ID_SEGMENT}|\\s+(?=[*#]|x{2,}|x\\s?\\d{4}\\b|\\d{4}\\b(?![.,]\\d))${ID_SEGMENT})*`;
const LABELLED_ID_RE = new RegExp(LABELLED_ID_SRC, 'gi');
const ENDS_WITH_LABEL_RE = new RegExp(`${LABEL_SRC}\\s*:?\\s*$`, 'i');
/** A label that wraps ("REWARDS ACCOUNT:" then "ENDING IN 2222") is one identifier row, so its number is cut with it. */
/** Authorization or approval status ("AUTH: 418273 VISA APPROVED") names no payment even when it carries a brand word; fee rows and unpriced text with no card are neutral too. */
const AUTH_STATUS_RE = /^\s*(?:auth(?:orization)?|approval)\b/i;
/** An authorization row with no price, payment label or card number: its brand or card-type words ("VISA CREDIT APPROVED") describe the approval, not a payment. */
function isAuthStatus(r: string): boolean {
  return AUTH_STATUS_RE.test(r) && !moneyIn(r).length && !namesOwnPayment(r) && !identitiesIn(withoutLabelledIds(r)).digits.length;
}
/** A row's text for the tender and due scans: its identifiers and trailing fee note are cut, and authorization status leaves nothing. */
// A cash-back amount is change handed back, not part of what the card paid, so it never prices the payment.
const tenderText = (l: string): string => (isAuthStatus(l) ? '' : withoutTrailingFee(withoutLabelledIds(l)).replace(/\s*\bcash\s*back\b.*$/i, ''));
function isStatusRow(r: string): boolean {
  const bare = withoutLabelledIds(r);
  if (!bare || isFeeRow(r) || isAuthStatus(r)) return true;
  if (moneyIn(r).length || namesOwnPayment(r)) return false;
  return !identitiesIn(bare).digits.length && !identitiesIn(bare).brands.length;
}
function joinWrappedIds(rows: string[]): string[] {
  const out: string[] = [];
  // The nearest row below and above each index that is not status text, built once on the first label so a run of AUTH rows is walked once, not once per label.
  let firstReal: number[] | null = null;
  let lastReal: number[] = [];
  const spans = (): void => {
    if (firstReal) return;
    const status = rows.map(isStatusRow);
    firstReal = new Array<number>(rows.length + 1).fill(rows.length);
    for (let k = rows.length - 1; k >= 0; k--) firstReal[k] = status[k] ? firstReal[k + 1] : k;
    lastReal = new Array<number>(rows.length);
    for (let k = 0; k < rows.length; k++) lastReal[k] = status[k] ? (k > 0 ? lastReal[k - 1] : -1) : k;
  };
  for (let i = 0; i < rows.length; i++) {
    const next = rows[i + 1];
    // Only the label that ends the row can wrap, and only onto a bare number: a priced row or one opening with a card word is a payment of its own.
    const label = next === undefined ? null : ENDS_WITH_LABEL_RE.exec(rows[i]);
    // A rewards-type label owns its unpriced ACCOUNT or CARD continuation; after any other label a row opening with a card word is a payment's detail.
    const rewards = label !== null && /\b(?:loyalty|rewards?|member(?:ship)?|club|points?|fuel\s*saver)\b/i.test(label[0]);
    // A row whose price wraps onto the AMOUNT row below it, past authorization and fee rows, is a payment's heading, not the label's number; ownership that unclear stays with a person.
    // A due row ends the look: an amount printed after it is the bill reprinted, and a row that names its own payment is not this card's price.
    // Authorization status and fee rows name no payment, so the look passes them to the payment before.
    // Only a row ending in a label can wrap, so the scans below run for those rows alone.
    if (next === undefined || !label) { out.push(rows[i]); continue; }
    // A number cannot wrap onto a priced row or a card-headed one, so those labels need no look past it.
    if (new RegExp(MONEY).test(next) || (!rewards && /^(?:account|acct|card|number|no\b|id\b|code)/i.test(next))) { out.push(rows[i]); continue; }
    spans();
    const below = firstReal![Math.min(i + 2, rows.length)];
    // An amount that only restates the payment above the label (past authorization text) is that payment's price printed again, unless the label's own row opens with CARD: that is a distinct card heading, whatever it is priced.
    const above = i > 0 ? lastReal[i - 1] : -1;
    const restated = above >= 0 && below < rows.length && next !== undefined && !/^\s*card\b/i.test(next) && moneyIn(rows[above]).length > 0 && moneyIn(rows[below]).every((a) => moneyIn(rows[above]).includes(a));
    const cardPriceBelow = next !== undefined && below < rows.length && !restated && !DUE_ROW_RE.test(rows[below]) && !namesOwnPayment(rows[below]) && GENERIC_AMOUNT_RE.test(rows[below]) && new RegExp(MONEY).test(rows[below]);
    if (next !== undefined && label && !new RegExp(MONEY).test(next) && !cardPriceBelow && (rewards || !/^(?:account|acct|card|number|no\b|id\b|code)/i.test(next))) {
      const joined = `${rows[i]} ${next}`;
      const own = new RegExp(LABELLED_ID_SRC, 'iy');
      own.lastIndex = label.index;
      const m = own.exec(joined);
      if (m && m.index + m[0].length > rows[i].length + 1) { out.push(joined); i++; continue; }
    }
    out.push(rows[i]);
  }
  return out;
}
// A comma straight after a four-digit mask ends it ("X1111,1250.00"); left in place, the money reader could start inside the mask.
const MASK_THEN_COMMA_RE = /((?:\*+|x{2,}|(?<![a-z])x|\.{2,}|#|(?<![a-z])ending(?:\s+in)?|acct|account|card)\s*:?\s*\d{4}),(?=\d)/gi;
const withoutLabelledIds = (line: string): string => line.replace(LABELLED_ID_RE, ' ').replace(MASK_THEN_COMMA_RE, '$1 ').replace(/\s+/g, ' ').trim();
/** The one digit syntax for a masked card number, so conflict checks and extraction accept the same forms. A four-digit price such as CARD 1250.00 is an amount, never digits; a comma between a mask and its price (X1111,50.00) is split off before any scanning. */
const CARD_DIGITS_SRC = '(?:\\*+|x{2,}|(?<![a-z])x|\\.{2,}|#|(?<![a-z])ending(?:\\s+in)?|acct|account|card)\\s*:?\\s*(\\d{4})\\b(?!\\.\\d)';
/** "PAID VISA ****1111 50.00" and "PAID BY CARD X1111 50.00" name a payment of their own; "AMOUNT 80.00 VISA ****1111" only prices the tender above it, brand or not. */
const PAYMENT_WORD_RE = /^\s*(?:paid|payment)\b/i;
const BARE_CARD_PAYMENT_RE = /^\s*(?:paid|payment)\s+(?:(?:by|with|via)\s+)?card\b/i;
function namesOwnPayment(line: string): boolean {
  if (!PAYMENT_WORD_RE.test(line)) return false;
  const at = line.search(new RegExp(MONEY));
  const lead = at < 0 ? line : line.slice(0, at);
  if (NOT_CARD_TENDER_RE.test(lead)) return false;
  // "PAID BY CARD" names a bank card even when its brand and digits are unreadable.
  return TENDER_RE.test(lead) || BARE_CARD_PAYMENT_RE.test(lead) || new RegExp(CARD_DIGITS_SRC, 'i').test(lead);
}
const GENERIC_AMOUNT_RE = /^\s*(amount|amt|charge|paid|payment|sale)\b/i;
/** A row that is an amount label followed at once by its price: "CHARGE CABLE 29.00" and "CHARGE 6 SPEAKER 129.00" open with the same word but are products. */
const AMOUNT_ROW_RE = new RegExp(`^\\s*(?:amount|amt|charge|paid|payment|sale)\\s*:?\\s*(?:${PRICE}|$)`, 'i');
const NON_BANK_LABEL_RE = new RegExp(`^(?:${GIFT_ROW}|(?=.*(?:store\\s*credit|\\bcredit\\s+memo\\b)))(?=.*(?:\\bcard\\b|\\bcredit\\b|\\bcertificate\\b|\\bmemo\\b))`, 'i');
/** A priced line that only says CARD (or ACCT) with a masked number is a card payment too, though it names no brand. */
const isMaskedCardLine = (line: string): boolean =>
  !ITEM_LINE_RE.test(line) && !NOT_CARD_TENDER_RE.test(line) && !CASH_TENDER_RE.test(line) && new RegExp(CARD_DIGITS_SRC, 'i').test(line);
const isNonBankLabel = (line: string): boolean => NON_BANK_LABEL_RE.test(line) || CASH_TENDER_RE.test(line);
/** A priced row that says only CARD ("CARD 50.00"): a payment, unlike "CARD PROCESSING FEE 2.00". */
const isBareCardRow = (line: string): boolean => /^\s*card\s*:?\s*(?=-?\$?\s?\d)/i.test(line) && !ITEM_LINE_RE.test(line);
/**
 * A fee or surcharge row is neither a payment nor the end of one, whatever card or payment words it carries,
 * and never a source of digits. Only the text before its amount counts, so "CASH 80.00 INCLUDES SERVICE CHARGE" is still cash.
 */
// "Payment processing" is a fee label wherever its FEE word falls, so the note and its own card, mask or price are cut with it.
const FEE_ROW_RE = /\b(?:fees?|surcharges?|service\s+charge|payment\s+processing)\b/i;
const DUE_ROW_RE = /\b(?:balance|amount|total)\s+due\b/i;
function isFeeRow(line: string): boolean {
  const at = line.search(new RegExp(MONEY));
  return FEE_ROW_RE.test(at < 0 ? line : line.slice(0, at)) && !CASH_TENDER_RE.test(line) && !NOT_CARD_TENDER_RE.test(line);
}
/** "VISA ****1111 50.00 INCLUDES SERVICE CHARGE 2.00": the fee clause after a payment's price is cut, so its amount is never read as the payment. */
/** The outermost parenthesis still open where the fee word falls, and the one that closes it, so a mask nested inside the note goes with it. */
function enclosingNote(line: string, at: number): { open: number; close: number } {
  let depth = 0;
  let open = -1;
  for (let i = 0; i < at; i++) {
    if (line[i] === '(' && depth++ === 0) open = i;
    else if (line[i] === ')' && depth > 0 && --depth === 0) open = -1;
  }
  if (open < 0) return { open: -1, close: -1 };
  for (let i = at, d = depth; i < line.length; i++) {
    if (line[i] === '(') d++;
    else if (line[i] === ')' && --d === 0) return { open, close: i };
  }
  return { open, close: -1 };
}
function withoutTrailingFee(line: string): string {
  const fee = line.search(FEE_ROW_RE);
  const prices = [...line.matchAll(MONEY_G)].filter((m) => (m.index ?? 0) + m[0].length <= fee);
  // A processing note with no price before it ("VISA ****1111 (PAYMENT PROCESSING FEE 2.00)") leaves the card heading it follows, which the next AMOUNT row prices.
  // Any parenthesized fee note keeps a card named before it, brand or digits; a bare processing note needs the digits.
  // A parenthesized note opens where its "(" is, so a price inside it never counts as the payment's and the text before it is the heading ("PAID BY CARD (SERVICE CHARGE 2.00)").
  const { open, close } = fee >= 0 ? enclosingNote(line, fee) : { open: -1, close: -1 };
  if (open >= 0 && !new RegExp(MONEY).test(line.slice(0, open))) {
    const lead = line.slice(0, open).trim();
    const who = identitiesIn(lead);
    // Only the note goes: a price or mask printed after its closing parenthesis still belongs to the payment.
    if (who.brands.length || who.digits.length || namesOwnPayment(lead)) return close < 0 ? lead : withoutTrailingFee(`${lead} ${line.slice(close + 1)}`.trim());
  }
  // A closed note is cut alone, wherever the payment's price falls: the mask or second payment after it stays.
  if (open >= 0) {
    // The whole note goes, even at the row's end or with its closing parenthesis missing: a mask inside it is the fee's, not the payment's.
    return withoutTrailingFee(`${line.slice(0, open).trim()} ${close >= 0 ? line.slice(close + 1).trim() : ''}`.trim());
  }
  const heading = line.slice(0, Math.max(fee, 0));
  const named = identitiesIn(heading);
  if (fee >= 0 && !prices.length && (/^payment\s+processing/i.test(line.slice(fee)) && named.digits.length)) return heading.replace(/[\s(]+$/, '');
  if (fee < 0 || !prices.length) return line;
  // The payment's price is the first one on the row; a fee note may print its own amount before or after its label.
  const first = prices[0];
  const priceEnd = (first.index ?? 0) + first[0].length;
  // Digits printed between the price and the fee clause belong to the payment, a parenthesized mask included; only the clause itself goes.
  const lead = line.slice(priceEnd, fee);
  const identityEnd = (text: string): { digits: number; any: number } => {
    const digits = Math.max(0, ...[...text.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))].map((d) => (d.index ?? 0) + d[0].length));
    // A debit or credit label or a payment word names another payment even when its card and digits are unreadable.
    const named = [...BRAND_WORDS.map(([, re]) => re), PAYMENT_LABEL_RE].map((re) => { const m = re.exec(text); return m ? m.index + m[0].length : 0; });
    return { digits, any: Math.max(digits, ...named) };
  };
  // The note opens at its first connector, and a connector before the card's digits ("WITH CARD (****1111)") or right after a payment word ("PAYMENT WITH CARD 30.00") is part of the payment, not the note.
  const clause = /\b(?:includes?|incl\.?|including|plus)\b|(?<!\b(?:paid|payment|tendered?)\s+)\bwith\b|\+|\((?![^)]*\d{4})/i.exec(lead.slice(identityEnd(lead).digits));
  const kept = clause ? identityEnd(lead).digits + clause.index : lead.length;
  const cut = line.slice(0, priceEnd + kept).trim();
  const later = [...cut.matchAll(MONEY_G)].filter((m) => (m.index ?? 0) >= priceEnd);
  if (!later.length) return cut;
  // Only the text between the first price and the last one can name another payment; a label printed after the last price belongs to that price's fee ("50.00 2.00 CREDIT CARD SURCHARGE").
  const last = later[later.length - 1];
  const between = line.slice(priceEnd, last.index);
  // "TOTAL 52.00 CREDIT CARD 2.00 SURCHARGE": a price directly before a trailing surcharge or fee word, with no price after it, is that fee's own amount and the words between are its label.
  // A total or due row is no payment, so a brand or mask in the label is part of the fee's name; on a payment row, a brand or digits before the fee's price name another payment ("MASTERCARD 30.00 SURCHARGE WAIVED"), and a price between is a second payment.
  // A fee that is waived has no price, so a price before it is not the fee's.
  const label = between;
  const waived = /^(?:surcharges?|fees?)\s*:?\s*(?:waived|none|n\/a|free)\b/i.test(line.slice(fee));
  const lastEnd = (last.index ?? 0) + last[0].length;
  const head = line.slice(0, priceEnd);
  const totalRow = (TOTAL_RE.test(head) || DUE_ROW_RE.test(head)) && !isCardTenderLine(head) && !namesOwnPayment(head);
  if (/^(?:surcharges?|fees?)\b/i.test(line.slice(fee)) && !line.slice(lastEnd, fee).trim() && ![...line.slice(fee).matchAll(MONEY_G)].length
    && !waived && ![...between.matchAll(MONEY_G)].length && !/\b(?:paid|payment)\b/i.test(label)
    && (totalRow || (!BRAND_WORDS.some(([, re]) => re.test(label)) && !new RegExp(CARD_DIGITS_SRC, 'i').test(label)))) return line.slice(0, priceEnd).trim();
  // With no connector to say where the note starts, a later price cannot be told from the payment's, but the card identity before it can: keep every card the row names and drop the prices after the last one.
  // A debit, credit or payment label between the prices opens a second payment: both prices stay, and the row is read as two.
  if (PAYMENT_LABEL_RE.test(label)) return cut;
  const ids = identityEnd(between).any;
  return ids > 0 ? line.slice(0, priceEnd + ids).trim() : cut.slice(0, priceEnd);
}
/** "PAID BY VISA 50.00 (GIFT CARD BALANCE ****2222)": a gift or store-credit balance after a payment's price is that credit's remaining balance, never the payment's tender, price or card. */
const BALANCE_LABEL = '(?:(?:your|the|current|available|new)\\s+)*(?:remaining\\s+)?(?:gift\\s*(?:card|certificate)|store\\s*credit|credit\\s+memo)\\s+(?:remaining\\s+)?balance\\b(?:\\s+is\\b)?';
// A parenthesized note ends at its parenthesis; a bare one takes only the price or mask (parenthesized too) printed right after its label, so a tender after it stays.
const BALANCE_NOTE_RE = new RegExp(`\\s*${BALANCE_LABEL}(?:\\s*:?\\s*(?:\\(\\s*${CARD_DIGITS_SRC.replace('(\\d{4})', '\\d{4}')}\\s*\\)|${CARD_DIGITS_SRC.replace('(\\d{4})', '\\d{4}')}|${PRICE})){0,2}`, 'i');
const BALANCE_NOTE_OPEN_RE = new RegExp(`\\s*\\(\\s*${BALANCE_LABEL}`, 'i');
/** The note's own range: a parenthesized one runs to its matching parenthesis, nested ones included. */
function balanceNoteRange(line: string): { start: number; end: number } | null {
  const bare = BALANCE_NOTE_RE.exec(line);
  const paren = BALANCE_NOTE_OPEN_RE.exec(line);
  if (paren && (!bare || paren.index <= bare.index)) {
    let depth = 0;
    for (let i = paren.index + paren[0].indexOf('('); i < line.length; i++) {
      if (line[i] === '(') depth++;
      else if (line[i] === ')' && --depth === 0) return { start: paren.index, end: i + 1 };
    }
    return { start: paren.index, end: line.length };
  }
  return bare ? { start: bare.index, end: bare.index + bare[0].length } : null;
}
function withoutBalanceNote(line: string): string {
  let out = line;
  for (let n = 0; n < 3; n++) {
    const m = balanceNoteRange(out);
    if (!m || !out.slice(0, m.start).trim()) break;
    const rest = `${out.slice(0, m.start)} ${out.slice(m.end)}`.trim();
    // A payment heading keeps its wrapped price for the next row, so a note after it still goes.
    if (!new RegExp(MONEY).test(rest) && !namesOwnPayment(rest) && !isCardTenderLine(rest) && !isMaskedCardLine(rest)) break;
    out = rest;
  }
  return out;
}
/** A gift or store-credit row that prints a card number or is labelled PAID or PAYMENT is a payment, unlike a purchased "GIFT CARD 30.00 N". */
const givenPayment = (l: string): boolean => NOT_CARD_TENDER_RE.test(l) && !ITEM_LINE_RE.test(l) && (PAYMENT_WORD_RE.test(l) || new RegExp(CARD_DIGITS_SRC, 'i').test(l));
/** A masked card heading ("CARD ****1111"); a store number such as "#1234" is not one. */
const MASKED_HEADING_RE = /(?:\*+|x{2,}|(?<![a-z])x|\.{2,}|(?<![a-z])ending(?:\s+in)?|acct|account|card)\s*:?\s*\d{4}\b(?!\.\d)/i;
const CONTINUATION_RE = /\bcard\b|\baccount\b|\bacct\b|\*{2,}|(?<![a-z])x+\s?\d{4}\b(?![.,]\d)/i;

/** Every brand and every masked number a line names, not just the first. */
function identitiesIn(line: string): { brands: CardBrand[]; digits: string[] } {
  if (NOT_CARD_TENDER_RE.test(line)) return { brands: [], digits: [] };
  return {
    brands: BRAND_WORDS.filter(([, re]) => re.test(line)).map(([brand]) => brand),
    digits: [...line.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))].map((m) => m[1]),
  };
}

/** A word that opens a payment of its own between two prices on one row; cash back is change, not a payment. */
const PAYMENT_LABEL_RE = /\b(?:debit|credit|paid|payment|cash\b(?!\s*back))\b/i;

/** Two prices with a payment label between them: "VISA ****1111 50.00 PAYMENT BY CARD 30.00" prints two payments on one row. */
function secondPaymentOnRow(line: string): boolean {
  const prices = [...line.matchAll(MONEY_G)];
  if (prices.length < 2) return false;
  const first = prices[0];
  return PAYMENT_LABEL_RE.test(line.slice((first.index ?? 0) + first[0].length, prices[prices.length - 1].index).replace(/\bpayment\s+processing\b/gi, ' '));
}

/** Lines that name two different card brands or two different masked numbers cannot be one card's payment. */
function conflictingCards(lines: string[]): boolean {
  const brands = new Set<CardBrand>();
  const digits = new Set<string>();
  for (const line of lines) {
    if (secondPaymentOnRow(line)) return true;
    const ids = identitiesIn(line);
    ids.brands.forEach((b) => brands.add(b));
    ids.digits.forEach((d) => digits.add(d));
  }
  // Two lines that each open a payment of their own, or a credit label and a debit label, are two tenders before either has a price.
  const own = lines.filter(namesOwnPayment).length;
  const kinds = new Set(lines.flatMap(kindsIn));
  return brands.size > 1 || digits.size > 1 || own > 1 || (kinds.has('debit') && kinds.has('credit'));
}

/** The debit or credit label a line carries: a separately labelled one is a payment of its own even when its digits agree. */
const kindsIn = (line: string): string[] =>
  NOT_CARD_TENDER_RE.test(line) ? [] : [...new Set(line.toLowerCase().match(/\b(?:debit|credit)\b/g) ?? [])];

/**
 * Whether a line continues the card a payment already names. A brand or masked number the payment has
 * not shown yet completes it (the digits wrap onto the next line); one it shows differently, a line
 * opening its own payment ("PAID BY CARD ...") or a debit or credit label it does not carry is another payment, and a bare debit or credit label restates nothing.
 */
function repeatsCard(line: string, payment: CardPayment): boolean {
  const joined = payment.lines.join('\n');
  const had = identitiesIn(joined);
  const ids = identitiesIn(line);
  const hadKinds = kindsIn(joined);
  // A credit or debit label the payment lacks is another tender, unless the payment names no label and the line repeats its digits ("CREDIT CARD ****1111" under "VISA ****1111").
  const kindsOk = kindsIn(line).every((k) => hadKinds.includes(k))
    || (!hadKinds.length && ids.digits.length > 0 && had.digits.length > 0 && ids.digits.every((d) => had.digits.includes(d)));
  return !namesOwnPayment(line)
    && kindsOk
    && ids.brands.every((b) => !had.brands.length || had.brands.includes(b))
    && ids.digits.every((d) => !had.digits.length || had.digits.includes(d));
}

/** A line that opens a payment of its own ("PAID BY CARD ****2222"), or labels debit where the payment says credit, is another tender even when its digits agree. */
function separateTender(line: string, payment: CardPayment): boolean {
  if (namesOwnPayment(line)) return true;
  const had = kindsIn(payment.lines.join('\n'));
  const kinds = kindsIn(line);
  return had.length > 0 && kinds.length > 0 && !kinds.some((k) => had.includes(k));
}

/**
 * Card payments in the tender block, each with the lines that belong to it. A card line carrying an
 * amount starts one. Amountless lines after it (digits, a wallet word, another card's name) wait:
 * a generic "AMOUNT 30.00" line next makes them a payment of their own, and otherwise they
 * continue the payment before them. Whichever way a payment ends, all of its lines, the priced one
 * included, are checked: two card brands or two masked numbers leave who paid what for a person.
 * Lines after a gift card, store credit or cash payment belong to that payment and are dropped,
 * and a labelled loyalty, membership or reference number is cut from its line before any of this.
 */
function cardPayments(lines: string[]): { payments: CardPayment[]; nonBank: 'cash' | 'other' | null } {
  const out: CardPayment[] = [];
  let current: CardPayment | null = null;
  let nonBank = false;
  // An amountless gift heading owns the first priced masked detail after it, whose mask it has not printed yet; a cash heading does not.
  let pendingPrice = false;
  // Cash that already has its price is complete: a masked card row after it is a bank payment of its own.
  let cashPriced = false;
  // The open non-bank payment is a cash heading, whose own price may wrap onto a following AMOUNT row.
  let cashHeading = false;
  let sawNonBank: 'cash' | 'other' | null = null;
  let waiting: string[] = [];
  const giftDigits = new Set<string>();
  const settle = (): void => {
    if (!waiting.length) return;
    if (current) {
      if (conflictingCards([...current.lines, ...waiting]) || waiting.some((l) => separateTender(l, current as CardPayment))) current.ambiguous = true;
      current.lines.push(...waiting);
    } else if (!nonBank) {
      current = { amount: null, lines: [...waiting], ambiguous: conflictingCards(waiting) };
      out.push(current);
    }
    waiting = [];
  };
  for (const raw of lines) {
    const line = withoutLabelledIds(raw);
    if (!line) continue;
    const amounts = moneyIn(line);
    if (amounts.length) {
      const amount = amounts[amounts.length - 1];
      // A payment line naming gift, credit or cash is classified before any generic-amount reading ("PAID BY GIFT CARD 30.00").
      const labelled = NOT_CARD_TENDER_RE.test(line) || CASH_TENDER_RE.test(line);
      // "PAID BY DEBIT ****1111 50.00" names its card, so it is that card's payment; "AMOUNT 30.00 VISA ****1111" repeats a brand but prices the tender above it.
      const generic = GENERIC_AMOUNT_RE.test(line) && !labelled && !namesOwnPayment(line);
      if (nonBank && generic) {
        for (const d of line.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))) giftDigits.add(d[1]);
        waiting = [];
        pendingPrice = false;
        if (cashHeading) cashPriced = true;
        continue;
      } // the amount of the gift or cash payment above it
      // The same amount printed again for the card just priced is that payment, not a second one, with any digits that wrapped before it; a line naming a different brand, different digits, a debit/credit label the card lacks or opening a payment of its own is another payment.
      if (generic && !nonBank && current && current.amount === amount && !conflictingCards([...current.lines, ...waiting, line]) && [...waiting, line].every((l) => repeatsCard(l, current as CardPayment))) {
        current.lines.push(...waiting, line);
        waiting = [];
        continue;
      }
      if (waiting.length && generic) {
        current = { amount, lines: [...waiting, line], ambiguous: conflictingCards([...waiting, line]) };
        out.push(current);
        waiting = [];
        nonBank = false;
        continue;
      }
      // A bare "PAID BY CARD" heading still waiting for its price is the card named on the priced detail row right after it.
      if (!generic && !labelled && !nonBank && !current && waiting.length && !namesOwnPayment(line)
        && (isCardTenderLine(line) || isMaskedCardLine(line) || isBareCardRow(line)) && !conflictingCards([...waiting, line])) {
        current = { amount, lines: [...waiting, line], ambiguous: false };
        out.push(current);
        waiting = [];
        continue;
      }
      // A bare "CARD 30.00" under a gift or cash payment is that payment's own detail, not a bank payment.
      if (nonBank && !cashPriced && !labelled && !isCardTenderLine(line) && !namesOwnPayment(line) && (isBareCardRow(line) || isMaskedCardLine(line))
        && (pendingPrice || identitiesIn(line).digits.every((d) => giftDigits.has(d)))) {
        for (const d of line.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))) giftDigits.add(d[1]);
        pendingPrice = false;
        continue;
      }
      if (labelled) for (const d of line.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))) giftDigits.add(d[1]);
      settle();
      nonBank = false;
      pendingPrice = false;
      current = null;
      if (/^\s*(sub)?total\b/i.test(line)) continue;
      if (!labelled && (isCardTenderLine(line) || isMaskedCardLine(line) || namesOwnPayment(line) || isBareCardRow(line))) { current = { amount, lines: [line], ambiguous: conflictingCards([line]) }; out.push(current); }
      else if (labelled) { nonBank = true; cashHeading = false; cashPriced = CASH_TENDER_RE.test(line); sawNonBank = CASH_TENDER_RE.test(line) ? 'cash' : sawNonBank ?? 'other'; }
    } else if (isNonBankLabel(line)) {
      // A gift or cash payment whose amount is on a later line: the lines up to it are the previous payment's, the lines after it its own.
      for (const d of line.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))) giftDigits.add(d[1]);
      settle();
      current = null;
      nonBank = true;
      cashPriced = false;
      cashHeading = CASH_TENDER_RE.test(line);
      pendingPrice = !cashHeading;
      sawNonBank = CASH_TENDER_RE.test(line) ? 'cash' : sawNonBank ?? 'other';
    } else if (namesOwnPayment(line) || ((TENDER_RE.test(line) || CONTINUATION_RE.test(line) || isMaskedCardLine(line)) && (current || nonBank || waiting.length || isCardTenderLine(line) || isMaskedCardLine(line)))) {
      // A line naming a bank card ends the gift or cash payment above it; a bare "CARD ****1234" stays with an unpriced or still-open one, and opens a bank payment once the cash above has its price.
      if (nonBank && !cashPriced && !TENDER_RE.test(line) && !namesOwnPayment(line)) {
        for (const d of line.matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))) giftDigits.add(d[1]);
        continue;
      }
      nonBank = false;
      waiting.push(line);
    }
  }
  settle();
  // A card line with no amount of its own beside a gift or cash payment cannot be said to have paid the grand total.
  if (sawNonBank) for (const p of out) if (p.amount === null) p.ambiguous = true;
  return { payments: out, nonBank: sawNonBank };
}

/** Brand and wallet are read only from lines that look like tender lines, so a product named "Discover" is not a card. */
function findBrandAndWallet(lines: string[]): { brand: CardBrand | null; wallet: Wallet | null } {
  let brand: CardBrand | null = null;
  let wallet: Wallet | null = null;
  for (const line of lines) {
    if (!isCardTenderLine(line)) continue;
    if (!wallet) {
      if (/\bapple\s*pay\b/i.test(line)) wallet = 'APPLE PAY';
      else if (/\b(google|g)\s*pay\b/i.test(line)) wallet = 'GOOGLE PAY';
      else if (/\bsamsung\s*pay\b/i.test(line)) wallet = 'SAMSUNG PAY';
    }
    if (!brand) {
      if (/\bvisa\b/i.test(line)) brand = 'VISA';
      else if (/\bmaster\s*card\b|\bmc\b/i.test(line)) brand = 'MASTERCARD';
      else if (/\bamex\b|\bamerican\s+express\b/i.test(line)) brand = 'AMEX';
      else if (/\bdiscover\b/i.test(line)) brand = 'DISCOVER';
    }
  }
  return { brand, wallet };
}

/** Four digits after a mask or a card word; 'R733' and other misreads give null, never a guess. */
function findLastFour(lines: string[]): { value: string; strong: boolean } | null {
  for (const line of lines) {
    if (!TENDER_RE.test(line) && !/\bcard\b|\baccount\b|\bacct\b/i.test(line)) continue;
    if (NOT_CARD_TENDER_RE.test(line)) continue;
    const m = line.match(new RegExp(CARD_DIGITS_SRC, 'i'));
    if (m) return { value: m[1], strong: true };
  }
  for (const line of lines) {
    if (NOT_CARD_TENDER_RE.test(line)) continue;
    const m = line.match(/(?:\*{2,}|(?<![a-z])x+|(?<![a-z])ending(?:\s+in)?)\s*:?\s*(\d{4})\b(?!\.\d)/i);
    if (m) return { value: m[1], strong: false };
  }
  return null;
}

/** A fee line: a whole-receipt charge that belongs to no item, whether printed in the item list or below the subtotal. */
export const FEE_LINE_RE = /\b(?:fees?|surcharges?|service\s+charge)\b/i;
// A row below the subtotal that names a fee is a charge only when the fee is what the row is: its label ends in a fee noun ("DAMAGE WAIVER FEE", "CREDIT CARD SURCHARGE", "DROP OFF FEE")
// or in a plain qualifier of one ("SERVICE FEE NONREFUNDABLE"). "SERVICE FEE WAIVER", "... REFUNDED" or "... COMP" end in what happened to the fee, whatever the spelling, and a label that opens
// with a reduction word ("LESS SERVICE FEE", "WAIVED FEE") is no charge either. Receipt arithmetic then has the last word: see the reconciliation where the rows are read.
const FEE_NOUNS = new Set(['FEE', 'FEES', 'SURCHARGE', 'SURCHARGES', 'CHARGE', 'CHARGES']);
const FEE_QUALIFIERS = new Set(['NONREFUNDABLE', 'NON-REFUNDABLE', 'APPLIED', 'ADDED', 'REQUIRED', 'MANDATORY']);
const LEADING_REDUCTIONS = new Set(['LESS', 'MINUS', 'NO', 'WAIVED', 'REFUNDED', 'DISCOUNTED', 'CREDITED', 'REVERSED', 'REMOVED', 'VOIDED', 'COMPED', 'REDUCED']);
/** The figures a receipt prints for what was paid: a card charge that is the whole bill (not one share of a payment split over tenders) and any GRAND TOTAL, each without a trailing note ("INCLUDES SERVICE FEE 4"). */
export const paymentFigures = (lines: string[], r: Pick<ParsedReceipt, 'cardCharge' | 'tender' | 'partialCard'>): number[] => {
  const wholeCard = r.cardCharge !== null && r.tender !== 'split' && !r.partialCard;
  return [...(wholeCard ? [r.cardCharge!] : []), ...lines.filter((l) => /\bgrand\s+total\b/i.test(l)).flatMap((l) => moneyIn(withoutTrailingFee(withoutBalanceNote(l.replace(/\s+/g, ' ').trim()))))];
};
/**
 * What the bill still owes below the subtotal: total - subtotal - tax, less the tip when it is inside the total. A tip printed after a TOTAL that leaves it out is believed only when every payment figure
 * equals the total plus the tip, and payment figures that differ from one another leave the balance unknown (null). Read from the whole receipt, wherever its pictures split it; null when the total or subtotal is unknown.
 */
export const feeBalance = (f: { total: number | null; subtotal: number | null; tax: number | null; tip: number | null; paid: number[] }): number | null => {
  if (f.total === null || f.subtotal === null) return null;
  const tip = f.tip ?? 0;
  const withTip = (m: number): boolean => Math.abs(m - cents(f.total! + tip)) <= 0.02;
  // Whole-payment figures (a whole-bill card charge, any GRAND TOTAL; callers leave out the card part of a split tender) that differ from each other settle nothing: no balance is confirmed against either, whether or not a tip is printed.
  if (f.paid.some((m) => Math.abs(m - f.paid[0]) > 0.02)) return null;
  const tipOutside = tip > 0 && f.paid.length > 0 && f.paid.every(withTip);
  return cents(f.total - f.subtotal - (f.tax ?? 0) - (tipOutside ? 0 : tip));
};
/** Whether a printed row is a priced subtotal row, the row where the parser starts reading fees below it. */
export const isSubtotalRow = (line: string): boolean => {
  const clean = withoutTrailingFee(line.replace(/\s+/g, ' ').trim());
  return moneyIn(clean).length > 0 && SUBTOTAL_RE.test(clean);
};
/** The item a single printed row reads as (as it would below a subtotal), or null; lets a caller find which picture printed a fee the whole receipt confirmed. */
export const feeRowOf = (line: string): ParsedItem | null => parseItems([withoutBalanceNote(line.replace(/\s+/g, ' ').trim())], 1, true).filter((i) => i.amount > 0)[0] ?? null;
const REDUCTION_HEADS = new Set(['DISCOUNT', 'DISCOUNTS', 'CREDIT', 'CREDITS', 'WAIVER', 'REFUND', 'REBATE', 'COUPON', 'PROMO', 'PROMOTION', 'ADJUSTMENT', 'REDUCTION', 'COMP', 'ALLOWANCE', 'REVERSAL']);
const REDUCTION_LINKS = new Set(['ON', 'OF', 'FOR', 'TO']);
export const isFeeLine = (description: string): boolean => {
  if (!FEE_LINE_RE.test(description)) return false;
  const words = description.toUpperCase().match(/[A-Z]+(?:[-'][A-Z]+)*/g) ?? [];
  if (!words.length || LEADING_REDUCTIONS.has(words[0] ?? '')) return false;
  // The explicit construction "<reduction> on/of/for/to <fee>" names a reduction of a fee; "DAMAGE WAIVER FEE" or "CREDIT CARD FEE" carry the same words without it and stay fees.
  if (REDUCTION_HEADS.has(words[0] ?? '') && REDUCTION_LINKS.has(words[1] ?? '')) return false;
  const last = words[words.length - 1] ?? '';
  return FEE_NOUNS.has(last) || FEE_QUALIFIERS.has(last);
};

/** feeRows: a row that is a fee by its label is an item even when it opens with a tender word ("CARD PROCESSING FEE"); a payment row has no fee label, so it stays out. */
function parseItems(lines: string[], stopAt: number, feeRows = false): ParsedItem[] {
  const items: ParsedItem[] = [];
  for (const line of lines.slice(0, stopAt)) {
    const qty = line.match(QTY_RE);
    if (qty && items.length) { items[items.length - 1].quantity = Number(qty[1]); continue; }
    if (/\/\s?(lb|kg|oz)\b/i.test(line)) continue;
    const m = line.match(PRICE_END_RE);
    if (!m) continue;
    let description = m[1].trim();
    let mark = m[3]?.toUpperCase() ?? null;
    if (!mark) {
      const tail = description.match(/^(.*\S)\s+([A-Za-z])$/);
      if (tail && (TAXED_MARKS.has(tail[2].toUpperCase()) || UNTAXED_MARKS.has(tail[2].toUpperCase()))) {
        description = tail[1].trim();
        mark = tail[2].toUpperCase();
      }
    }
    if (mark && !TAXED_MARKS.has(mark) && !UNTAXED_MARKS.has(mark)) continue; // not a tax mark: probably not an item line
    description = description.replace(/^\d{6,}\s+/, '').trim(); // leading product code
    // A tax-marked row is a purchase even when it is named CARD, the one tender word a product can share.
    if (!/[A-Za-z]{2}/.test(description) || (NON_ITEM_RE.test(description) && !(feeRows && isFeeRow(line)) && !(mark && /^card\b/i.test(description) && !FEE_ROW_RE.test(description) && !/\b(?:payment|processing)\b/i.test(description)))) continue;
    const amount = toNumber(m[2]);
    if (!Number.isFinite(amount)) continue;
    items.push({
      description,
      quantity: null,
      amount: cents(m[0].trimEnd().endsWith('-') && amount > 0 ? -amount : amount),
      taxed: mark === null ? null : TAXED_MARKS.has(mark),
    });
  }
  return items;
}

export function parseReceiptText(text: string): ParsedReceipt {
  const lines = joinWrappedIds(text.split(/\r?\n/).map((l) => withoutBalanceNote(l.replace(/\s+/g, ' ').trim())).filter(Boolean));
  const confidence: Record<string, number> = {};
  const out: ParsedReceipt = {
    storeName: null, purchaseDate: null, total: null, subtotal: null, tax: null, tip: null,
    cardCharge: null, partialCard: false, cardLastFour: null, cardBrand: null, wallet: null, tender: null, isRefund: false, feesWithheld: false, items: [], confidence,
  };

  out.storeName = findStore(lines);
  if (out.storeName) confidence.storeName = 0.7;

  // The first date near the top is the purchase; dates later are returns-by or loyalty dates.
  for (const [i, line] of lines.entries()) {
    const d = datesIn(line)[0];
    if (d) { out.purchaseDate = d; confidence.purchaseDate = i < 12 ? 0.9 : 0.6; break; }
  }

  let subtotalAt = -1;
  let totalAt = -1;
  const taxLines: { line: string; amount: number }[] = [];
  // Rows already read as subtotal, tip, tax or total: the fee scan below never reads them again ("SERVICE FEE TAX 2.00" is tax).
  const classified = new Set<number>();
  for (const [i, line] of lines.entries()) {
    const clean = withoutTrailingFee(line);
    const amounts = moneyIn(clean);
    // A tip line with nothing written on it still says the receipt has one: the tip is 0 until a number is printed.
    if (!amounts.length && TIP_LABEL_RE.test(line) && out.tip === null) out.tip = 0;
    if (!amounts.length) continue;
    const last = amounts[amounts.length - 1];
    if (SUBTOTAL_RE.test(clean)) {
      classified.add(i);
      if (out.subtotal === null) { out.subtotal = last; subtotalAt = i; }
    } else if (TIP_LABEL_RE.test(clean) && out.tip === null) {
      classified.add(i);
      out.tip = last;
    } else if (/\btax\b/i.test(clean) && !/taxable|exempt|before\s+tax/i.test(clean)) {
      classified.add(i);
      taxLines.push({ line, amount: last });
    } else if (TOTAL_RE.test(clean) && !NOT_TOTAL_RE.test(clean) && !isFeeRow(clean) && totalAt < 0) {
      classified.add(i);
      out.total = last; totalAt = i;
    }
  }
  let tenderAfter = totalAt;
  // A due row after a printed payment and above no tender closes the bill: it shows a balance left, never the purchase, and the payments above it are the tender. Bank payments on both sides of it cannot be told apart from one bill, so the whole slip is read and left split.
  const cleaned = lines.map(tenderText);
  const tenderRow = (i: number): boolean => !!cleaned[i] && !isFeeRow(cleaned[i]) && !DUE_ROW_RE.test(cleaned[i]) && (isCardTenderLine(cleaned[i]) || isMaskedCardLine(cleaned[i]) || namesOwnPayment(cleaned[i]) || isBareCardRow(cleaned[i]) || CASH_TENDER_RE.test(cleaned[i]) || NOT_CARD_TENDER_RE.test(cleaned[i]));
  const bankRow = (i: number): boolean => tenderRow(i) && !CASH_TENDER_RE.test(cleaned[i]) && !NOT_CARD_TENDER_RE.test(cleaned[i]);
  // The rows after a due row that belong to a gift above it: its own mask printed again, and, once a zero balance settles the gift (priced, or priced on an amount row below it), its unlabeled amount and card details.
  const settledGiftRows = (at: number): Set<number> => {
    // Only the gifts that are the last payments before the due can own what follows it; a bank payment after a gift ends its ownership.
    const before = lines.map((_, i) => i).filter((i) => i < at && tenderRow(i));
    const gifts: number[] = [];
    for (let k = before.length - 1; k >= 0 && NOT_CARD_TENDER_RE.test(cleaned[before[k]]); k--) gifts.push(before[k]);
    const masks = new Set(gifts.flatMap((i) => [...cleaned[i].matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))].map((m) => m[1])));
    const zero = moneyIn(cleaned[at]).length > 0 && moneyIn(cleaned[at]).every((a) => Math.abs(a) < 0.005);
    const settled = zero && gifts.some((i) => moneyIn(cleaned[i]).length > 0 || cleaned.slice(i + 1, at).some((l) => AMOUNT_ROW_RE.test(l) && moneyIn(l).length > 0 && !DUE_ROW_RE.test(l)));
    // A detail is the gift's only when its mask is one the gift printed (or the gift printed none) and its price is one the gift paid: a distinct priced mask is another payment.
    const amounts = new Set(gifts.flatMap((i) => [...moneyIn(cleaned[i]), ...cleaned.slice(i + 1, at).filter((l) => AMOUNT_ROW_RE.test(l)).flatMap(moneyIn)]));
    const owned = new Set<number>();
    for (let i = at + 1; i < lines.length; i++) {
      if (!cleaned[i] || isCardTenderLine(cleaned[i]) || namesOwnPayment(cleaned[i])) continue;
      const digits = [...cleaned[i].matchAll(new RegExp(CARD_DIGITS_SRC, 'gi'))].map((m) => m[1]);
      const compatible = digits.every((d) => !masks.size || masks.has(d)) && moneyIn(cleaned[i]).every((a) => amounts.has(a));
      if ((settled && compatible && (ownedDetail(i) || AMOUNT_ROW_RE.test(cleaned[i]))) || (digits.length > 0 && digits.every((d) => masks.has(d)) && moneyIn(cleaned[i]).every((a) => amounts.has(a)))) owned.add(i);
    }
    // A heading and its wrapped price belong to the gift together: a heading whose price the gift does not own is another payment's.
    for (const i of [...owned]) {
      if (moneyIn(cleaned[i]).length) continue;
      const j = cleaned.findIndex((l, k) => k > i && !!l && !isStatusRow(l));
      if (j > i && AMOUNT_ROW_RE.test(cleaned[j]) && moneyIn(cleaned[j]).length && !owned.has(j)) owned.delete(i);
    }
    return owned;
  };
  const dueLayout = (at: number): 'opening' | 'closing' | 'straddle' => {
    const before = lines.map((_, i) => i).filter((i) => i < at && tenderRow(i));
    // A price counts only on a tender row or on the amount row that follows one; a fee or an item above the payment does not make it complete.
    const priced = before.length > 0 && cleaned.slice(before[0], at).some((l, k) => moneyIn(l).length > 0 && !isFeeRow(l) && !DUE_ROW_RE.test(l) && (tenderRow(before[0] + k) || AMOUNT_ROW_RE.test(l)));
    const owned = settledGiftRows(at);
    const after = lines.some((_, i) => i > at && tenderRow(i) && !owned.has(i));
    if (!priced) return 'opening';
    if (!after) return 'closing';
    return before.some(bankRow) ? 'straddle' : 'opening';
  };
  let dueIsTender = false;
  // The same ownership grouping uses: a named bank card row, cash or an explicitly labelled payment. A gift product line such as "VISA GIFT CARD 30.00" and a bare mask such as "Store #1234" are not one.
  // A card detail printed under a gift or cash row is that row's, so a priced gift row starts the tender when such a detail follows it; the detail itself is a start only when no gift row precedes it.
  const detailRow = (i: number): boolean => !!cleaned[i] && ((isBareCardRow(cleaned[i]) && !ITEM_LINE_RE.test(cleaned[i])) || (!NOT_CARD_TENDER_RE.test(cleaned[i]) && MASKED_HEADING_RE.test(cleaned[i])));
  // Grouping skips empty rows (an authorization line cleaned away), fee rows and due rows, so a gift's detail may sit past them.
  // Grouping gives a gift only a bare or masked card row that names no brand; "VISA ****1111" after it is a bank payment of its own.
  const ownedDetail = (i: number): boolean => !!cleaned[i] && !isCardTenderLine(cleaned[i]) && !namesOwnPayment(cleaned[i]) && !NOT_CARD_TENDER_RE.test(cleaned[i]) && (isBareCardRow(cleaned[i]) || isMaskedCardLine(cleaned[i]));
  // The rows after a priced gift that grouping keeps with it: a generic AMOUNT row (its own card digits included) and then a bare or masked detail. A due row ends the search, so a card after an opening due is its own payment.
  const ownsDetail = (i: number): boolean => {
    for (let j = i + 1; j < cleaned.length; j++) {
      if (!cleaned[j] || isFeeRow(cleaned[j])) continue;
      if (DUE_ROW_RE.test(cleaned[j])) {
        // A zero balance settles the gift; its details go on past it, while a nonzero due opens a separate bill.
        if (moneyIn(cleaned[j]).length > 0 && moneyIn(cleaned[j]).every((a) => Math.abs(a) < 0.005)) continue;
        return false;
      }
      if (AMOUNT_ROW_RE.test(cleaned[j]) && !namesOwnPayment(cleaned[j]) && !isNonBankLabel(cleaned[j])) {
        if (new RegExp(CARD_DIGITS_SRC, 'i').test(cleaned[j])) return true;
        continue;
      }
      return ownedDetail(j);
    }
    return false;
  };
  // A priced gift settled by a zero balance below it is a payment even with no detail row of its own.
  // Only payment rows, amount rows, fees or unpriced status text may sit between the gift and that balance: a priced, marked item there means the gift row is a purchase.
  const zeroDueAfter = (i: number): boolean => {
    const due = cleaned.findIndex((l, j) => j > i && DUE_ROW_RE.test(l) && moneyIn(l).length > 0 && moneyIn(l).every((a) => Math.abs(a) < 0.005));
    return due > i && cleaned.slice(i + 1, due).every((l, k) => !l || isFeeRow(l) || !moneyIn(l).length || (AMOUNT_ROW_RE.test(l) && !ITEM_LINE_RE.test(l)) || tenderRow(i + 1 + k));
  };
  const giftOwner = (i: number): boolean => tenderRow(i) && NON_BANK_LABEL_RE.test(cleaned[i]) && moneyIn(cleaned[i]).length > 0 && !ITEM_LINE_RE.test(cleaned[i]) && (ownsDetail(i) || zeroDueAfter(i));
  const paymentRow = (i: number): boolean => tenderRow(i) && (isCardTenderLine(cleaned[i]) || namesOwnPayment(cleaned[i]) || CASH_TENDER_RE.test(cleaned[i]) || PAYMENT_WORD_RE.test(cleaned[i])
    || givenPayment(cleaned[i]) || detailRow(i)
    || (NON_BANK_LABEL_RE.test(cleaned[i]) && !moneyIn(cleaned[i]).length) || giftOwner(i));
  let paymentStart = -1;
  // The row of a closing due the whole slip is scanned around: a gift's details printed after it are the gift's, so the bank scan never sees them.
  let settledAt = -1;
  // A closing due row is no purchase total, so it does not end the items either: they stop where the payments begin.
  if (out.total !== null && DUE_ROW_RE.test(cleaned[totalAt]) && dueLayout(totalAt) !== 'opening') { settledAt = totalAt; out.total = null; totalAt = -1; tenderAfter = -1; dueIsTender = true; }
  if (out.total === null) {
    const due = lines.find((l) => /\b(balance|amount)\s+due\b/i.test(withoutTrailingFee(l)) && !isFeeRow(withoutTrailingFee(l)) && moneyIn(withoutTrailingFee(l)).length);
    if (due && dueLayout(lines.indexOf(due)) !== 'opening') {
      settledAt = lines.indexOf(due);
      tenderAfter = -1;
      dueIsTender = true;
    } else if (due) {
      const amounts = moneyIn(withoutTrailingFee(due));
      out.total = amounts[amounts.length - 1];
      confidence.total = 0.6;
      tenderAfter = lines.indexOf(due);
    }
  } else {
    confidence.total = 0.85;
  }
  // A grand total printed after the payments ("PAID BY VISA 50.00 / CASH 30.00 / TOTAL 80.00") keeps those payments as the tender: the scan starts at the first one, not below the total.
  if (out.total !== null && totalAt > 0 && !DUE_ROW_RE.test(cleaned[totalAt])) {
    const first = cleaned.findIndex((_, i) => i < totalAt && paymentRow(i));
    if (first >= 0) { tenderAfter = first - 1; paymentStart = first; }
  }
  if (out.subtotal !== null) confidence.subtotal = 0.85;
  if (out.tip !== null) confidence.tip = 0.7;

  if (taxLines.length) {
    const grand = taxLines.find((t) => /total\s+tax/i.test(t.line));
    out.tax = cents(grand ? grand.amount : taxLines.reduce((sum, t) => sum + t.amount, 0));
    confidence.tax = 0.8;
  }

  // Amount, digits and hints are read together, one card payment at a time. Several card payments
  // (or a card payment that cannot be told apart) leave all of them for a person.
  const giftRows = settledAt >= 0 ? settledGiftRows(settledAt) : new Set<number>();
  const scanned = lines.map((l, i) => (giftRows.has(i) ? '' : l));
  // The gift above a closing zero owns only the rows settledGiftRows kept; anything else printed after it is read afresh, so a gift never swallows another card's heading or wrapped price.
  // Only a gift as the last payment before the zero owns rows past it; after a bank payment the same card's detail continues across the balance.
  const lastTender = lines.map((_, i) => i).filter((i) => settledAt >= 0 && i < settledAt && tenderRow(i)).pop();
  const afterGift = lastTender !== undefined && NOT_CARD_TENDER_RE.test(cleaned[lastTender]) && !CASH_TENDER_RE.test(cleaned[lastTender]);
  const head = cardPayments(tenderLines(afterGift ? scanned.slice(0, settledAt) : scanned, tenderAfter));
  const tail = afterGift ? cardPayments(tenderLines(scanned.slice(settledAt + 1), -1)) : { payments: [], nonBank: null };
  const payments = [...head.payments, ...tail.payments];
  const nonBank = head.nonBank ?? tail.nonBank;
  const paid = tenderLines(scanned, tenderAfter);
  let brand: CardBrand | null = null;
  let wallet: Wallet | null = null;
  if (payments.length === 1 && !payments[0].ambiguous) {
    const only = payments[0];
    out.cardCharge = only.amount;
    out.partialCard = nonBank !== null;
    brand = findBrandAndWallet(only.lines).brand;
    wallet = findBrandAndWallet(only.lines).wallet;
    const four = findLastFour(only.lines);
    if (four) { out.cardLastFour = four.value; confidence.cardLastFour = four.strong ? 0.9 : 0.6; }
    out.tender = 'card';
  } else if (payments.length > 1 || payments[0]?.ambiguous) {
    out.tender = 'split';
  } else {
    // No card line carries an amount: a cash or gift-card payment settles what paid it, otherwise digits or a brand on their own still say a card paid.
    if (nonBank) {
      out.tender = nonBank;
    } else {
      const four = findLastFour(paid);
      if (four) { out.cardLastFour = four.value; confidence.cardLastFour = four.strong ? 0.9 : 0.6; }
      ({ brand, wallet } = findBrandAndWallet(paid));
      out.tender = four || brand || wallet ? 'card' : null;
    }
  }
  out.cardBrand = brand;
  out.wallet = wallet;
  // The card's amount is set before the total fallback and its confidence below.
  // A card's payment stands in for a missing total only when it is the whole bill: not beside cash or a gift, and not before a balance.
  if (out.total === null && out.cardCharge !== null && !nonBank && !dueIsTender) { out.total = out.cardCharge; confidence.total = 0.5; }
  if (out.cardCharge !== null) confidence.cardCharge = out.total === out.cardCharge ? 0.95 : 0.7;
  if (out.total !== null && out.total === out.cardCharge) confidence.total = 0.95;
  if (brand) confidence.cardBrand = 0.7;
  if (wallet) confidence.wallet = 0.8;

  out.isRefund = /\b(refund(?:ed)?\s+(?:total|amount|to)|merchandise\s+return|return\s+receipt|sale\s+return)\b/i.test(text);

  // With no subtotal or total the items end where a named payment or a due row begins, so a payment line is never an item.
  // A gift or store-credit row that prints a card number or is labelled PAID or PAYMENT is a payment, unlike a purchased "GIFT CARD 30.00 N".
  // A fee row is no payment, whatever card words its note carries.
  const paymentAt = lines.findIndex((l, i) => !isFeeRow(l) && (namesOwnPayment(l) || CASH_TENDER_RE.test(l) || DUE_ROW_RE.test(l) || givenPayment(l) || giftOwner(i)));
  const firstStop = subtotalAt >= 0 ? subtotalAt : totalAt >= 0 && (paymentAt < 0 || totalAt < paymentAt) ? totalAt : paymentAt >= 0 ? paymentAt : lines.length;
  // A payment printed above the final total ends the items where the tender scan begins.
  const stop = paymentStart >= 0 ? Math.min(firstStop, paymentStart) : firstStop;
  out.items = parseItems(lines, stop);
  if (out.items.length) {
    const sum = cents(out.items.reduce((s, i) => s + i.amount, 0));
    confidence.items = out.subtotal !== null && Math.abs(sum - out.subtotal) < 0.005 ? 0.95 : 0.7;
  }
  // A fee printed between the subtotal and the total is part of the bill but outside the item section; it is kept as a line so the split
  // can share it like tax (a fee above the subtotal is already an item line).
  // The rows run to the total or the tender below the subtotal; a total printed above the subtotal bounds nothing here.
  if (subtotalAt >= 0) {
    // The tender is found from the subtotal down, wherever the total is printed, so a fee restated on the payment slip is never read again.
    const tenderAt = lines.findIndex((_, i) => i > subtotalAt && tenderRow(i));
    const end = Math.min(...[totalAt, paymentStart, tenderAt].filter((i) => i > subtotalAt), lines.length);
    const below = lines.slice(subtotalAt + 1, end).filter((_, k) => !classified.has(subtotalAt + 1 + k));
    const rows = parseItems(below, below.length, true).filter((i) => i.amount > 0);
    // One rule for what the bill still owes below the subtotal (the balance): total - subtotal - tax, less the tip when the tip is inside the total. A tip printed after a TOTAL that leaves it out
    // is believed only when every payment figure the receipt prints (the card charge, any GRAND TOTAL) equals the total plus the tip; figures that disagree with one another settle no balance, and none leaves the tip inside the total.
    // Exactly one reading is used, so a corroborated outside tip never also matches the inside reading.
    const balance = feeBalance({ ...out, paid: paymentFigures(lines, out) });
    const total = (list: ParsedItem[]): number => cents(list.reduce((acc, f) => acc + f.amount, 0));
    // The fees are kept only when they are exactly that balance. A receipt that does not add up that way stores no fee line, so the reader's own check reports the lines as possibly missing and a person decides;
    // no charge amount is ever changed here.
    let fees = rows.filter((i) => isFeeLine(i.description));
    if (fees.length && (balance === null || Math.abs(total(fees) - balance) > 0.02)) fees = [];
    // Any row that names a fee and was not kept leaves the person told, unless the totals account for it: nothing is owed, or the balance is exactly the rows taken off.
    const left = rows.filter((i) => FEE_LINE_RE.test(i.description) && !fees.includes(i));
    if (left.length) {
      const remaining = balance === null ? null : cents(balance - total(fees));
      if (remaining === null || (Math.abs(remaining) > 0.02 && Math.abs(remaining + total(left)) > 0.02)) out.feesWithheld = true;
    }
    out.items.push(...fees.map((i) => ({ ...i, afterSubtotal: true })));
  }
  return out;
}
