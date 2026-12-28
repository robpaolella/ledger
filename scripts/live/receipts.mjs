// The one policy for copying receipt pictures between the data folder and a backup: only
// ordinary files with the names Ledger gives them, in ordinary folders, written whole or not at
// all, and never over a file that is already there (a name is the SHA-256 of its content).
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

/** Copy what the destination lacks; returns how many files were added. Nothing is removed or replaced. */
export function copyReceiptFiles(from, to) {
  const files = listReceiptFiles(from);
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  plain(to, true);
  let added = 0;
  for (const relative of files) {
    const dir = path.join(to, path.dirname(relative));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    plain(dir, true);
    const target = path.join(to, relative);
    if (fs.existsSync(target) || isLink(target)) { plain(target, false); continue; }
    const partial = `${target}.${process.pid}.partial`;
    try {
      fs.copyFileSync(path.join(from, relative), partial, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(partial, 0o600);
      fs.renameSync(partial, target);
    } catch (error) {
      fs.rmSync(partial, { force: true });
      throw error;
    }
    added++;
  }
  return added;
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
