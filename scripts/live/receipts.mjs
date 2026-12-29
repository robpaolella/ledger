// The one policy for copying receipt pictures between the data folder and a backup: only
// ordinary files with the names Ledger gives them, in ordinary folders, written whole or not at
// all, and never over a file that is already there (a different file under the same name is refused).
// Used by db-backup.sh, db-restore.sh and the live launcher.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FOLDER = /^[0-9a-f]{2}$/;
const FILE = /^[0-9a-f]{64}\.(?:jpg|png|webp|pdf|preview\.jpg)$/;

function plain(target, directory) {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new Error(`Expected an ordinary ${directory ? 'folder' : 'file'}, not a link or special file: ${target}`);
  }
}

/** Every picture to copy, as paths relative to `root`; throws on anything that is not a plain receipt file. */
export function listReceiptFiles(root) {
  plain(root, true);
  const found = [];
  for (const folder of fs.readdirSync(root)) {
    const dir = path.join(root, folder);
    if (!FOLDER.test(folder)) throw new Error(`Unexpected entry in the receipts folder: ${dir}`);
    plain(dir, true);
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.partial')) continue; // a write in progress
      if (!FILE.test(name) || !name.startsWith(folder)) throw new Error(`Unexpected file in the receipts folder: ${path.join(dir, name)}`);
      plain(path.join(dir, name), false);
      found.push(path.join(folder, name));
    }
  }
  return found;
}

/**
 * Make a folder and any missing parents one level at a time, recording each level only when this call's own
 * mkdir succeeded: a level that already exists, or that someone else made meanwhile, is never recorded.
 */
function makeDir(dir, created) {
  const missing = [];
  for (let at = dir; !fs.existsSync(at) && !isLink(at); at = path.dirname(at)) missing.unshift(at);
  for (const level of missing) {
    try { fs.mkdirSync(level, { mode: 0o700 }); } catch (error) { if (error.code === 'EEXIST') continue; throw error; }
    created?.dirs.push(level);
  }
}

/**
 * Copy what the destination lacks; returns how many files were added. Nothing is removed or replaced.
 * `only` limits the copy to those names (a backup copies pictures a receipt refers to, never a file
 * an interrupted upload left behind); `seen` collects every name that was copied or found identical
 * to the source during this call, which is the only proof a backup accepts that a copy is whole.
 * `created` ({ files, dirs }) collects what this call added, files and the folders it had to make, so a caller
 * that is then refused can take back exactly those and nothing that was already there.
 */
export function copyReceiptFiles(from, to, { only = null, seen = null, created = null } = {}) {
  // An empty file is no picture: it is never published into a copy (a later, repaired source would then differ from it).
  const files = listReceiptFiles(from).filter(relative => (!only || only.has(relative)) && fs.statSync(path.join(from, relative)).size > 0);
  makeDir(to, created);
  plain(to, true);
  let added = 0;
  for (const relative of files) if (copyOne(path.join(from, relative), path.join(to, relative), relative, seen, created)) added++;
  return added;
}

/**
 * Copy the pictures a database refers to (`only`) into a copy: the files in place, and those a deletion that
 * never committed has set aside, under their own names. Returns how many were added.
 */
export function mirrorReceiptFiles(from, to, only, seen) {
  return copyReceiptFiles(from, to, { only, seen }) + copySetAside(from, to, [...only], { seen });
}

/**
 * Put one file into a copy under its own name, whole or not at all. A file already there must be an
 * ordinary, non-empty file with the same bytes (it is then only noted in `seen`); anything else is refused,
 * and never replaced. The destination's folder must be an ordinary one. Returns whether a file was added.
 */
function copyOne(source, target, relative, seen, created = null) {
  const dir = path.dirname(target);
  makeDir(dir, created);
  plain(dir, true);
  // A name hashes the uploaded bytes, not the stored re-encoded files, so only comparing the bytes shows a copy is whole.
  const sameAs = (bytes) => {
    plain(target, false);
    const existing = fs.readFileSync(target);
    if (!existing.equals(bytes)) throw new Error(`A receipt file in the destination differs from the original: ${target}`);
    if (existing.length > 0) seen?.add(relative);
  };
  if (fs.existsSync(target) || isLink(target)) { sameAs(fs.readFileSync(source)); return false; }
  // Read first: a source that disappeared fails here, before this call has created anything to take back.
  const bytes = fs.readFileSync(source);
  const partial = `${target}.${process.pid}.partial`;
  // Exclusive creation: a refusal means the file was already there and is not ours; success makes the file ours to remove.
  const fd = fs.openSync(partial, 'wx', 0o600);
  let raced = false;
  try {
    try { fs.writeFileSync(fd, bytes); } finally { fs.closeSync(fd); }
    // A link fails if the name appeared meanwhile, so a verified file is never replaced; the winner is compared instead.
    try { fs.linkSync(partial, target); } catch (error) { if (error.code !== 'EEXIST') throw error; raced = true; }
    // Recorded before the temporary name is removed: a failed removal then still lets a refused restore take this file back.
    if (!raced) created?.files.push(target);
    fs.rmSync(partial, { force: true });
    if (raced) { sameAs(bytes); return false; }
  } catch (error) {
    try { fs.rmSync(partial, { force: true }); } catch { error.message += `; the partial copy ${partial} could not be removed`; }
    throw error;
  }
  seen?.add(relative);
  return true;
}

const EXTENSION = { jpeg: 'jpg', png: 'png', webp: 'webp', pdf: 'pdf' };

/** The picture files a database refers to, as paths relative to a receipts folder. */
export function referencedPictures(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipt_files'").get();
  if (!exists) return [];
  const names = [];
  for (const { sha256, kind, has_preview } of db.prepare('SELECT sha256, kind, has_preview FROM receipt_files').all()) {
    // These become file paths: a row that is not a fingerprint and a known kind is refused, never followed.
    if (!/^[0-9a-f]{64}$/.test(sha256) || !Object.hasOwn(EXTENSION, kind)) throw new Error('The database refers to a receipt picture with a malformed fingerprint or kind; nothing was copied.');
    const folder = sha256.slice(0, 2);
    names.push(path.join(folder, `${sha256}.${EXTENSION[kind]}`));
    if (has_preview) names.push(path.join(folder, `${sha256}.preview.jpg`));
  }
  return names;
}

/** A file that is an ordinary file inside ordinary folders, from `root` down; a link anywhere on the way does not count. */
function ordinaryIn(root, name) {
  try {
    return fs.lstatSync(root).isDirectory() && fs.lstatSync(path.join(root, path.dirname(name))).isDirectory()
      && fs.lstatSync(path.join(root, name)).isFile();
  } catch { return false; }
}

/**
 * Refuse incoming pictures that would take the name of a picture a stopped deletion has set aside here: the
 * set-aside file is the current receipt's only copy until startup puts it back, and a file with other bytes
 * under its real name would be kept instead. Same bytes are fine.
 */
export function assertNoStagedConflict(from, live, names) {
  for (const name of names) {
    if (ordinaryIn(live, name)) continue;
    const staged = setAside(live, name);
    if (!staged) continue;
    // The staged name is read like any copied file: a link or special file is refused before it is opened.
    plain(live, true);
    plain(path.dirname(staged), true);
    plain(staged, false);
    if (!fs.readFileSync(staged).equals(fs.readFileSync(path.join(from, name)))) {
      throw new Error(`A receipt file in the backup differs from a picture this database still owns that a deletion set aside: ${name}; the database was not replaced.`);
    }
  }
}

/**
 * What a database refers to that the original folder does not have as an ordinary file (pictures that
 * already showed "Picture missing"). A file set aside by a deletion that has not finished (its
 * receipt may still exist) is not counted as missing.
 */
export function missingPictures(db, original) {
  return referencedPictures(db).filter(name => !ordinaryIn(original, name) && !setAside(original, name));
}

/**
 * Copy pictures a deletion that never committed has set aside (their receipts still exist) under their
 * own names, with the same checks as any other copy; returns how many were added. A name whose original
 * is an ordinary file is left to copyReceiptFiles.
 */
export function copySetAside(from, to, names, { seen = null, created = null } = {}) {
  makeDir(to, created);
  plain(to, true);
  let added = 0;
  for (const name of names) {
    if (ordinaryIn(from, name)) continue;
    const staged = setAside(from, name);
    if (!staged) continue;
    plain(staged, false);
    if (fs.statSync(staged).size === 0) continue; // never certified: the picture stays incomplete in the check
    if (copyOne(staged, path.join(to, name), name, seen, created)) added++;
  }
  return added;
}

/**
 * The file a deletion set aside for `name`, named as start-up recognizes it (`<name>.<process number>.removing.partial`);
 * null when there is none, and an error when the receipts folder or its shard is not an ordinary folder.
 */
function setAside(root, name) {
  const dir = path.join(root, path.dirname(name));
  for (const folder of [root, dir]) {
    let stat;
    try { stat = fs.lstatSync(folder); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    if (!stat.isDirectory()) throw new Error(`Expected an ordinary folder, not a link or special file: ${folder}`);
  }
  const base = `${path.basename(name)}.`;
  const entry = fs.readdirSync(dir).find(e => e.startsWith(base) && /^\d+\.removing\.partial$/.test(e.slice(base.length)));
  return entry ? path.join(dir, entry) : null;
}

/**
 * Compare what a database snapshot refers to with a copy of the pictures. `incomplete` are files the
 * copy cannot be shown to hold whole: a copy that must not be published as complete. `absent` are
 * files that were already missing before the snapshot was taken, so no copy could have them.
 * With `known` ({ missing, seen }) a file counts as held only if this backup copied it, or found
 * the copy identical to the live file, itself (`seen`); a name in a copy that nothing verified this
 * time proves nothing, as its name is not a fingerprint of the stored bytes. Without `known` (a
 * restore, which has nothing live to compare with) an ordinary, non-empty file in the copy counts.
 */
export function pictureShortfall(db, original, copy, known = null) {
  const incomplete = [];
  const absent = [];
  for (const name of referencedPictures(db)) {
    if (ordinaryIn(copy, name) && fs.statSync(path.join(copy, name)).size > 0 && (!known || known.seen.has(name))) continue;
    const gone = known ? known.missing.has(name) : !(original && ordinaryIn(original, name));
    (gone ? absent : incomplete).push(name);
  }
  return { incomplete, absent };
}

export const RECOVERY = "Keep the marker and every kept file as they are, and change nothing while a restore may still be running. A kept ledger.db file together with the -wal and -shm files that share its ending is the previous database; a kept -wal or -shm file alone is not usable, and a kept database holding only a table named restore_placeholder is just the empty stand-in a first restore held, not data. Recover the previous database only from a complete matching set whose database is not that stand-in, or from the saved copy backups/ledger-pre-restore-*.db made by that same restore if it got that far.";
/** Said only where no restore can be running (Ledger's start-up and a restore, both of which hold the name's lock). */
export const RECOVERY_LAST = " If neither exists, move the kept files and the marker into a folder of your own (do not delete them) and run the restore again from the backup file you chose.";

/**
 * How many restores have claimed this database's name. A restore writes its marker and then counts itself
 * here, and the count is never lowered, so a reader that sees the same count before and after its reads knows
 * no restore began in between, even one that finished (and removed its marker) meanwhile.
 */
export function restoreGeneration(database) {
  try { return fs.readFileSync(`${database}.restore-count`, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}

/**
 * Refuse a database whose last restore did not finish: its main file may lack changes set aside with it.
 * With the `generation` read before the first check, also refuse one a restore began on since, however it ended:
 * what was read of it meanwhile may be half swapped.
 */
export function assertRestoreFinished(database, generation = null) {
  if (fs.existsSync(`${database}.restore-lock`)) {
    throw new Error(`An earlier restore of ${database} did not finish, or is still running, so it cannot be used as it is (see ${database}.restore-lock): its main file may lack changes kept in a file set aside with it. ${RECOVERY}`);
  }
  if (generation !== null && restoreGeneration(database) !== generation) {
    throw new Error(`A restore of ${database} ran while it was being read, so what was read may be half swapped; nothing was published. Run this again when no restore is running.`);
  }
}

function isLink(target) {
  try { return fs.lstatSync(target).isSymbolicLink(); } catch { return false; }
}

// node receipts.mjs check <folder> | copy <from> <to>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, from, to] = process.argv.slice(2);
  try {
    if (command === 'check' && from) console.log(`${listReceiptFiles(from).length} receipt files`);
    else if (command === 'copy' && from && to) console.log(`${copyReceiptFiles(from, to)} new`);
    else throw new Error('Usage: receipts.mjs check <folder> | copy <from> <to>');
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exit(1);
  }
}
