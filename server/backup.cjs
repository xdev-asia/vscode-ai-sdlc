'use strict';
/**
 * One file with everything the operations web keeps, and the way back (docs/specs/2026-12-23-team-store-plan.md). The
 * server may run while the backup is made: every file it writes is replaced in one step or added to at its end, and the
 * record of a document that changed in between is made to fit it. A restore checks the whole file first and then fills a
 * data folder without records; it never writes over anything.
 *
 * The file is a gzipped tar that any tar program lists. Its last entry, backup.json, names each file with its SHA-256.
 */
const { createHash, randomBytes } = require('node:crypto');
const { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const { createGunzip, createGzip } = require('node:zlib');
const { moveFile } = require('./files.cjs');
const { artifactHash } = require('./library.cjs');

/** The records, the one that says who may sign in last: a restore that stops halfway leaves a server that nobody can use. */
const records = ['store.json', 'library.json', 'push.json', 'vapid.json', 'users.json'];
const folders = ['docs', 'logs', 'library', 'access'];
const listName = 'backup.json';
const block = 512;
/** The most one file of a backup may hold, and all of them together: a small archive could unpack to fill the disk. A backup keeps to them too, so that each can be restored. */
const limits = { file: 1024 ** 3, files: 1_000_000, total: 64 * 1024 ** 3 };
const gib = bytes => `${bytes / 1024 ** 3} GiB`;
const sha256 = data => createHash('sha256').update(data).digest('hex');
const notBackup = why => new Error(`This is not a whole backup of the operations web: ${why}. Nothing was restored.`);

/** A file the server makes: a record, or a file below one of its folders, without a hidden name, a leftover of a write, or a way out. */
function known(path) {
  if (records.includes(path)) return true;
  const parts = path.split('/');
  return parts.length >= 2 && parts.length <= 6 && folders.includes(parts[0]) && parts.every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part)) && !/\.(tmp|part)$/.test(path) && Buffer.byteLength(path) <= 100;
}

/** What is at a path itself; a link is not followed. */
function kindOf(path) {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return !found ? undefined : found.isSymbolicLink() ? 'link' : found.isDirectory() ? 'folder' : found.isFile() ? 'file' : 'other';
}

function listed(dir, path = '') {
  if (kindOf(join(dir, path)) !== 'folder') return [];
  return readdirSync(join(dir, path), { withFileTypes: true }).flatMap(entry => {
    const inside = path ? `${path}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listed(dir, inside) : entry.isFile() ? [inside] : [];
  }).sort();
}

/** The header of one file of a tar (ustar). Numbers are octal text; the checksum is over the header with spaces in its place. */
function tarHeader(name, size, time, type = '0') {
  const header = Buffer.alloc(block);
  const put = (text, at, length) => header.write(text, at, length, 'utf8');
  put(name, 0, 100);
  put('0000600\0', 100, 8);
  put('0000000\0', 108, 8);
  put('0000000\0', 116, 8);
  put(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  put(`${Math.floor(time / 1000).toString(8).padStart(11, '0')}\0`, 136, 12);
  put(' '.repeat(8), 148, 8);
  put(type, 156, 1);
  put('ustar\u000000', 257, 8);
  put(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

/** The bytes of a file, or undefined when it is not there any more, or is a link. */
function readFile(file) {
  if (kindOf(file) !== 'file') return undefined;
  try {
    return readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The documents that a record names: the list each is in, its entry there, its path, and the hash and size of a text as the
 * entry has them. The server writes a document first and its record up to a second later.
 */
function documentsOf(record, parsed) {
  if (record === 'store.json') {
    return (parsed.workflows ?? []).flatMap(workflow => (workflow.docs ?? []).map(entry => ({
      list: workflow.docs, entry, title: `“${entry.name}” of the workflow “${workflow.title}”`,
      path: `docs/${sha256(`${workflow.p}/${workflow.m}/${workflow.id}`).slice(0, 24)}/${entry.name.replace(/ /g, '-')}.md`,
      facts: text => ({ size: Buffer.byteLength(text), hash: sha256(text).slice(0, 16) })
    })));
  }
  return (parsed.projects ?? []).flatMap(([project, shelf]) => (shelf.artifacts ?? []).map(entry => ({
    list: shelf.artifacts, entry, title: `“${entry.name}” of the library`,
    path: `library/${project}/${sha256(JSON.stringify([entry.name.toLowerCase()])).slice(0, 16)}.txt`,
    facts: text => ({ size: text.length, hash: artifactHash(entry.kind, entry.description, text) })
  })));
}

/**
 * Writes everything the server keeps in `dataDir` into the new file `file`. Returns how many files it holds, their size,
 * and in `warnings` the documents that a record names but that are not there: the backup leaves them out of its record.
 */
async function createBackup(dataDir, file) {
  if (!records.some(name => kindOf(join(dataDir, name)) === 'file')) throw new Error(`${dataDir} holds no data of the operations web. Name its data folder with --data.`);
  for (const name of [...records, ...folders]) if (kindOf(join(dataDir, name)) === 'link') throw new Error(`${join(dataDir, name)} is a link, which a backup does not follow.`);
  // Beside the backup until it is whole, so that a file with its name is always one that can be restored.
  const draft = `${file}.${randomBytes(4).toString('hex')}.part`;
  if (existsSync(file)) throw new Error(`${file} exists. A backup never writes over a file.`);
  const gzip = createGzip(), out = createWriteStream(draft, { flags: 'wx', mode: 0o600 });
  const written = pipeline(gzip, out);
  written.catch(() => undefined);
  const contents = [], taken = new Set(), warnings = [];
  let total = 0;
  /** The bytes of a file of the data folder. Its size is looked at first: a file that no restore takes is not read. */
  const read = path => {
    const found = lstatSync(join(dataDir, path), { throwIfNoEntry: false });
    if (found?.isFile() && found.size > limits.file) throw new Error(`${join(dataDir, path)} is larger than ${gib(limits.file)}, which a restore does not take. No backup was made.`);
    return readFile(join(dataDir, path));
  };
  const add = async (path, bytes) => {
    if (taken.has(path)) return;
    taken.add(path);
    total += bytes.length;
    if (total > limits.total || taken.size > limits.files) throw new Error(`${dataDir} holds more than ${gib(limits.total)} or ${limits.files} files, which a restore does not take. No backup was made.`);
    contents.push({ path, size: bytes.length, sha256: sha256(bytes) });
    await write(path, bytes);
  };
  const write = async (path, bytes) => {
    for (const part of [tarHeader(path, bytes.length, Date.now()), bytes, Buffer.alloc((block - bytes.length % block) % block)]) {
      if (part.length && !gzip.write(part)) await Promise.race([once(gzip, 'drain'), written]);
    }
  };
  try {
    // One document at a time, so that a large server fits in the memory of a small one.
    for (const record of ['store.json', 'library.json']) {
      const data = read(record);
      if (!data) continue;
      const parsed = JSON.parse(data.toString('utf8'));
      let changed = false;
      for (const { list, entry, title, path, facts } of documentsOf(record, parsed)) {
        const bytes = known(path) ? read(path) : undefined;
        if (!bytes) {
          list.splice(list.indexOf(entry), 1);
          warnings.push(`${title} has no file and is not in the backup.`);
          changed = true;
          continue;
        }
        const { size, hash } = facts(bytes.toString('utf8'));
        if (entry.hash !== hash) {
          Object.assign(entry, { size, hash });
          changed = true;
        }
        await add(path, bytes);
      }
      await add(record, changed ? Buffer.from(JSON.stringify(parsed)) : data);
    }
    for (const path of [...records, ...folders.flatMap(folder => listed(dataDir, folder))]) {
      if (taken.has(path) || !known(path)) continue;
      const bytes = read(path);
      if (bytes) await add(path, bytes);
    }
    await write(listName, Buffer.from(JSON.stringify({ v: 1, made: new Date().toISOString(), files: contents })));
    gzip.end(Buffer.alloc(2 * block));
    await written;
    if (existsSync(file)) throw new Error(`${file} exists. A backup never writes over a file.`);
    moveFile(draft, file);
    return { files: contents.length, bytes: contents.reduce((sum, item) => sum + item.size, 0), warnings };
  } catch (error) {
    gzip.destroy();
    out.destroy();
    rmSync(draft, { force: true });
    throw error;
  }
}

/** The files of a tar, one after another, with their bytes. */
async function* entriesOf(stream) {
  let held = Buffer.alloc(0);
  const parts = stream[Symbol.asyncIterator]();
  /** The next `size` bytes, or fewer at the end. */
  const take = async size => {
    const chunks = [held];
    let length = held.length;
    while (length < size) {
      const { value, done } = await parts.next();
      if (done) break;
      chunks.push(value);
      length += value.length;
    }
    const all = chunks.length === 1 ? held : Buffer.concat(chunks, length);
    held = all.subarray(size);
    return all.subarray(0, size);
  };
  for (;;) {
    const header = await take(block);
    if (header.length < block) throw notBackup('it ends too early');
    if (header.every(byte => byte === 0)) return;
    const text = (at, length) => header.toString('utf8', at, at + length).replace(/\0.*$/s, '');
    const plain = Buffer.from(header);
    plain.fill(' ', 148, 156);
    if (Number.parseInt(text(148, 8), 8) !== plain.reduce((sum, byte) => sum + byte, 0)) throw notBackup('it is damaged');
    const name = text(0, 100), size = Number.parseInt(text(124, 12), 8), type = text(156, 1);
    if (size > limits.file) throw notBackup(`it holds a file larger than ${gib(limits.file)}`);
    if (type !== '0' || !Number.isSafeInteger(size) || size < 0) throw notBackup('it holds something that is no file');
    const content = await take(size);
    if (content.length < size) throw notBackup('it ends too early');
    await take((block - size % block) % block);
    yield { name, content };
  }
}

/** Fills the data folder `dataDir`, which must hold no records, from the backup `file`. */
async function restoreBackup(file, dataDir) {
  if (kindOf(resolve(file)) === undefined) throw new Error(`There is no file ${file}.`);
  if (existsSync(dataDir) && readdirSync(dataDir).some(name => name.startsWith('.restore-'))) {
    throw new Error(`A restore into ${dataDir} was cut off, so what it holds is not whole. Restore into another folder, or empty this one first.`);
  }
  for (const name of [...records, ...folders]) {
    const kind = kindOf(join(dataDir, name));
    if (kind === 'link') throw new Error(`${join(dataDir, name)} is a link. Restore into a folder of its own.`);
    if (kind === 'file' || kind === 'other' || (kind === 'folder' && (records.includes(name) || readdirSync(join(dataDir, name), { recursive: true, withFileTypes: true }).some(entry => !entry.isDirectory())))) {
      throw new Error(`${dataDir} already holds data of the operations web (${name}). Restore into an empty folder: name another with --data, or move this one away first.`);
    }
  }
  const made = !existsSync(dataDir);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // In the data folder itself, which can be a disk of its own: from here each file is moved, not copied.
  const draft = join(dataDir, `.restore-${randomBytes(4).toString('hex')}`);
  mkdirSync(draft, { mode: 0o700 });
  const moved = [];
  try {
    const found = new Map();
    let total = 0;
    let list;
    const stream = createGunzip();
    // A file that cannot be read, or is no gzip, ends the loop below with its error.
    pipeline(createReadStream(file), stream).catch(() => undefined);
    try {
      for await (const { name, content } of entriesOf(stream)) {
        if (list) throw notBackup('it goes on after its list of files');
        if (name === listName) {
          list = JSON.parse(content.toString('utf8'));
          continue;
        }
        if (!known(name) || found.has(name) || found.size >= limits.files) throw notBackup('it names a file the server does not keep');
        total += content.length;
        if (total > limits.total) throw notBackup(`it holds more than ${gib(limits.total)}`);
        found.set(name, { size: content.length, sha256: sha256(content) });
        mkdirSync(dirname(join(draft, name)), { recursive: true, mode: 0o700 });
        writeFileSync(join(draft, name), content, { mode: 0o600, flag: 'wx' });
      }
    } catch (error) {
      throw error.message.startsWith('This is not a whole backup') ? error : notBackup(`it is damaged (${error.message})`);
    } finally {
      stream.destroy();
    }
    if (list?.v !== 1 || !Array.isArray(list.files)) throw notBackup('it has no list of its files');
    if (list.files.length !== found.size || new Set(list.files.map(item => item?.path)).size !== found.size || list.files.some(item => found.get(item?.path)?.sha256 !== item?.sha256 || found.get(item?.path)?.size !== item?.size)) throw notBackup('its files do not fit its list');
    // The machines were further than this library is. Its mark tells them that a text which is missing here, or older, was not
    // a teammate's doing, however many changes are made before a machine asks.
    const library = found.has('library.json') ? JSON.parse(readFileSync(join(draft, 'library.json'), 'utf8')) : { v: 1, projects: [], knowledge: [] };
    writeFileSync(join(draft, 'library.json'), JSON.stringify({ ...library, restored: Date.now() }), { mode: 0o600 });
    for (const name of [...folders, ...records]) {
      if (!existsSync(join(draft, name))) continue;
      // An empty folder that the server made at a start.
      if (folders.includes(name)) rmSync(join(dataDir, name), { recursive: true, force: true });
      moveFile(join(draft, name), join(dataDir, name));
      moved.push(name);
    }
    rmSync(draft, { recursive: true, force: true });
    return { files: found.size, made: list.made };
  } catch (error) {
    // The folder held no records, so what is there now came from this backup.
    for (const name of moved) rmSync(join(dataDir, name), { recursive: true, force: true });
    rmSync(draft, { recursive: true, force: true });
    if (made && !readdirSync(dataDir).length) rmSync(dataDir, { recursive: true });
    throw error;
  }
}

module.exports = { backupLimits: limits, createBackup, restoreBackup, tarHeader };
