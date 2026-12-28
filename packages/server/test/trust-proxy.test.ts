import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { configureTrustProxy, parseTrustProxy } from '../src/utils/trustProxy';

// Intent: LEDG-54's approved TRUST_PROXY plan (robpaolella/ledger): each person behind a trusted
// proxy gets their own sign-in limit, a forged X-Forwarded-For sent straight to the port does
// not, `true` and hop counts are refused, and the untrusted-proxy hint logs once per address.
// Runs on a scratch database; data/ is never opened.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-trust-proxy-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
const { sqlite } = await import('../src/db/index.js');
(await import('../src/db/migrate.js')).runMigrations(sqlite);
const { default: auth } = await import('../src/routes/auth.js');

afterAll(() => {
  sqlite.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const HINT = (address: string) =>
  `Ledger: requests are arriving through a proxy at ${address} that Ledger does not trust, so everyone signing in through it shares one limit. Set TRUST_PROXY=${address} to fix this.`;

const listen = (server: http.Server) => new Promise<number>((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
});

describe('sign-in limit behind a forwarding proxy', () => {
  const servers: http.Server[] = [];
  const logs: string[] = [];

  // Ledger's real login route and limiter behind the production trust wiring. Login limits are
  // keyed per address and the 60-second window outlives a test, so every test uses addresses of
  // its own. x-test-peer stands in for a peer that is not loopback, which a local test cannot be.
  async function start(trustProxy: string | undefined) {
    const app = express();
    app.use((req, _res, next) => {
      const peer = req.headers['x-test-peer'];
      if (typeof peer === 'string') Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true });
      next();
    });
    configureTrustProxy(app, trustProxy, (m) => logs.push(m));
    app.use(express.json());
    app.use('/api/auth', auth);
    const ledger = http.createServer(app);
    servers.push(ledger);
    const ledgerPort = await listen(ledger);
    // Appends the address it saw to any X-Forwarded-For the visitor sent, as Nginx Proxy Manager does.
    const proxy = http.createServer((req, res) => {
      const seen = String(req.headers['x-test-client']);
      const sent = req.headers['x-forwarded-for'];
      const out = http.request({
        host: '127.0.0.1', port: ledgerPort, path: req.url, method: req.method,
        headers: { ...req.headers, 'x-forwarded-for': sent ? `${sent}, ${seen}` : seen },
      }, (back) => { res.writeHead(back.statusCode ?? 502); back.pipe(res); });
      req.pipe(out);
    });
    servers.push(proxy);
    return { viaProxy: await listen(proxy), direct: ledgerPort };
  }
  const login = async (port: number, headers: Record<string, string> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
    });
    return res.status;
  };
  const tries = async (n: number, run: (i: number) => Promise<number>) => {
    const statuses: number[] = [];
    for (let i = 0; i < n; i++) statuses.push(await run(i));
    return statuses;
  };

  beforeEach(() => { logs.length = 0; });
  afterEach(() => { servers.splice(0).forEach((s) => s.close()); });

  it('gives two people behind a trusted appending proxy separate limits, whatever header they forge', async () => {
    const { viaProxy } = await start('127.0.0.1');
    const person = (client: string, i: number) => ({ 'x-test-client': client, 'x-forwarded-for': `forged-${i}` });
    expect(await tries(6, (i) => login(viaProxy, person('198.51.100.1', i)))).toEqual([401, 401, 401, 401, 401, 429]);
    expect(await login(viaProxy, person('198.51.100.2', 0))).toBe(401);
    expect(logs).toEqual([]);
  });

  it('shares one limit when trust is off, and logs the proxy once', async () => {
    const { viaProxy } = await start('off');
    // The proxy is a real loopback peer, which the unset default would trust, so only an installed off shares the limit.
    const through = (client: string) => ({ 'x-test-client': client });
    expect(await tries(5, () => login(viaProxy, through('198.51.100.3')))).toEqual([401, 401, 401, 401, 401]);
    expect(await login(viaProxy, through('198.51.100.4'))).toBe(429);
    expect(logs).toEqual([HINT('127.0.0.1')]);
  });

  it('ignores header claims from a non-loopback peer when TRUST_PROXY is unset', async () => {
    const { direct } = await start(undefined);
    const claim = (i: number) => ({ 'x-test-peer': '192.0.2.60', 'x-forwarded-for': `198.51.100.${i + 10}` });
    expect(await tries(7, (i) => login(direct, claim(i)))).toEqual([401, 401, 401, 401, 401, 429, 429]);
  });

  it('still limits a forged X-Forwarded-For sent straight to the port', async () => {
    const { direct } = await start('203.0.113.9');
    expect(await tries(8, (i) => login(direct, { 'x-test-peer': '192.0.2.80', 'x-forwarded-for': `198.51.100.${i + 30}` })))
      .toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
  });

  it('logs the hint once for each of two untrusted peers, with the exact words', async () => {
    const { direct } = await start('203.0.113.9');
    for (const peer of ['192.0.2.70', '192.0.2.70', '192.0.2.71', '192.0.2.71']) {
      await login(direct, { 'x-test-peer': peer, 'x-forwarded-for': '198.51.100.99' });
    }
    expect(logs).toEqual([HINT('192.0.2.70'), HINT('192.0.2.71')]);
  });

  it('logs nothing for a trusted peer or a request without X-Forwarded-For', async () => {
    const { direct } = await start('203.0.113.9');
    await login(direct, { 'x-test-peer': '203.0.113.9', 'x-forwarded-for': '198.51.100.98' });
    await login(direct, { 'x-test-peer': '192.0.2.72' });
    expect(logs).toEqual([]);
  });
});

describe('startup wiring', () => {
  const trusts = (setting: string | undefined, address: string, log = vi.fn()) => {
    const app = express();
    configureTrustProxy(app, setting, log);
    return { trusted: (app.get('trust proxy fn') as (a: string, hop: number) => boolean)(address, 0), log };
  };

  it('trusts only loopback when TRUST_PROXY is unset, so a non-loopback peer cannot claim a client address', () => {
    expect(trusts(undefined, '127.0.0.1').trusted).toBe(true);
    expect(trusts(undefined, '203.0.113.50').trusted).toBe(false);
  });

  it.each(['true', '1', '2'])('refuses TRUST_PROXY=%s and trusts only loopback', (value) => {
    expect(trusts(value, '127.0.0.1').trusted).toBe(true);
    const { trusted, log } = trusts(value, '203.0.113.50');
    expect(trusted).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain(`ignoring TRUST_PROXY=${value}`);
  });

  it.each(['10.0.0.0/0', '::/0', '0.0.0.0/0'])('falls back to loopback instead of failing startup on %s', (value) => {
    const { trusted, log } = trusts(value, '10.1.2.3');
    expect(trusted).toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('refuses a setting Express itself would reject, without stopping startup', () => {
    const app = express();
    const log = vi.fn();
    vi.spyOn(app, 'set').mockImplementationOnce(() => { throw new TypeError('invalid range on address: x'); });
    configureTrustProxy(app, '10.0.0.0/8', log);
    expect(app.get('trust proxy')).toBe('loopback');
    expect(log.mock.calls[0][0]).toContain('invalid range on address: x');
  });
});

describe('parseTrustProxy', () => {
  it.each([
    [undefined, 'loopback'],
    ['', 'loopback'],
    ['loopback', 'loopback'],
    ['172.18.0.2', '172.18.0.2'],
    ['10.0.0.0/8', '10.0.0.0/8'],
    ['10.0.0.0/32', '10.0.0.0/32'],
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

  it.each(['true', 'TRUE', '1', '3', 'nginx', '10.0.0.0/0', '::/0', '10.0.0.0/33', '10.0.0.0/8/8', 'loopback,5'])(
    'refuses %j, logs why, and keeps the loopback default',
    (raw) => {
      const log = vi.fn();
      expect(parseTrustProxy(raw, log)).toBe('loopback');
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0][0]).toContain(`ignoring TRUST_PROXY=${raw}`);
    },
  );
});
