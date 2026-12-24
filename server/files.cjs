'use strict';
/** How the server puts a file in its place. */
const fs = require('node:fs');
const { dirname } = require('node:path');

const inUse = ['EPERM', 'EACCES', 'EBUSY'];
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Renames a file, also over another one. Windows refuses that while a program reads one of the two, as a backup or a virus scanner does for
 * a moment: there it is tried for a second.
 */
function moveFile(from, to, windows = process.platform === 'win32') {
  for (let tries = 1; ; tries++) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      if (!windows || !inUse.includes(error.code) || tries === 50) throw error;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

/** Writes the file beside and renames it: a crash, or a backup that reads meanwhile, finds the old text or the new one, never half of one. */
function replaceFile(file, text) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  moveFile(`${file}.tmp`, file);
}

module.exports = { moveFile, replaceFile };
