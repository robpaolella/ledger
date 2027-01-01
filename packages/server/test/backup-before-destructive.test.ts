import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runMigrations } from '../src/db/migrate.js';

// Release v2.0.0 adds a backup step before the startup steps that delete rows (migrate-savings-retire,
// migrate-transfer-category-dedupe, and recoverUnmatchedSplits when an older Unmatch left a split to give back). Everything here runs on a throwaway
// copy of the v1.0.2 fixture in a temp folder; no real database is touched.
const FIXTURE = path.join(__dirname, 'fixtures', 'v1.0.2', 'ledger.db');

let tmpDir: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
});

type Kind = 'savings' | 'twin';

/** A fully migrated database in WAL mode with pending work for the chosen migrations, all of it still in the WAL. */
function pendingDb(kinds: Kind[]) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-backup-gate-'));
  const file = path.join(tmpDir, 'ledger.db');
  fs.copyFileSync(FIXTURE, file);
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  runMigrations(db); // schema up to date; nothing pending yet, so no backup is made
  expect(fs.existsSync(path.join(tmpDir, 'backups'))).toBe(false);

  db.pragma('wal_autocheckpoint = 0'); // keep the seeded rows in the -wal file, as after a busy day
  const cat = db.prepare('INSERT INTO categories (group_name, sub_name, display_name, type) VALUES (?, ?, ?, ?)');
  if (kinds.includes('savings')) {
    const id = Number(cat.run('Savings', 'Vacation', 'Savings: Vacation', 'savings').lastInsertRowid);
    db.prepare('INSERT INTO budgets (category_id, month, amount) VALUES (?, ?, ?)').run(id, '2026-01', 200);
    db.prepare('INSERT INTO budget_templates (category_id, amount) VALUES (?, ?)').run(id, 200);
    db.prepare("INSERT INTO pay_cycles (label, category_id, frequency, amount) VALUES ('Vacation fund', ?, 'monthly', 200)").run(id);
  }
  if (kinds.includes('twin')) {
    const id = Number(cat.run('Transfers', 'Transfer', 'Transfers: Transfer', 'expense').lastInsertRowid);
    db.prepare('INSERT INTO budgets (category_id, month, amount) VALUES (?, ?, ?)').run(id, '2026-02', 75);
    db.prepare('INSERT INTO recurring_items (type, label, category_id, amount, freq_kind) VALUES (?, ?, ?, ?, ?)')
      .run('expense', 'Twin', id, 75, 'monthly');
  }
  return { db, file, dir: tmpDir };
}

const count = (db: Database.Database, sql: string, ...args: unknown[]) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM (${sql})`).get(...args) as { n: number }).n;
const backups = (dir: string) => {
  const d = path.join(dir, 'backups');
  return fs.existsSync(d) ? fs.readdirSync(d) : [];
};
const SAVINGS_ROWS = "SELECT 1 FROM categories WHERE type = 'savings'";
const BUDGET_ROWS = 'SELECT 1 FROM budgets UNION ALL SELECT 1 FROM budget_templates UNION ALL SELECT 1 FROM pay_cycles UNION ALL SELECT 1 FROM recurring_items';
const TWINS = "SELECT 1 FROM categories WHERE group_name = 'Transfers' AND sub_name = 'Transfer'";

describe('backup before the row-deleting startup migrations', () => {
  it('includes writes that are only in the WAL, which a plain copy of ledger.db misses', () => {
    const { db, file, dir } = pendingDb(['savings']);
    try {
      expect(fs.statSync(`${file}-wal`).size).toBeGreaterThan(0);
      const plain = path.join(dir, 'plain-copy.db');
      fs.copyFileSync(file, plain);
      const plainDb = new Database(plain, { readonly: true });
      expect(count(plainDb, SAVINGS_ROWS)).toBe(0); // the savings category is not in the main file yet
      plainDb.close();

      runMigrations(db);

      const [name, ...rest] = backups(dir);
      expect(rest).toEqual([]);
      const copy = new Database(path.join(dir, 'backups', name), { readonly: true });
      expect(count(copy, SAVINGS_ROWS)).toBe(1);
      copy.close();
    } finally { db.close(); }
  });

  it('restores the pre-migration rows after both migrations ran', () => {
    const { db, dir } = pendingDb(['savings', 'twin']);
    try {
      // 3 budget-shaped rows on the savings category, 2 on the twin (budgets + recurring item)
      expect(count(db, BUDGET_ROWS)).toBe(66 + 3 + 2);
      runMigrations(db);

      // The live database lost them, as the migrations intend...
      expect(count(db, SAVINGS_ROWS)).toBe(0);
      expect(count(db, TWINS)).toBe(1);
      // 66 original rows, plus the twin's budget and recurring item, which the fold repoints rather than deletes
      expect(count(db, BUDGET_ROWS)).toBe(66 + 2);

      // ...and the backup, restored as the live database, still has every one.
      const [name] = backups(dir);
      expect(name).toMatch(/^ledger-before-v2-migrations-\d{8}-\d{6}\.db$/);
      const restored = path.join(dir, 'restored.db');
      fs.copyFileSync(path.join(dir, 'backups', name), restored);
      const r = new Database(restored);
      try {
        expect(count(r, SAVINGS_ROWS)).toBe(1);
        expect(count(r, TWINS)).toBe(2);
        expect(count(r, BUDGET_ROWS)).toBe(66 + 3 + 2);
        expect(r.prepare("SELECT label FROM pay_cycles").all()).toEqual([{ label: 'Vacation fund' }]);
        expect(r.prepare("SELECT label FROM recurring_items").all()).toEqual([{ label: 'Twin' }]);
        expect(r.pragma('integrity_check', { simple: true })).toBe('ok');
        // The restored copy upgrades normally on the next start.
        runMigrations(r, { backupDir: path.join(dir, 'second-backups') });
        expect(count(r, SAVINGS_ROWS)).toBe(0);
      } finally { r.close(); }
    } finally { db.close(); }
  });

  it('backs up a v1.0.2 database before the Contributions tables are added, and the copy upgrades cleanly', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-backup-contrib-'));
    const file = path.join(tmpDir, 'ledger.db');
    fs.copyFileSync(FIXTURE, file);
    const db = new Database(file);
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    const hasTable = (d: Database.Database, t: string) => count(d, `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${t}'`) === 1;
    try {
      db.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Savings', 'Vacation', 'Savings: Vacation', 'savings')").run();
      expect(hasTable(db, 'contribution_setups')).toBe(false);
      runMigrations(db);

      expect(hasTable(db, 'contribution_setups')).toBe(true);
      const [name] = backups(tmpDir);
      const copy = path.join(tmpDir, 'restored.db');
      fs.copyFileSync(path.join(tmpDir, 'backups', name), copy);
      const r = new Database(copy);
      try {
        expect(count(r, SAVINGS_ROWS)).toBe(1);
        expect(hasTable(r, 'contribution_setups')).toBe(false);
        runMigrations(r, { backupDir: path.join(tmpDir, 'second-backups') });
        expect(hasTable(r, 'contribution_setups')).toBe(true);
        expect(count(r, SAVINGS_ROWS)).toBe(0);
      } finally { r.close(); }
    } finally { db.close(); }
  }, 30_000);

  it.each([['savings' as Kind], ['twin' as Kind]])('takes a backup when only the %s migration has work', (kind) => {
    const { db, dir } = pendingDb([kind]);
    try {
      runMigrations(db);
      expect(backups(dir)).toHaveLength(1);
    } finally { db.close(); }
  });

  it('runs neither migration, and boots, when the backup cannot be written', () => {
    const { db, dir } = pendingDb(['savings', 'twin']);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const blocked = path.join(dir, 'not-a-folder');
      fs.writeFileSync(blocked, 'a file where the backup folder should be');
      expect(() => runMigrations(db, { backupDir: path.join(blocked, 'backups') })).not.toThrow();

      expect(count(db, SAVINGS_ROWS)).toBe(1);
      expect(count(db, TWINS)).toBe(2);
      expect(count(db, BUDGET_ROWS)).toBe(66 + 3 + 2);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('Could not back up the database'), expect.anything());

      // Next start, with a writable folder: backup first, then the migrations run.
      runMigrations(db);
      expect(backups(dir)).toHaveLength(1);
      expect(count(db, SAVINGS_ROWS)).toBe(0);
      expect(count(db, TWINS)).toBe(1);
    } finally { db.close(); }
  });

  it('takes the copy before giving a charge back its earlier split after an older Unmatch, and keeps the saved rows when it cannot', () => {
    const { db, dir } = pendingDb([]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const cat = (db.prepare('SELECT id FROM categories ORDER BY id LIMIT 1').get() as { id: number }).id;
      const account = (db.prepare('SELECT id FROM accounts ORDER BY id LIMIT 1').get() as { id: number }).id;
      const t = Number(db.prepare("INSERT INTO transactions (account_id, date, description, amount) VALUES (?, '2026-12-19', 'TARGET', 22)").run(account).lastInsertRowid);
      const r = Number(db.prepare("INSERT INTO receipts (state, read_status, store_name) VALUES ('open', 'read', 'Target')").run().lastInsertRowid);
      const leg = db.prepare("INSERT INTO transaction_splits (transaction_id, category_id, amount, note) VALUES (?, ?, ?, ?)");
      const ids = [leg.run(t, cat, 5.5, 'deodorant').lastInsertRowid, leg.run(t, cat, 16.5, 'groceries').lastInsertRowid].map(Number);
      // What the receipt wrote (two legs), and the one category the charge had before, as an older Unmatch leaves them.
      db.prepare("INSERT INTO receipt_split_before (receipt_id, transaction_id, kind, category_id) VALUES (?, ?, 'category', ?)").run(r, t, cat);
      db.prepare('INSERT INTO receipt_split_unmatched (receipt_id, transaction_id, split_json) VALUES (?, ?, ?)').run(r, t, JSON.stringify({
        kind: 'split', amount: 22, before: { confidence: null, source: null }, flagged: false,
        legs: ids.map((id, i) => ({ id, categoryId: cat, amount: i ? 16.5 : 5.5, note: i ? 'groceries' : 'deodorant', rows: [], keys: [] })),
      }));
      const rows = () => count(db, 'SELECT 1 FROM receipt_split_unmatched UNION ALL SELECT 1 FROM receipt_split_before');
      const legs = () => count(db, 'SELECT 1 FROM transaction_splits WHERE transaction_id = ?', t);

      const blocked = path.join(dir, 'not-a-folder');
      fs.writeFileSync(blocked, 'a file where the backup folder should be');
      runMigrations(db, { backupDir: path.join(blocked, 'backups') });
      expect(rows()).toBe(2);
      expect(legs()).toBe(2);

      runMigrations(db);
      expect(backups(dir)).toHaveLength(1);
      expect(rows()).toBe(0);
      expect(legs()).toBe(0);
      expect(db.prepare('SELECT category_id AS c FROM transactions WHERE id = ?').get(t)).toEqual({ c: cat });
      // The copy was taken before recovery: it still holds the receipt's two legs and the saved row.
      const copy = new Database(path.join(dir, 'backups', backups(dir)[0]), { readonly: true });
      try {
        expect(copy.prepare('SELECT amount AS a, note AS n FROM transaction_splits WHERE transaction_id = ? ORDER BY id').all(t))
          .toEqual([{ a: 5.5, n: 'deodorant' }, { a: 16.5, n: 'groceries' }]);
        expect(copy.prepare('SELECT category_id AS c, kind AS k FROM receipt_split_before WHERE transaction_id = ?').all(t)).toEqual([{ c: cat, k: 'category' }]);
        expect(copy.prepare('SELECT receipt_id AS r, transaction_id AS t FROM receipt_split_unmatched').all()).toEqual([{ r, t }]);
      } finally { copy.close(); }
    } finally { db.close(); }
  });

  it('takes no backup when nothing is pending, on a first or later start', () => {
    const { db, dir } = pendingDb([]);
    try {
      runMigrations(db);
      runMigrations(db);
      expect(backups(dir)).toEqual([]);
    } finally { db.close(); }
  });

  it('does not repeat the backup once the migrations have run', () => {
    const { db, dir } = pendingDb(['savings']);
    try {
      runMigrations(db);
      runMigrations(db);
      expect(backups(dir)).toHaveLength(1);
    } finally { db.close(); }
  });

  it('refuses to overwrite an earlier backup made in the same second', () => {
    const { db, dir } = pendingDb(['savings']);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const now = () => new Date('2026-12-22T10:00:00Z');
      runMigrations(db, { now });
      const [name] = backups(dir);
      const before = fs.readFileSync(path.join(dir, 'backups', name));
      db.prepare("INSERT INTO categories (group_name, sub_name, display_name, type) VALUES ('Savings', 'Again', 'Savings: Again', 'savings')").run();
      runMigrations(db, { now });
      expect(fs.readFileSync(path.join(dir, 'backups', name)).equals(before)).toBe(true);
      expect(count(db, SAVINGS_ROWS)).toBe(1); // blocked, so the new savings row is still there
    } finally { db.close(); }
  });
});
