#!/usr/bin/env node
// Runs the memory filter over every .md file of a folder (default docs/memory), for CI. Not part of `npm test` yet: a later
// part of spec 2026-12-15 adds it there.
// Usage: node scripts/check-memory.cjs [folder]
// Exits 0 when every file is clean, 1 after printing `file:line: kind` for each finding, 2 when the folder cannot be read or the
// build is missing. The matched text is never printed. There is no account list in CI, so account names are not checked here.
// A symbolic link is skipped (never read through), and so is a file over 1 MB; each skip prints a notice.
// Needs `npm run build` first: it loads dist/memory-filter.js.
const { lstatSync, readFileSync, readdirSync } = require('node:fs');
const { join, relative, resolve } = require('node:path');

/** The largest file that is read; a memory note is a few hundred characters. */
const maxBytes = 1024 * 1024;

let checkMemoryText;
try {
  ({ checkMemoryText } = require('../dist/memory-filter.js'));
} catch {
  console.error('check-memory: dist/memory-filter.js is missing. Run `npm run build` first.');
  process.exit(2);
}

const folder = resolve(process.argv[2] ?? 'docs/memory');
try {
  if (!lstatSync(folder).isDirectory()) throw new Error('not a folder');
} catch {
  console.error(`check-memory: ${folder} is not a folder.`);
  process.exit(2);
}

const shown = path => relative(process.cwd(), path) || path;

/** Every .md file under the folder, in name order; a symbolic link is skipped with a notice, never read through. */
function markdownFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      console.log(`${shown(path)}: skipped, a symbolic link or junction is not read`);
      return [];
    }
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.isFile() && /\.md$/i.test(entry.name) ? [path] : [];
  });
}

let failed = 0;
let checked = 0;
for (const file of markdownFiles(folder)) {
  if (lstatSync(file).size > maxBytes) {
    console.log(`${shown(file)}: skipped, larger than 1 MB`);
    continue;
  }
  checked += 1;
  for (const finding of checkMemoryText(readFileSync(file, 'utf8'))) {
    failed += 1;
    console.log(`${shown(file)}:${finding.line}: ${finding.kind}`);
  }
}
console.log(failed ? `check-memory: ${failed} problem${failed === 1 ? '' : 's'} in ${folder}. Account names not checked here.`
  : `check-memory: ${checked} file${checked === 1 ? '' : 's'} in ${folder} are clean. Account names not checked here.`);
process.exitCode = failed ? 1 : 0;
