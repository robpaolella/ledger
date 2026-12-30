import { normalizeMerchantName } from './merchantNormalize.js';

/**
 * Whether two statement or store names are one seller. This is the comparison the
 * receipt matcher uses for its store check, kept as its own pure module so refund
 * pairing and receipt matching share one tested contract.
 */

/**
 * Wallet purchases reach the statement as "AplPay TARGET" or "GglPay TST* TACOS". Ledger's shared
 * merchant cleanup keeps those prefixes; until it learns to drop them, matching strips them here
 * and nowhere else.
 */
const WALLET_PREFIX = /^\s*(?:apl\s?pay|ggl\s?pay)\b[\s*:-]*/i;
export const stripWalletPrefix = (text: string): string => text.replace(WALLET_PREFIX, '');

const FILLER = new Set(['inc', 'llc', 'co', 'corp', 'the', 'and', 'com', 'www', 'store', 'stores', 'usa', 'us']);
function storeTokens(text: string | null | undefined): Set<string> {
  if (!text) return new Set();
  const cleaned = normalizeMerchantName(stripWalletPrefix(text)).toLowerCase();
  return new Set(cleaned.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !FILLER.has(t)));
}

/** One name's words all appear in the other's (either way round), and they are not trivially short. */
export function storesAgree(store: string | null, otherTexts: (string | null | undefined)[]): boolean {
  const a = storeTokens(store);
  if (!a.size) return false;
  for (const text of otherTexts) {
    const b = storeTokens(text);
    if (!b.size) continue;
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    if ([...small].every((t) => large.has(t)) && [...small].join('').length >= 4) return true;
  }
  return false;
}
