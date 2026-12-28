import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { configureTrustProxy, parseTrustProxy, untrustedProxyHint } from '../src/utils/trustProxy';

// Intent: LEDG-54's approved TRUST_PROXY plan (robpaolella/ledger): each person behind a trusted
// proxy gets their own sign-in limit, a forged X-Forwarded-For sent straight to the port does
// not, `true` and hop counts are refused, and the untrusted-proxy hint logs once per address.
// Runs on a scratch database; data/ is never opened.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-trust-proxy-'));
process.env.DATABASE_PATH = path.join(scratch, 'test.db');
const { sqlite } = await import('../src/db/index.js');
(await import('../src/db/migrate.js')).runMigrations(sqlite);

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

  // Ledger's real login route and limiter behind the production trust wiring, reached only
  // through a small forwarding proxy that appends X-Forwarded-For like a real reverse proxy.
  async function start(trustProxy: string | undefined) {
    vi.resetModules();
    const { default: freshAuth } = await import('../src/routes/auth.js');
    const app = express();
    configureTrustProxy(app, trustProxy, (m) => logs.push(m));
    app.use(express.json());
    app.use('/api/auth', freshAuth);
    const ledger = http.createServer(app);
    servers.push(ledger);
    const ledgerPort = await listen(ledger);
    const proxy = http.createServer((req, res) => {
      const out = http.request({
        host: '127.0.0.1', port: ledgerPort, path: req.url, method: req.method,
        headers: { ...req.headers, 'x-forwarded-for': String(req.headers['x-real-ip']) },
      }, (back) => { res.writeHead(back.statusCode ?? 502); back.pipe(res); });
      req.pipe(out);
    });
    servers.push(proxy);
    return { viaProxy: await listen(proxy), direct: ledgerPort };
  }
  const login = async (port: number, client?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(client ? { 'x-real-ip': client, 'x-forwarded-for': client } : {}) },
      body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
    });
    return res.status;
  };

  beforeEach(() => { logs.length = 0; });
  afterEach(() => { servers.splice(0).forEach((s) => s.close()); });

  it('gives two people behind a trusted proxy separate login limits', async () => {
    const { viaProxy } = await start('127.0.0.1');
    for (let i = 0; i < 5; i++) expect(await login(viaProxy, '198.51.100.1')).toBe(401);
    expect(await login(viaProxy, '198.51.100.1')).toBe(429);
    expect(await login(viaProxy, '198.51.100.2')).toBe(401);
    expect(logs).toEqual([]);
  });

  it('shares one limit when trust is off, and logs the proxy once', async () => {
    const { viaProxy } = await start('off');
    for (let i = 0; i < 5; i++) expect(await login(viaProxy, '198.51.100.1')).toBe(401);
    expect(await login(viaProxy, '198.51.100.2')).toBe(429);
    expect(logs).toEqual([HINT('127.0.0.1')]);
  });

  it('still limits a forged X-Forwarded-For sent straight to the port', async () => {
    const { direct } = await start('203.0.113.9');
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push(await login(direct, `198.51.100.${i + 1}`));
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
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

describe('untrusted proxy hint', () => {
  const fakeRequest = (remote: string) => ({ socket: { remoteAddress: remote }, headers: { 'x-forwarded-for': '198.51.100.1' } }) as unknown as Request;

  it('logs once for each of two distinct untrusted peers, with the exact words', () => {
    const app = express();
    app.set('trust proxy', '203.0.113.9');
    const log = vi.fn();
    const hint = untrustedProxyHint(app, log);
    const next = vi.fn();
    for (const peer of ['192.0.2.10', '192.0.2.10', '::ffff:192.0.2.11', '192.0.2.11']) hint(fakeRequest(peer), {} as never, next);
    expect(log.mock.calls.map((c) => c[0])).toEqual([HINT('192.0.2.10'), HINT('192.0.2.11')]);
    expect(next).toHaveBeenCalledTimes(4);
  });

  it('logs nothing for a trusted peer or a request without X-Forwarded-For', () => {
    const app = express();
    app.set('trust proxy', '203.0.113.9');
    const log = vi.fn();
    const hint = untrustedProxyHint(app, log);
    hint(fakeRequest('203.0.113.9'), {} as never, vi.fn());
    hint({ socket: { remoteAddress: '192.0.2.10' }, headers: {} } as unknown as Request, {} as never, vi.fn());
    expect(log).not.toHaveBeenCalled();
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
