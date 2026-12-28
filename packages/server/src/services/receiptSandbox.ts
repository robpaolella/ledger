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

const CHILD_SOURCE = String.raw`
let worker;
const reply = (message) => process.send(message);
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

export class Sandbox {
  private child: ChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private next = 1;
  private idleTimer: NodeJS.Timeout | null = null;

  /** `idleMs`: stop the child after this long without work (0: never). `source` replaces the child's program (tests). */
  constructor(private readonly idleMs = 0, private readonly source = CHILD_SOURCE) {}

  private start(): ChildProcess {
    if (this.child) return this.child;
    const child = spawn(process.execPath, ['--max-old-space-size=1536', '-e', this.source], {
      cwd: MODULE_ROOT, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
    });
    child.on('message', (m: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
      this.armIdle();
    });
    const gone = () => {
      if (this.child === child) this.child = null;
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('The reading process stopped')); this.pending.delete(id); }
    };
    child.on('exit', gone);
    child.on('error', gone);
    this.child = child;
    return child;
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (this.idleMs && !this.pending.size && this.child) {
      this.idleTimer = setTimeout(() => this.kill(), this.idleMs);
      this.idleTimer.unref();
    }
  }

  /** The child's pid while it runs (tests check it is gone after a kill). */
  get pid(): number | undefined { return this.child?.pid; }

  call<T>(op: string, payload: unknown, timeoutMs?: number): Promise<T> {
    const child = this.start();
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs) entry.timer = setTimeout(() => { this.kill(); }, timeoutMs).unref();
      this.pending.set(id, entry);
      child.send({ id, op, payload }, (err) => {
        if (err && this.pending.delete(id)) { clearTimeout(entry.timer); reject(err); }
      });
    });
  }

  /** Stop the child now and fail what it was doing. */
  kill(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const child = this.child;
    if (!child) return;
    this.child = null;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('The reading process was stopped')); this.pending.delete(id); }
    child.kill('SIGKILL');
  }
}
