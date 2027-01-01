import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type Database from 'better-sqlite3';
import { getConfig } from './appConfig.js';
import { stripThink } from './llmCategorize.js';
import type { ParsedItem, ParsedReceipt } from './receiptParser.js';

/**
 * The optional local-model help for receipts (Ollama). The built-in reader works without
 * it; the model adds item categories and takes receipts the built-in reader could not read.
 * Same rule as the transaction categorizer: it can only add. Any error, timeout or malformed
 * reply returns null and the built-in result stands.
 */

export interface VisionSettings {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** The one address every request goes to, set by `verifiedVision` once it has checked that runner. */
  pin?: { address: string; family: number };
}

/**
 * Receipt pictures and item lists may only go to an Ollama service on this machine or this
 * household's own network. The address is shared with the transaction categorizer, which may
 * point anywhere, so it is checked again here: by its spelling first, then, at the moment of
 * connecting, by the addresses it actually resolves to (see `localRequest`).
 */
export function isPrivateAddress(ip: string): boolean {
  const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const address = mapped ? mapped[1] : ip.toLowerCase();
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return net.isIPv6(address) && (address === '::1' || /^(fe[89ab]|f[cd])/.test(address));
}

export function isLocalEndpoint(baseUrl: string): boolean {
  let url: URL;
  try { url = new URL(baseUrl); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return isPrivateAddress(host);
  if (host === 'localhost' || host === 'host.docker.internal' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  // A single-word name such as "ollama" is a container or LAN machine; whether it really is one is checked on connect.
  return /^[a-z0-9-]+$/.test(host) && !/^\d+$/.test(host);
}

/** The address a name resolves to, only if every address it resolves to is on the household's own network. */
function resolveLocal(baseUrl: string): Promise<{ address: string; family: number } | null> {
  let host: string;
  try { host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return Promise.resolve(null); }
  const literal = net.isIP(host);
  if (literal) return Promise.resolve(isPrivateAddress(host) ? { address: host, family: literal } : null);
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      const list = (addresses ?? []) as dns.LookupAddress[];
      if (err || !list.length || !list.every((a) => isPrivateAddress(a.address))) return resolve(null);
      resolve({ address: list[0].address, family: list[0].family });
    });
  });
}

const MAX_REPLY_BYTES = 4 * 1024 * 1024;

/** One request to the model service at a verified address: no redirects followed, the reply size capped. */
function localRequest(baseUrl: string, pin: { address: string; family: number }, path: string, method: 'GET' | 'POST', body: string | undefined, timeoutMs: number): Promise<{ status: number; text: string } | null> {
  return new Promise((resolve) => {
    let url: URL;
    try { url = new URL(`${baseUrl}${path}`); } catch { return resolve(null); }
    const secure = url.protocol === 'https:';
    // Connect to the address that was verified, whatever the name resolves to now.
    const lookup = ((_host: string, options: { all?: boolean }, cb: (...a: unknown[]) => void) => {
      if (options.all) cb(null, [{ address: pin.address, family: pin.family }]); else cb(null, pin.address, pin.family);
    }) as net.LookupFunction;
    // A private agent per request: the shared agent pools sockets by name and port, so a reused
    // connection would skip the lookup above, and with proxy support switched on in the
    // environment it can route through a proxy instead of connecting directly.
    const agent = secure ? new https.Agent({ keepAlive: false, lookup }) : new http.Agent({ keepAlive: false, lookup });
    const send = secure ? https.request : http.request;
    const req = send(url, {
      method, timeout: timeoutMs, agent, lookup,
      headers: { Connection: 'close', ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }) },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_REPLY_BYTES) { req.destroy(); resolve(null); } else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => resolve(null));
    });
    const deadline = setTimeout(() => { req.destroy(); resolve(null); }, timeoutMs);
    req.on('close', () => { clearTimeout(deadline); agent.destroy(); });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end(body);
  });
}

/** Ollama's hosted models run in the cloud even when asked through the local service. */
const isCloudName = (model: string): boolean => /(?:^|[:\-_/])cloud$/i.test(model);

/** The AI categorizer's Ollama address plus a vision-capable model chosen for receipts; null = off (or not local). */
export function visionConfig(sqlite: Database.Database): VisionSettings | null {
  const baseUrl = (getConfig(sqlite, 'llm.base_url') ?? '').trim().replace(/\/+$/, '');
  const model = (getConfig(sqlite, 'receipts.vision_model') ?? '').trim();
  if (!baseUrl || !model || !isLocalEndpoint(baseUrl) || isCloudName(model)) return null;
  // A vision model takes tens of seconds per receipt on a CPU-only host.
  const timeoutMs = Math.max(10_000, Number(getConfig(sqlite, 'receipts.vision_timeout_ms') ?? 180_000) || 180_000);
  return { baseUrl, model, timeoutMs };
}

/**
 * Settings that are safe to use right now: the address spelling is local, the service reports its
 * cloud use disabled, and it lists the model as one it runs (a hosted model is listed with a remote host). Anything that
 * cannot be confirmed counts as off, and the built-in reading stands.
 */
export async function verifiedVision(sqlite: Database.Database): Promise<VisionSettings | null> {
  const cfg = visionConfig(sqlite);
  if (!cfg) return null;
  // Ollama can forward a request to its hosted service when cloud use is on; only a server that
  // reports cloud use disabled is known to keep receipt pictures and purchases on this network.
  const pin = await resolveLocal(cfg.baseUrl);
  if (!pin) return null;
  const status = await localRequest(cfg.baseUrl, pin, '/api/status', 'GET', undefined, 10_000);
  if (!status || status.status !== 200) return null;
  try { if ((JSON.parse(status.text) as { cloud?: { disabled?: unknown } }).cloud?.disabled !== true) return null; } catch { return null; }
  const reply = await localRequest(cfg.baseUrl, pin, '/api/tags', 'GET', undefined, 10_000);
  if (!reply || reply.status !== 200) return null;
  try {
    const models = (JSON.parse(reply.text) as { models?: { name?: string; model?: string; remote_host?: unknown; remote_model?: unknown }[] }).models;
    const entry = models?.find((m) => m.name === cfg.model || m.model === cfg.model);
    return entry && !entry.remote_host && !entry.remote_model ? { ...cfg, pin } : null;
  } catch { return null; }
}

async function chat(
  cfg: VisionSettings, system: string, user: string, schema: object, images: string[] | undefined,
): Promise<string | null> {
  if (!cfg.pin) return null; // only a verified runner is ever sent anything
  const reply = await localRequest(cfg.baseUrl, cfg.pin, '/api/chat', 'POST', JSON.stringify({
    model: cfg.model, stream: false, think: false, format: schema, keep_alive: '30m',
    options: { temperature: 0, num_ctx: 8192 },
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user, ...(images ? { images } : {}) },
    ],
  }), cfg.timeoutMs);
  if (!reply || reply.status < 200 || reply.status > 299) return null;
  try { return (JSON.parse(reply.text) as { message?: { content?: string } }).message?.content ?? null; } catch { return null; }
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

const READ_SCHEMA = {
  type: 'object',
  properties: {
    storeName: { type: ['string', 'null'] },
    purchaseDate: { type: ['string', 'null'] },
    total: { type: ['number', 'null'] },
    subtotal: { type: ['number', 'null'] },
    tax: { type: ['number', 'null'] },
    tip: { type: ['number', 'null'] },
    cardLastFour: { type: ['string', 'null'] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['description', 'amount'],
        properties: { description: { type: 'string' }, amount: { type: 'number' }, taxed: { type: ['boolean', 'null'] } },
      },
    },
  },
};

/** Validate a vision reply; fields that are not plainly right are dropped, not repaired. */
export function parseVisionReceipt(content: string): Partial<ParsedReceipt> | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(stripThink(content));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const out: Partial<ParsedReceipt> = {};
  if (typeof raw.storeName === 'string' && raw.storeName.trim()) out.storeName = raw.storeName.trim().slice(0, 120);
  if (typeof raw.purchaseDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.purchaseDate)
    && !Number.isNaN(Date.parse(raw.purchaseDate))) out.purchaseDate = raw.purchaseDate;
  for (const k of ['total', 'subtotal', 'tax', 'tip'] as const) {
    const v = num(raw[k]);
    if (v !== null) out[k] = v;
  }
  if (typeof raw.cardLastFour === 'string' && /^\d{4}$/.test(raw.cardLastFour)) out.cardLastFour = raw.cardLastFour;
  if (Array.isArray(raw.items)) {
    const items: ParsedItem[] = [];
    for (const it of raw.items as Record<string, unknown>[]) {
      const amount = num(it?.amount);
      if (typeof it?.description !== 'string' || !it.description.trim() || amount === null) continue;
      items.push({
        description: it.description.trim().slice(0, 200), quantity: null, amount,
        taxed: typeof it.taxed === 'boolean' ? it.taxed : null,
      });
    }
    out.items = items;
  }
  return Object.keys(out).length ? out : null;
}

/** Read a receipt photo with the vision model. */
export async function readWithVision(
  cfg: VisionSettings, image: Buffer,
): Promise<Partial<ParsedReceipt> | null> {
  const content = await chat(
    cfg,
    'You read store receipts. Answer only with JSON. Use null for anything you cannot read; never guess digits.',
    'Read this receipt: store name, purchase date (yyyy-mm-dd), total, subtotal, tax, tip, the last four digits of the card used, and each item line with its price and whether it is marked taxed.',
    READ_SCHEMA, [image.toString('base64')],
  );
  return content ? parseVisionReceipt(content) : null;
}

const CATEGORY_SCHEMA = {
  type: 'object',
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        required: ['key', 'categoryId'],
        properties: { key: { type: 'integer' }, categoryId: { type: ['integer', 'null'] } },
      },
    },
  },
};

/** Suggest a category per item; the map holds only items given a category the household actually has. */
export async function categorizeItems(
  sqlite: Database.Database, cfg: VisionSettings, storeName: string | null,
  items: { key: number; description: string; amount: number }[],
  examples: string[] = [],
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (!items.length) return out;
  const cats = sqlite.prepare("SELECT id, group_name, sub_name FROM categories WHERE type = 'expense' ORDER BY group_name, sub_name")
    .all() as { id: number; group_name: string; sub_name: string }[];
  const valid = new Set(cats.map((c) => c.id));
  const content = await chat(
    cfg,
    'You categorize items bought at a store. Choose one category id per item from the list, or null when unsure. Answer only with JSON.',
    `Store: ${storeName ?? 'unknown'}\nCategories:\n${cats.map((c) => `${c.id}: ${c.group_name} > ${c.sub_name}`).join('\n')}\n${examples.length ? `\nThis household's past decisions (follow these patterns):\n${examples.join('\n')}\n` : ''}\nItems:\n${items.map((i) => `${i.key}: ${i.description} (${i.amount.toFixed(2)})`).join('\n')}`,
    CATEGORY_SCHEMA, undefined,
  );
  if (!content) return out;
  try {
    const results = (JSON.parse(stripThink(content)) as { results?: unknown }).results;
    if (!Array.isArray(results)) return out;
    const keys = new Set(items.map((i) => i.key));
    for (const r of results as { key?: unknown; categoryId?: unknown }[]) {
      if (Number.isInteger(r?.key) && keys.has(r.key as number) && Number.isInteger(r.categoryId) && valid.has(r.categoryId as number)) {
        out.set(r.key as number, r.categoryId as number);
      }
    }
  } catch { /* malformed reply: no suggestions */ }
  return out;
}
