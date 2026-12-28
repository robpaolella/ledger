import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import express from 'express';
import { parseTrustProxy, untrustedProxyHint } from '../src/utils/trustProxy';

// Intent: LEDG-54's approved TRUST_PROXY plan (robpaolella/ledger): each person behind a trusted
// proxy gets their own sign-in limit, a forged X-Forwarded-For sent straight to the port does
// not, `true` and hop counts are refused, and the untrusted-proxy hint logs once per address.
// Every test connects from 127.0.0.1, so trust 'loopback' plays a trusted proxy and
// trust 203.0.113.9 (a documentation address) plays a proxy Ledger does not trust.
const handle = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/db/index.js', async () => {
  const { drizzle } = await import('drizzle-orm/better-sqlite3');
  const schema = await import('../src/db/schema.js');
  return {
    get sqlite() { return handle.current; },
    get db() { return drizzle(handle.current as Database.Database, { schema }); },
  };
});

const HINT = (address: string) =>
  `Ledger: requests are arriving through a proxy at ${address} that Ledger does not trust, so everyone signing in through it shares one limit. Set TRUST_PROXY=${address} to fix this.`;

describe('TRUST_PROXY setting', () => {
  let server: ReturnType<express.Express['listen']> | undefined;
  let base = '';
  const logs: string[] = [];

  // The real login route and limiter (fresh per test), behind the same trust and hint wiring as index.ts.
  async function start(trustProxy: string | undefined) {
    vi.resetModules();
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, display_name TEXT NOT NULL, role TEXT NOT NULL DEFAULT \'member\', is_active INTEGER NOT NULL DEFAULT 1, twofa_enabled INTEGER NOT NULL DEFAULT 0, twofa_secret TEXT, twofa_backup_codes TEXT, twofa_enabled_at TEXT, over_budget_alerts INTEGER NOT NULL DEFAULT 1, created_at TEXT)');
    handle.current = sqlite;
    const { default: auth } = await import('../src/routes/auth.js');
    const app = express();
    app.set('trust proxy', parseTrustProxy(trustProxy, (m) => logs.push(m)));
    app.use(untrustedProxyHint(app, (m) => logs.push(m)));
    app.use(express.json());
    app.use('/api/auth', auth);
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const login = async (forwardedFor?: string) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
      body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
    });
    return res.status;
  };

  beforeEach(() => { logs.length = 0; });
  afterEach(() => { server?.close(); server = undefined; });

  it('gives two clients behind a trusted proxy separate login limits', async () => {
    await start('loopback');
    for (let i = 0; i < 5; i++) expect(await login('198.51.100.1')).toBe(401);
    expect(await login('198.51.100.1')).toBe(429);
    expect(await login('198.51.100.2')).toBe(401);
    expect(logs).toEqual([]);
  });

  it('shares one limit when the proxy is not trusted', async () => {
    await start('203.0.113.9');
    for (let i = 0; i < 5; i++) expect(await login('198.51.100.1')).toBe(401);
    expect(await login('198.51.100.2')).toBe(429);
  });

  it('still limits a forged X-Forwarded-For sent straight to the port', async () => {
    await start('203.0.113.9');
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push(await login(`198.51.100.${i + 1}`));
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
  });

  it.each(['true', '1', '2'])('refuses TRUST_PROXY=%s and trusts only loopback', (value) => {
    const logged: string[] = [];
    const app = express();
    app.set('trust proxy', parseTrustProxy(value, (m) => logged.push(m)));
    const trusts = app.get('trust proxy fn') as (address: string, hop: number) => boolean;
    expect(trusts('127.0.0.1', 0)).toBe(true);
    expect(trusts('203.0.113.50', 0)).toBe(false);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`ignoring TRUST_PROXY=${value}`);
  });

  it('logs the hint once per untrusted address, with the exact words', async () => {
    await start('203.0.113.9');
    await login('198.51.100.1');
    await login('198.51.100.2');
    expect(logs).toEqual([HINT('127.0.0.1')]);
  });

  it('logs nothing for a request without X-Forwarded-For', async () => {
    await start('203.0.113.9');
    await login();
    expect(logs).toEqual([]);
  });
});

describe('parseTrustProxy', () => {
  it.each([
    [undefined, 'loopback'],
    ['', 'loopback'],
    ['loopback', 'loopback'],
    ['172.18.0.2', '172.18.0.2'],
    ['10.0.0.0/8', '10.0.0.0/8'],
    ['fd00::/8', 'fd00::/8'],
    ['loopback, 172.18.0.0/16 ,uniquelocal', 'loopback, 172.18.0.0/16, uniquelocal'],
    ['LinkLocal', 'linklocal'],
    ['off', false],
    ['FALSE', false],
  ])('accepts %j as %j', (raw, expected) => {
    const log = vi.fn();
    expect(parseTrustProxy(raw, log)).toBe(expected);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(['true', 'TRUE', '1', '3', 'nginx', '10.0.0.0/33', '10.0.0.0/8/8', 'loopback,5'])(
    'refuses %j, logs why, and keeps the loopback default',
    (raw) => {
      const log = vi.fn();
      expect(parseTrustProxy(raw, log)).toBe('loopback');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain(`ignoring TRUST_PROXY=${raw}`);
    },
  );
});
