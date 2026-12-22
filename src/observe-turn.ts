/**
 * Who sends a project to the operations web when two hosts of this computer hold the same runs (docs/specs/2026-12-23-team-store-plan.md,
 * choice 17): VS Code and the daemon may share a data folder, and both sending would put every run on the site twice. The one that sends
 * renews a small file beside the state of the project; another kind of host waits until that file is old. Two windows of VS Code go on
 * as before: each sends what its own workers do.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

/** How often the file is renewed, and how old it is when its host is taken to be gone. */
export const turnRenewMs = 30_000;
export const turnOldMs = 90_000;

interface Turn { id: string; host: string; at: number }

function readTurn(text: string): Turn | undefined {
  try {
    const value = JSON.parse(text) as Partial<Turn> | null;
    return value && typeof value.id === 'string' && typeof value.host === 'string' && typeof value.at === 'number'
      ? { id: value.id, host: value.host.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 60), at: value.at } : undefined;
  } catch {
    return undefined;
  }
}

export class ObserveTurn {
  private readonly id = randomUUID();
  private held = false;

  /** `host` is what the other one calls this host in a sentence, such as “VS Code”. */
  constructor(private readonly file: string, readonly host: string, private readonly now: () => number = Date.now) {}

  /** Takes the turn, or renews it. Gives back the name of another host while that one sends. A folder that cannot be written keeps nobody from sending. */
  async other(): Promise<string | undefined> {
    const now = this.now();
    const turn = readTurn(await readFile(this.file, 'utf8').catch(() => ''));
    // A clock that was set back leaves a time ahead of now: that file is old too.
    const fresh = turn && Math.abs(now - turn.at) < turnOldMs;
    if (fresh && turn.host !== this.host) {
      this.held = false;
      return turn.host;
    }
    if (fresh && turn.id === this.id && now - turn.at < turnRenewMs) return undefined;
    const temporary = `${this.file}.${process.pid}.${this.id}.tmp`;
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ id: this.id, host: this.host, at: now } satisfies Turn), { mode: 0o600 });
      await rename(temporary, this.file);
      this.held = true;
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    // Two hosts that start together both find no file: the later write stands, and the other one sees it here or at its next round.
    const after = readTurn(await readFile(this.file, 'utf8').catch(() => ''));
    return after && after.host !== this.host && Math.abs(now - after.at) < turnOldMs ? after.host : undefined;
  }

  /** This host sends no longer: the other one may go on at once. */
  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      if (readTurn(readFileSync(this.file, 'utf8'))?.id === this.id) rmSync(this.file, { force: true });
    } catch { /* it gets old by itself */ }
  }
}
