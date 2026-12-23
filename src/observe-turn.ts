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
/** How long a host that takes the turn waits to see whether another one took it at the same moment. */
const settleMs = 150;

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
  /** How often this host gave the turn back: one that does so while it takes the turn leaves no file. */
  private releases = 0;

  /** `host` is what the other one calls this host in a sentence, such as “VS Code”. */
  constructor(private readonly file: string, readonly host: string, private readonly now: () => number = Date.now) {}

  /** Takes the turn, or renews it. Gives back the name of another host while that one sends. A folder that cannot be written keeps nobody from sending. */
  async other(): Promise<string | undefined> {
    const now = this.now(), { releases } = this;
    const turn = await this.fresh(now);
    if (turn && turn.host !== this.host) {
      this.held = false;
      return turn.host;
    }
    if (turn?.id === this.id && now - turn.at < turnRenewMs) return undefined;
    await this.write(now);
    if (releases !== this.releases) {
      this.giveBack();
      return undefined;
    }
    // Two hosts that start together both find no file. The later write stands, and the other one waits long enough to see it.
    if (turn?.id !== this.id) await new Promise(resolve => setTimeout(resolve, settleMs));
    const other = await this.look();
    if (other) this.held = false;
    return other;
  }

  /** Renews a turn that this host has, while a long sync goes on. It takes none. */
  async renew(): Promise<void> {
    if (!this.held) return;
    const { releases } = this, turn = readTurn(await readFile(this.file, 'utf8').catch(() => ''));
    if (turn?.id !== this.id || releases !== this.releases) return;
    await this.write(this.now());
    if (releases !== this.releases) this.giveBack();
  }

  private async write(at: number): Promise<void> {
    const temporary = `${this.file}.${process.pid}.${this.id}.tmp`;
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ id: this.id, host: this.host, at } satisfies Turn), { mode: 0o600 });
      await rename(temporary, this.file);
      this.held = true;
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  /** The other host that sends now, without taking the turn: for one that cannot send. */
  async look(): Promise<string | undefined> {
    const turn = await this.fresh(this.now());
    return turn && turn.host !== this.host ? turn.host : undefined;
  }

  /** The turn that counts. A clock that was set back leaves a time ahead of now: that file is old too. */
  private async fresh(now: number): Promise<Turn | undefined> {
    const turn = readTurn(await readFile(this.file, 'utf8').catch(() => ''));
    return turn && Math.abs(now - turn.at) < turnOldMs ? turn : undefined;
  }

  /** This host sends no longer: the other one may go on at once. */
  release(): void {
    this.releases++;
    this.giveBack();
  }

  private giveBack(): void {
    if (!this.held) return;
    this.held = false;
    try {
      if (readTurn(readFileSync(this.file, 'utf8'))?.id === this.id) rmSync(this.file, { force: true });
    } catch { /* it gets old by itself */ }
  }
}
