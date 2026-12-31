import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { RECOVERABLE_UNMATCHED } from './migrate-receipt-splits.js';

/**
 * A safety copy of the database, taken before the startup steps that delete rows
 * (migrateTransferCategoryDedupe, migrateSavingsRetire, and recoverUnmatchedSplits when
 * an older Unmatch left a split to give back) run for the first time on a database that
 * still needs them.
 *
 * The copy is made with VACUUM INTO, which reads through the open connection, so
 * writes still sitting in the `-wal` file are included. Copying `ledger.db`
 * alone would miss them. The copy is then opened on its own and checked
 * (integrity and a row count per table) before the migrations are allowed on.
 */

export interface MigrationOptions {
  /** Where the safety copy goes. Defaults to `backups/` beside the database file. */
  backupDir?: string;
  /** Injectable clock, for the file name. */
  now?: () => Date;
}

const hasTable = (db: Database.Database, name: string): boolean =>
  (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { n: number }).n > 0;

/** Exactly what migrateSavingsRetire acts on: any savings category. */
export function savingsRetirePending(db: Database.Database): boolean {
  if (!hasTable(db, 'categories')) return false;
  return db.prepare("SELECT 1 FROM categories WHERE type = 'savings' LIMIT 1").get() !== undefined;
}

/** Exactly what migrateTransferCategoryDedupe acts on: a canonical Transfers > Transfer leaf plus a twin. */
export function transferDedupePending(db: Database.Database): boolean {
  if (!hasTable(db, 'categories')) return false;
  const canonical = db.prepare(`
    SELECT id FROM categories
    WHERE type = 'transfer' AND group_name = 'Transfers' AND sub_name = 'Transfer'
    ORDER BY id LIMIT 1
  `).get() as { id: number } | undefined;
  if (!canonical) return false;
  return db.prepare(`
    SELECT 1 FROM categories
    WHERE group_name = 'Transfers' AND sub_name = 'Transfer' AND id <> ? LIMIT 1
  `).get(canonical.id) !== undefined;
}

/**
 * Read at the very start of the chain, before migrateTransfersCategory has
 * seeded the canonical transfer row, so the dedupe cannot be judged exactly yet.
 * This is a superset: any Transfers > Transfer row of another type, or more
 * than one of them, may be folded later in the chain.
 */
export function destructiveMigrationsMayRun(db: Database.Database): boolean {
  if (savingsRetirePending(db)) return true;
  if (!hasTable(db, 'categories')) return false;
  const leaf = db.prepare(`
    SELECT COUNT(*) AS n, SUM(type <> 'transfer') AS other
    FROM categories WHERE group_name = 'Transfers' AND sub_name = 'Transfer'
  `).get() as { n: number; other: number | null };
  return leaf.n > 1 || (leaf.other ?? 0) > 0;
}

/** Exactly what recoverUnmatchedSplits acts on: a charge an older Unmatch left with its earlier split still saved. */
export function unmatchedSplitsPending(db: Database.Database): boolean {
  return hasTable(db, 'receipt_split_unmatched') && db.prepare(`SELECT 1 FROM (${RECOVERABLE_UNMATCHED}) LIMIT 1`).get() !== undefined;
}

const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

function rowCounts(db: Database.Database): Record<string, number> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) =>
    [name, (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]));
}

/**
 * Writes and verifies the safety copy; returns its path, or null for an
 * in-memory database (nothing on disk to protect). Throws if the copy cannot be
 * made or does not match the source, leaving no half-written file behind.
 */
export function backupBeforeDestructiveMigrations(db: Database.Database, options: MigrationOptions = {}): string | null {
  if (db.memory) return null;

  const dir = options.backupDir ?? path.join(path.dirname(db.name), 'backups');
  const file = path.join(dir, `ledger-before-v2-migrations-${stamp((options.now ?? (() => new Date()))())}.db`);
  fs.mkdirSync(dir, { recursive: true });
  // Checked up front so the cleanup below can only ever remove a file this call made.
  if (fs.existsSync(file)) throw new Error(`${file} already exists`);

  try {
    db.prepare('VACUUM INTO ?').run(file);
    fs.chmodSync(file, 0o600);

    const copy = new Database(file, { readonly: true });
    try {
      const integrity = copy.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new Error(`integrity check said: ${String(integrity)}`);
      const want = rowCounts(db);
      const got = rowCounts(copy);
      for (const [table, n] of Object.entries(want)) {
        if (got[table] !== n) throw new Error(`table ${table} has ${got[table]} rows in the copy, ${n} in the database`);
      }
    } finally {
      copy.close();
    }
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
  return file;
}

/**
 * Hands out one yes/no per destructive migration. A migration may run only if
 * nothing is pending for it or the safety copy was written and verified; after
 * a failed attempt every such step stays blocked until the next start retries.
 */
export function createBackupGate(db: Database.Database, options: MigrationOptions = {}) {
  let state: 'none' | 'ok' | 'failed' = 'none';

  const attempt = (): void => {
    try {
      const file = backupBeforeDestructiveMigrations(db, options);
      state = 'ok';
      if (file) console.log(`Backed up the database before the v2 data migrations: ${file}`);
    } catch (err) {
      state = 'failed';
      console.error(
        'Could not back up the database, so the data migrations that delete rows were skipped. '
        + 'Ledger will try again on the next start:', err instanceof Error ? err.message : err,
      );
    }
  };

  return {
    /** Call first: takes the copy while the database is still as the user left it. */
    early(): void {
      if (state === 'none' && destructiveMigrationsMayRun(db)) attempt();
    },
    /** Call just before a destructive migration, with whether it has rows to act on. */
    allows(pending: boolean): boolean {
      if (state === 'none' && pending) attempt();
      return state !== 'failed';
    },
  };
}
