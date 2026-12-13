import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Files only this user may read: daemon.key, sessions.json, secrets.json (spec part 3.10, follow-up S7). Mode 0600
 * elsewhere; on Windows an explicit ACL that grants the user alone full control and drops every inherited entry,
 * set with icacls. Other processes of the same user are out of scope: they can read the files as the user.
 */

function system32(program: string): string {
  return join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', program);
}

let sid: string | undefined;

/** The SID of the user this process runs as, from `whoami /user`, so the ACL names the account itself and not a name. */
export function currentUserSid(): string {
  if (sid) return sid;
  const out = execFileSync(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const match = /"(S-1-[0-9-]+)"\s*$/.exec(out.trim());
  if (!match) throw new Error('Could not read the SID of the current user from whoami.');
  return (sid = match[1]);
}

/**
 * A file that was just created has only the entries it inherits from its folder: removing inheritance and granting the user
 * full control leaves that grant alone.
 */
function restrictNewFile(path: string): void {
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600);
    return;
  }
  execFileSync(system32('icacls.exe'), [path, '/inheritance:r', '/grant:r', `*${currentUserSid()}:F`], { stdio: 'pipe', windowsHide: true });
}

/**
 * Restricts an existing file to this user. On Windows an existing file can carry explicit entries (someone granted Users
 * read), which `/inheritance:r` and `/grant:r` keep; so its content is written again into a new file that is restricted from
 * the start, and that file replaces it.
 */
export function restrictToUser(path: string): void {
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600);
    return;
  }
  writePrivateFile(path, readFileSync(path));
}

/**
 * Writes a file only this user can read. The content goes into a new file that is restricted before anything is
 * written to it, then replaces the target, so the secret never sits in a file with wider rights.
 */
export function writePrivateFile(path: string, content: string | Buffer): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    closeSync(fd);
    restrictNewFile(temp);
    const out = openSync(temp, 'w');
    try { writeSync(out, typeof content === 'string' ? Buffer.from(content, 'utf8') : content); } finally { closeSync(out); }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
