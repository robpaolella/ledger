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
 * Copy what the destination lacks; returns how many files were added. Nothing is removed or replaced.
 * `only` limits the copy to those names (a backup copies pictures a receipt refers to, never a file
 * an interrupted upload left behind); `seen` collects every name that was copied or found identical
 * to the source during this call, which is the only proof a backup accepts that a copy is whole.
 */
export function copyReceiptFiles(from, to, { only = null, seen = null } = {}) {
  // An empty file is no picture: it is never published into a copy (a later, repaired source would then differ from it).
  const files = listReceiptFiles(from).filter(relative => (!only || only.has(relative)) && fs.statSync(path.join(from, relative)).size > 0);
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  plain(to, true);
  let added = 0;
  for (const relative of files) {
    const dir = path.join(to, path.dirname(relative));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    plain(dir, true);
    const target = path.join(to, relative);
    if (fs.existsSync(target) || isLink(target)) {
      plain(target, false);
      // A name hashes the uploaded bytes, not the stored re-encoded files, so only comparing the bytes shows a copy is whole.
      if (!fs.readFileSync(target).equals(fs.readFileSync(path.join(from, relative)))) throw new Error(`A receipt file in the destination differs from the original: ${target}`);
      if (fs.statSync(target).size > 0) seen?.add(relative);
      continue;
    }
    const partial = `${target}.${process.pid}.partial`;
    try {
      fs.copyFileSync(path.join(from, relative), partial, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(partial, 0o600);
      fs.renameSync(partial, target);
    } catch (error) {
      fs.rmSync(partial, { force: true });
      throw error;
    }
    seen?.add(relative);
    added++;
  }
  return added;
}

const EXTENSION = { jpeg: 'jpg', png: 'png', webp: 'webp', pdf: 'pdf' };

/** The picture files a database refers to, as paths relative to a receipts folder. */
export function referencedPictures(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipt_files'").get();
  if (!exists) return [];
  const names = [];
  for (const { sha256, kind, has_preview } of db.prepare('SELECT sha256, kind, has_preview FROM receipt_files').all()) {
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
 * What a database refers to that the original folder does not have as an ordinary file (pictures that
 * already showed "Picture missing"). A file set aside by a deletion that has not finished (its
 * receipt may still exist) is not counted as missing.
 */
export function missingPictures(db, original) {
  return referencedPictures(db).filter(name => !ordinaryIn(original, name) && !setAside(original, name));
}

/** Copy pictures a deletion that never committed has set aside (their receipts still exist) under their own names; returns how many. */
export function copySetAside(from, to, names) {
  let added = 0;
  for (const name of names) {
    const target = path.join(to, name);
    if (ordinaryIn(from, name) || fs.existsSync(target)) continue;
    const staged = setAside(from, name);
    if (!staged || !fs.lstatSync(staged).isFile() || fs.statSync(staged).size === 0) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const partial = `${target}.${process.pid}.partial`;
    try { fs.copyFileSync(staged, partial, fs.constants.COPYFILE_EXCL); fs.chmodSync(partial, 0o600); fs.renameSync(partial, target); added++; } catch (error) { fs.rmSync(partial, { force: true }); throw error; }
  }
  return added;
}

function setAside(root, name) {
  try {
    const dir = path.join(root, path.dirname(name));
    const entry = fs.readdirSync(dir).find(e => e.startsWith(`${path.basename(name)}.`) && e.endsWith('.removing.partial'));
    return entry ? path.join(dir, entry) : null;
  } catch { return null; }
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
