import net from 'node:net';
import type { Express, Request, Response, NextFunction } from 'express';

export const DEFAULT_TRUST_PROXY = 'loopback';

const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

type Log = (message: string) => void;

function isCidr(token: string): boolean {
  const [addr, bits, extra] = token.split('/');
  if (extra !== undefined || bits === undefined || !/^\d{1,3}$/.test(bits)) return false;
  const family = net.isIP(addr);
  // proxy-addr (Express) throws at startup on a /0 prefix, so it must not pass here
  return (family === 4 && Number(bits) >= 1 && Number(bits) <= 32) || (family === 6 && Number(bits) >= 1 && Number(bits) <= 128);
}

/**
 * Turns the TRUST_PROXY setting into a value for Express's 'trust proxy'. `true` and hop
 * counts are refused on purpose: they make Express believe the client address named by any
 * X-Forwarded-For header, so a forged header would give every attacker a fresh sign-in limit.
 */
export function parseTrustProxy(raw: string | undefined, log: Log = console.warn): string | false {
  const value = raw?.trim();
  if (!value) return DEFAULT_TRUST_PROXY;
  const lower = value.toLowerCase();
  if (lower === 'off' || lower === 'false') return false;

  const refuse = (why: string): string => {
    log(`Ledger: ignoring TRUST_PROXY=${value}: ${why} Using "${DEFAULT_TRUST_PROXY}" instead.`);
    return DEFAULT_TRUST_PROXY;
  };
  if (lower === 'true') {
    return refuse('"true" would trust every X-Forwarded-For header, which lets anyone dodge the sign-in limit. Name your proxy\'s address instead.');
  }
  if (/^\d+$/.test(value)) {
    return refuse('a hop count would trust any X-Forwarded-For header sent straight to Ledger. Name your proxy\'s address instead.');
  }
  const tokens = value.split(',').map((t) => t.trim());
  const bad = tokens.find((t) => !(NAMED_RANGES.has(t.toLowerCase()) || net.isIP(t) !== 0 || isCidr(t)));
  if (bad !== undefined) {
    return refuse(`"${bad}" is not an address, a CIDR subnet with a prefix of at least 1, or one of loopback, linklocal and uniquelocal.`);
  }
  return tokens.map((t) => (NAMED_RANGES.has(t.toLowerCase()) ? t.toLowerCase() : t)).join(', ');
}

/** Sets 'trust proxy' from TRUST_PROXY and installs the hint; index.ts and the tests share it. */
export function configureTrustProxy(app: Express, setting: string | undefined, log: Log = console.warn): void {
  const parsed = parseTrustProxy(setting, log);
  try {
    app.set('trust proxy', parsed);
  } catch (err) {
    // Express compiles the value here; a range it rejects must not stop Ledger from starting
    log(`Ledger: ignoring TRUST_PROXY=${setting}: ${(err as Error).message}. Using "${DEFAULT_TRUST_PROXY}" instead.`);
    app.set('trust proxy', DEFAULT_TRUST_PROXY);
  }
  app.use(untrustedProxyHint(app, log));
}

const MAX_REMEMBERED = 1000;

/**
 * Logs once per address when X-Forwarded-For arrives from a connection Ledger does not trust.
 * Without that trust every person behind the proxy shares the proxy's single sign-in limit.
 * Must run after app.set('trust proxy', ...), which builds the check this reads.
 */
export function untrustedProxyHint(app: Express, log: Log = console.warn) {
  const seen = new Set<string>();
  return (req: Request, _res: Response, next: NextFunction): void => {
    const remote = req.socket.remoteAddress;
    if (remote && req.headers['x-forwarded-for'] && !app.get('trust proxy fn')(remote, 0)) {
      const address = remote.replace(/^::ffff:/, '');
      if (!seen.has(address) && seen.size < MAX_REMEMBERED) {
        seen.add(address);
        log(`Ledger: requests are arriving through a proxy at ${address} that Ledger does not trust, so everyone signing in through it shares one limit. Set TRUST_PROXY=${address} to fix this.`);
      }
    }
    next();
  };
}
