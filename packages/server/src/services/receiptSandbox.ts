import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * Work on untrusted receipt files that cannot be interrupted from inside this process (the OCR
 * engine's start-up, PDF parsing, HEIC decoding) runs in a child process. Giving up on it kills
 * the process, which stops whatever it was doing, even a busy loop or an engine that never
 * finished starting. Requests are answered one at a time; a kill fails every request in flight.
 */

/** Resolves modules from the server package, whether this runs from src/ or dist/. */
const MODULE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Runs beside the child's own work, in its own thread, so it still fires while the main thread is
 * stuck in synchronous parsing (which cannot hear the channel close): the child stops itself once
 * the process that started it is gone, however that process ended.
 */
export const WATCHDOG = String.raw`
{
  const { Worker } = require('node:worker_threads');
  // The server that started this child, named at launch: a child started just as the server died
  // would otherwise take its new, adoptive parent for the original one.
  new Worker('const { workerData: parent } = require("node:worker_threads"); const alone = () => { if (process.ppid !== parent) process.kill(process.pid, "SIGKILL"); }; alone(); setInterval(alone, 1000);', { eval: true, workerData: Number(process.env.RECEIPT_PARENT_PID) }).unref();
}
`;

export const CHILD_SOURCE = WATCHDOG + String.raw`
let worker;
const reply = (message) => process.send(message);
process.on('disconnect', () => process.exit(0));
const ops = {
  async ocr({ image, langPath }) {
    if (!worker) {
      const { createWorker } = require('tesseract.js');
      worker = await createWorker('eng', 1, { langPath, gzip: true, cacheMethod: 'none' });
    }
    const { data } = await worker.recognize(Buffer.from(image));
    return { text: data.text };
  },
  async pdf({ data, text }) {
    // The PDF.js build in unpdf patches Iterator.prototype but names the global itself, which Node 20 lacks.
    if (typeof globalThis.Iterator === 'undefined') {
      const proto = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
      globalThis.Iterator = Object.assign(function Iterator() {}, { prototype: proto });
    }
    const { getResolvedPDFJS, extractText } = await import('unpdf');
    const { getDocument } = await getResolvedPDFJS();
    const task = getDocument({ data: new Uint8Array(data), useSystemFonts: true, useWasm: false });
    try {
      const doc = await task.promise;
      const out = { pages: doc.numPages };
      if (text) out.text = (await extractText(doc, { mergePages: true })).text;
      return out;
    } finally { await task.destroy().catch(() => undefined); }
  },
  async heic({ data, maxPixels, quality }) {
    const decode = require('heic-decode');
    const images = await decode.all({ buffer: Buffer.from(data) });
    try {
      const pixels = images[0] ? images[0].width * images[0].height : 0;
      if (pixels > maxPixels) return { tooLarge: true };
    } finally { images.dispose(); }
    const out = await require('heic-convert')({ buffer: Buffer.from(data), format: 'JPEG', quality });
    return { jpeg: Buffer.from(out) };
  },
};
process.on('message', async ({ id, op, payload }) => {
  try { reply({ id, ok: true, result: await ops[op](payload) }); }
  catch (err) { reply({ id, ok: false, error: String(err && err.message || err) }); }
});
`;

interface Pending { resolve: (value: unknown) => void; reject: (err: Error) => void; timer?: NodeJS.Timeout }
/** One child and the requests it alone owes an answer: a retiring child can never fail its replacement's requests. */
interface Live { process: ChildProcess; pending: Map<number, Pending> }

/** Every running child, so none outlives this process (the child also exits when its channel to us closes). */
const running = new Set<ChildProcess>();
/** Stop every running child now; called when this process is told to stop, which skips its exit listener. */
export function stopAllSandboxes(): void { for (const child of running) child.kill('SIGKILL'); }
process.once('exit', stopAllSandboxes);

/** A stop signal ends the process without running its exit listeners; exiting from a handler does run them, which stops the children. The server calls this once at start. */
export function stopSandboxesOnSignals(): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
}

export class Sandbox {
  private live: Live | null = null;
  private next = 1;
  private idleTimer: NodeJS.Timeout | null = null;

  /** `idleMs`: stop the child after this long without work (0: never). `source` replaces the child's program (tests). */
  constructor(private readonly idleMs = 0, private readonly source = CHILD_SOURCE) {}

  private start(): Live {
    if (this.live) return this.live;
    const child = spawn(process.execPath, ['--max-old-space-size=1536', '-e', this.source], {
      cwd: MODULE_ROOT, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
      env: { ...process.env, RECEIPT_PARENT_PID: String(process.pid) },
    });
    const live: Live = { process: child, pending: new Map() };
    running.add(child);
    child.on('message', (m: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const p = live.pending.get(m.id);
      if (!p) return;
      live.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
      if (this.live === live) this.armIdle();
    });
    const gone = () => {
      running.delete(child);
      if (this.live === live) this.live = null;
      this.failAll(live, 'The reading process stopped');
    };
    child.on('exit', gone);
    child.on('error', gone);
    this.live = live;
    return live;
  }

  private failAll(live: Live, message: string): void {
    for (const [id, p] of live.pending) { clearTimeout(p.timer); p.reject(new Error(message)); live.pending.delete(id); }
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.idleMs && this.live && !this.live.pending.size) {
      this.idleTimer = setTimeout(() => this.kill(), this.idleMs);
      this.idleTimer.unref();
    }
  }

  /** The child's pid while it runs (tests check it is gone after a kill). */
  get pid(): number | undefined { return this.live?.process.pid; }

  call<T>(op: string, payload: unknown, timeoutMs?: number): Promise<T> {
    const live = this.start();
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs) entry.timer = setTimeout(() => { if (this.live === live) this.kill(); else live.process.kill('SIGKILL'); }, timeoutMs).unref();
      live.pending.set(id, entry);
      live.process.send({ id, op, payload }, (err) => {
        if (err && live.pending.delete(id)) { clearTimeout(entry.timer); reject(err); }
      });
    });
  }

  /** Stop the child now and fail what it was doing; the next call starts a new one at once. */
  kill(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const live = this.live;
    if (!live) return;
    this.live = null;
    this.failAll(live, 'The reading process was stopped');
    live.process.kill('SIGKILL');
  }
}
