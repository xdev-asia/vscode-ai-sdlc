import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Files only this user may read: daemon.key, sessions.json, secrets.json (spec part 3.10, follow-up S7). Mode 0600
 * elsewhere; on Windows a protected DACL with one entry, full control for the user, set with icacls: inherited entries and
 * explicit ones (an elevated creator's SYSTEM and Administrators) are all gone. Other processes of the same user are out of scope: they can read the files as the user.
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

/** Restricts a file this process just created, before anything is written to it. */
function restrictNewFile(path: string): void {
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600);
    return;
  }
  restrictAclToUser(path);
}

/**
 * SDDL aliases of well-known SIDs that a file's DACL can name (SDDL writes these instead of the SID). Machine- or
 * domain-relative aliases other than LA and LG are not here: a DACL that names one fails the write rather than keep it.
 */
const sddlAliases: Record<string, string> = {
  AC: 'S-1-15-2-1', AN: 'S-1-5-7', AO: 'S-1-5-32-548', AU: 'S-1-5-11', BA: 'S-1-5-32-544', BG: 'S-1-5-32-546',
  BO: 'S-1-5-32-551', BU: 'S-1-5-32-545', CG: 'S-1-3-1', CO: 'S-1-3-0', CY: 'S-1-5-32-569', ED: 'S-1-5-9', ER: 'S-1-5-32-573',
  IS: 'S-1-5-32-568', IU: 'S-1-5-4', LS: 'S-1-5-19', LU: 'S-1-5-32-559', MU: 'S-1-5-32-558', NO: 'S-1-5-32-556', NS: 'S-1-5-20',
  NU: 'S-1-5-2', OW: 'S-1-3-4', PO: 'S-1-5-32-550', PS: 'S-1-5-10', PU: 'S-1-5-32-547', RC: 'S-1-5-12', RD: 'S-1-5-32-555',
  RE: 'S-1-5-32-552', RU: 'S-1-5-32-554', SO: 'S-1-5-32-549', SU: 'S-1-5-6', SY: 'S-1-5-18', WD: 'S-1-1-0', WR: 'S-1-5-33',
};

/** The trustee of each entry of the file's DACL, as SDDL gives it (a SID or an alias), from `icacls /save`; no localized names. */
function daclTrustees(icacls: string, path: string, saved: string): { sddl: string; aces: string[]; trustees: string[] } {
  execFileSync(icacls, [path, '/save', saved], { stdio: 'pipe', windowsHide: true });
  // UTF-16LE: the file's name on one line, its DACL as SDDL on the next.
  const sddl = readFileSync(saved).toString('utf16le').split(/\r?\n/)[1] ?? '';
  const aces = sddl.match(/\([^)]*\)/g) ?? [];
  return { sddl, aces, trustees: aces.map(ace => ace.slice(1, -1).split(';').at(-1) ?? '') };
}

/**
 * Windows: leaves one entry in the file's DACL, full control for the user, with inheritance off. A new file does not only
 * have inherited entries: under an elevated token the creator's default DACL adds explicit entries for SYSTEM and
 * Administrators, which `/inheritance:r /grant:r` keeps. So after that step the DACL is read as SDDL, every other trustee is
 * turned into a SID (aliases through `sddlAliases`) and removed with one `icacls /remove`, and the result is read back:
 * anything but the user's one entry fails the write. (`icacls /restore` of a whole DACL needs the restore privilege, which a
 * normal user does not hold.)
 */
export function restrictAclToUser(path: string): void {
  const icacls = system32('icacls.exe');
  const user = currentUserSid();
  // The built-in Administrator and Guest accounts are written as LA and LG.
  const isUser = (trustee: string) => trustee === user || (trustee === 'LA' && /-500$/.test(user)) || (trustee === 'LG' && /-501$/.test(user));
  const saved = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.acl`);
  try {
    execFileSync(icacls, [path, '/inheritance:r', '/grant:r', `*${user}:F`], { stdio: 'pipe', windowsHide: true });
    let after = daclTrustees(icacls, path, saved);
    const others = [...new Set(after.trustees.filter(trustee => !isUser(trustee)))];
    if (others.length) {
      const sids = others.map(trustee => {
        const sid = /^S-1-[0-9-]+$/.test(trustee) ? trustee : sddlAliases[trustee];
        if (!sid) throw new Error(`Could not restrict ${path} to the current user: its ACL names ${trustee}.`);
        return `*${sid}`;
      });
      execFileSync(icacls, [path, '/remove', ...sids], { stdio: 'pipe', windowsHide: true });
      after = daclTrustees(icacls, path, saved);
    }
    if (!/^D:P/.test(after.sddl) || after.aces.length !== 1 || !isUser(after.trustees[0]) || !/^\(A;;FA;;;/.test(after.aces[0])) {
      throw new Error(`Could not restrict ${path} to the current user: its ACL is ${after.sddl}.`);
    }
  } finally {
    rmSync(saved, { force: true });
  }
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
