import { createHash, randomUUID } from 'node:crypto';

/**
 * Which Claude terminals of an account run the quota status line. `--settings` is fixed when Claude Code starts, so a terminal
 * either captures for its whole life or not at all; this keeps the number of capturing terminals of one account (in one window)
 * at the limit of `xdevAi.quotaCapture.terminalsPerAccount`. It has no dependency on VS Code: the clock and the open terminals
 * are passed in.
 */

/** The environment variable that marks a capturing terminal. */
export const quotaSlotVariable = 'XDEV_AI_QUOTA_SLOT';
/** How long a reservation waits for its terminal to open. */
export const slotLeaseMs = 30_000;
/** The age of the snapshot, in minutes, after which the usage tooltip adds its hint. */
export const quotaHintMinutes = 10;

/** `xdevAi.quotaCapture.terminalsPerAccount`: a whole number from -1 up (0 = none, -1 = every terminal); anything else reads as the default, 2. */
export function quotaCaptureLimit(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -1 ? value : 2;
}

export interface LiveTerminal {
  slot?: string;
  configDir?: string;
}

interface Slot {
  configDir: string;
  reservedAt: number;
  adopted: boolean;
}

export class QuotaSlots {
  private readonly slots = new Map<string, Slot>();

  constructor(private readonly options: { now: () => number; live: () => Iterable<LiveTerminal>; id?: () => string }) {}

  /** Takes a slot for the account when there is a free one: one synchronous step, so interleaved callers cannot both take the last. */
  reserve(configDir: string, limit: number): string | undefined {
    if (limit === 0) return undefined;
    this.prune();
    if (limit > 0 && this.size(configDir) >= limit) return undefined;
    const slot = (this.options.id ?? randomUUID)();
    this.slots.set(slot, { configDir, reservedAt: this.options.now(), adopted: false });
    return slot;
  }

  /** A terminal with this slot opened. A slot that was dropped meanwhile is added again: the terminal exists and runs the status line. */
  adopt(slot: string, configDir: string): void {
    const known = this.slots.get(slot);
    if (known) known.adopted = true;
    else this.slots.set(slot, { configDir, reservedAt: this.options.now(), adopted: true });
  }

  release(slot: string): void {
    this.slots.delete(slot);
  }

  /** Takes the slots of the terminals that are open, for after an extension host restart. */
  rebuild(): void {
    for (const { slot, configDir } of this.options.live()) {
      if (slot && configDir && !this.slots.has(slot)) this.slots.set(slot, { configDir, reservedAt: this.options.now(), adopted: true });
    }
  }

  size(configDir: string): number {
    let count = 0;
    for (const slot of this.slots.values()) if (slot.configDir === configDir) count++;
    return count;
  }

  /** Drops a reservation that no terminal took in time, and a slot whose terminal is no longer open (a close event can be missed). */
  private prune(): void {
    const now = this.options.now();
    const open = new Set<string>();
    for (const { slot } of this.options.live()) if (slot) open.add(slot);
    for (const [id, slot] of this.slots) {
      if (slot.adopted ? !open.has(id) : now - slot.reservedAt > slotLeaseMs) this.slots.delete(id);
    }
  }
}

/** The slot and the account directory of a terminal, from its creation options, exactly as `prepareTerminal` set them. */
export function slotOf(options: unknown): LiveTerminal {
  const env = typeof options === 'object' && options !== null && 'env' in options ? (options as { env?: unknown }).env : undefined;
  if (typeof env !== 'object' || env === null) return {};
  const { [quotaSlotVariable]: slot, CLAUDE_CONFIG_DIR: configDir } = env as Record<string, unknown>;
  return {
    ...(typeof slot === 'string' && slot ? { slot } : {}),
    ...(typeof configDir === 'string' && configDir ? { configDir } : {})
  };
}

/**
 * Whether a terminal gets the quota status line: Claude only, in a trusted workspace, when no project or user setting has its own
 * status line, and with a free slot. A sign-in terminal gets none on Windows (it never gets `--settings` there) and, elsewhere, execs
 * Claude with the settings only when it holds a slot. `reserve` is called at most once and only when a slot is needed.
 */
export function captureDecision(input: {
  provider: string; trusted: boolean; canCapture: boolean; signIn: boolean; platform: string; limit: number; reserve: () => string | undefined;
}): { capture: boolean; slot?: string } {
  const eligible = input.provider === 'claude' && input.trusted && input.canCapture && input.limit !== 0 && !(input.signIn && input.platform === 'win32');
  if (!eligible) return { capture: false };
  const slot = input.reserve();
  return slot ? { capture: true, slot } : { capture: false };
}

/** The file of `--settings` for a launch with its own settings: one per account and state, so a plain launch cannot overwrite a capturing one. */
export function launchSettingsName(configDir: string, capturing: boolean): string {
  return `${createHash('sha256').update(configDir).digest('hex').slice(0, 16)}-${capturing ? 'capture' : 'plain'}.json`;
}

/**
 * Whether the tooltip says the quota reading is old: more Claude terminals of the account are open than the limit lets report (so some do
 * not), the limit is a positive number (0 is the person's choice, -1 lets every terminal report), and the snapshot is older than 10 minutes.
 */
export function quotaHint(input: { openClaudeTerminals: number; limit: number; observedAt: number | undefined; now: number }): boolean {
  return input.limit > 0 && input.openClaudeTerminals > input.limit
    && input.observedAt !== undefined && input.now - input.observedAt > quotaHintMinutes * 60_000;
}

export function quotaHintText(limit: number): string {
  return `Only the first ${limit === 1 ? 'terminal' : `${limit} terminals`} of this account read the quota, and this reading is old. `
    + 'Open a new terminal of this account after closing those, or raise xdevAi.quotaCapture.terminalsPerAccount.';
}

/** The decision of `captureDecision`, after the project settings were looked at (the await): the slot is taken in the turn that follows it. */
export async function reserveCapture(input: {
  provider: string; trusted: boolean; signIn: boolean; platform: string; limit: number;
  canCapture: () => Promise<boolean>; reserve: () => string | undefined;
}): Promise<{ capture: boolean; slot?: string }> {
  const canCapture = input.provider === 'claude' && input.trusted && await input.canCapture();
  return captureDecision({ ...input, canCapture });
}

/**
 * Runs the rest of a launch while holding a slot: a request cancelled after the reservation, and work that throws, give the slot back
 * at once instead of after the 30 s lease. A slot that is kept is the terminal's, taken by `adopt` when it opens.
 */
export async function holdSlot<T>(
  slot: string | undefined, release: (slot: string) => void, cancelled: () => boolean, work: () => Promise<T>
): Promise<T | undefined> {
  if (slot && cancelled()) {
    release(slot);
    return undefined;
  }
  try {
    return await work();
  } catch (error) {
    if (slot) release(slot);
    throw error;
  }
}

/** The variables of a terminal that holds a slot. The status line command runs the hook with `node` where the terminal's PATH has no Node.js. */
export function captureEnvironment(input: { slot: string; hook: string; node: string; settingsFile: string; signIn: boolean; platform: string }): Record<string, string> {
  return {
    XDEV_AI_QUOTA_HOOK: input.hook,
    XDEV_AI_QUOTA_NODE: input.node,
    [quotaSlotVariable]: input.slot,
    ...(input.signIn && input.platform !== 'win32' ? { XDEV_AI_CLAUDE_QUOTA_SETTINGS: input.settingsFile } : {})
  };
}

/** The slots of the open terminals (`vscode.window.terminals`), for the registry. */
export function liveSlots(terminals: Iterable<{ creationOptions?: unknown }>): LiveTerminal[] {
  return Array.from(terminals, terminal => slotOf(terminal.creationOptions));
}

export function terminalOpened(slots: QuotaSlots, creationOptions: unknown): void {
  const { slot, configDir } = slotOf(creationOptions);
  if (slot && configDir) slots.adopt(slot, configDir);
}

export function terminalClosed(slots: QuotaSlots, creationOptions: unknown): void {
  const { slot } = slotOf(creationOptions);
  if (slot) slots.release(slot);
}

/**
 * The settings file with the status line command for the shell Claude Code runs it with: on Windows it uses Git Bash when it is installed
 * and PowerShell when it is not (its documentation). `bash` is what `workerBash` finds; that it agrees with Claude Code is unproven.
 */
export function quotaSettingsFile(platform: string, bash: string | undefined): string {
  return platform === 'win32' && !bash ? 'media/claude-quota-settings-powershell.json' : 'media/claude-quota-settings.json';
}
