/**
 * The daemon's Accounts and quota API (docs/specs/2026-12-12-standalone-web-design.md, parts 3.5 to 3.8): the terminal accounts of
 * `TerminalProfiles` (`<data>/claude|codex|gemini/<uuid>`), the quota of a Claude account read from its snapshot file, and the
 * opening of an account's CLI in the pty host. It is the flow of `prepareTerminal` and `perform` in ai-terminal.ts without VS Code:
 * the pure parts (`terminalLaunch`, `reserveCapture`, `holdSlot`, `quotaCaptureLimit`) are the extension's own. The quota slots
 * live in the pty host (control requests `reserveSlot` and `releaseSlot`), so they hold across every project and daemon restarts.
 * No session restore here.
 */
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { canCaptureClaudeQuota, clearClaudeQuota, readClaudeQuota, type AccountUsage } from '../account-usage';
import { holdSlot, quotaCaptureLimit, quotaSettingsFile, reserveCapture } from '../quota-slots';
import { workerBash } from '../squad-worker';
import { terminalLaunch, type LaunchAction } from '../terminal-launch';
import {
  findTerminalExecutable, terminalProfileEnv, terminalProfileId, terminalProviderIds, terminalProviders, TerminalProfiles, validTerminalProfileName,
  type TerminalProfile, type TerminalProvider
} from '../terminal-profiles';
import { emitter } from '../host-event';
import type { DaemonProjects } from './projects';
import type { DaemonSettings } from './settings';
import type { DaemonTerminals, PublicTerminalInfo } from './terminals';

export const trustFile = 'trust.json';

/** A refusal with the HTTP status the API answers with. */
export class AccountsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/**
 * Whether `path` is a trusted folder: it is, or is inside, a folder of `<data>/trust.json` (`{"folders": [path]}`, which the Projects
 * page writes when the user trusts a project). A missing or bad file trusts nothing. Paths are compared as written, not resolved
 * through links (part 3.8), and without case on Windows.
 */
export function isTrusted(dataFolder: string, path: string): boolean {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  let folders: unknown;
  try { folders = (JSON.parse(readFileSync(join(dataFolder, trustFile), 'utf8')) as { folders?: unknown }).folders; } catch { return false; }
  if (!Array.isArray(folders)) return false;
  const normal = (value: string) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
  const target = normal(path);
  return folders.some(folder => {
    if (typeof folder !== 'string' || !isAbsolute(folder)) return false;
    const root = normal(folder);
    return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
  });
}

/** An account as the page sees it. No local path: the page has no use for it. */
export interface PublicAccount {
  id: string;
  provider: TerminalProvider;
  name: string;
  tags?: string[];
  note?: string;
  disabled?: boolean;
  createdAt?: number;
  lastUsedAt?: number;
  /** A Claude account's quota from its snapshot file; `windows` is empty when there is none. */
  quota?: AccountUsage;
}

export interface DaemonAccountsOptions {
  dataFolder: string;
  /** The folder holding `claude-quota.cjs` and the quota settings files. */
  mediaFolder: string;
  settings: DaemonSettings;
  /** Checks the `project` of `open` and finds its folders; without it `open` refuses a `project`. */
  projects?: DaemonProjects;
  /** Without it (a daemon with no pty host) accounts are managed but no terminal opens. */
  terminals?: DaemonTerminals;
  /** How long the check that `cwd` is a folder may take (default 2 s). */
  statMs?: number;
  /** Reads a path's type (tests give one that never answers). */
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

const accountPattern = /^(claude|codex|gemini):([a-f0-9-]{36})$/;
const actions: readonly LaunchAction[] = ['open', 'bypass', 'signIn'];
/** Stands for a slot while `reserveCapture` only decides whether a terminal is eligible; the pty host gives the real one. */
const eligible = 'eligible';

export class DaemonAccounts {
  /** The terminal accounts of the data folder. */
  readonly profiles: TerminalProfiles;
  private readonly changes = emitter<void>();
  /** An account was added, renamed or removed. */
  readonly onDidChange = this.changes.event;
  /** The address and token of the MCP server of a project, for its terminals; the daemon sets it. */
  environment: ((project: string) => Promise<Record<string, string>>) | undefined;

  constructor(private readonly options: DaemonAccountsOptions) {
    this.profiles = new TerminalProfiles(options.dataFolder);
  }

  async list(): Promise<{ accounts: PublicAccount[] }> {
    return { accounts: await Promise.all((await this.profiles.list()).map(profile => this.view(profile))) };
  }

  async add(body: Record<string, unknown>): Promise<PublicAccount> {
    const { provider, name } = body;
    if (typeof provider !== 'string' || !(terminalProviderIds as string[]).includes(provider)) throw new AccountsError(400, `provider must be one of ${terminalProviderIds.join(', ')}.`);
    const label = this.name(name);
    const added = await this.profiles.add(provider as TerminalProvider, label);
    this.changes.fire();
    return this.view(added);
  }

  async rename(body: Record<string, unknown>): Promise<PublicAccount> {
    const profile = await this.find(body.account);
    const label = this.name(body.name);
    await this.profiles.rename(profile, label);
    this.changes.fire();
    return this.view({ ...profile, name: label });
  }

  /** Closes the account's terminals (reason `host`), then deletes its folder: sign-in data and CLI history included. */
  async remove(body: Record<string, unknown>): Promise<{ removed: true }> {
    const profile = await this.find(body.account);
    if (this.options.terminals) {
      // The terminals whose environment holds the account's folder, as `perform('remove')` of ai-terminal.ts matches them.
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(terminalProfileEnv(profile))) if (value === profile.configDir) env[name] = value;
      await this.options.terminals.closeWhere(env);
    }
    await this.profiles.remove(profile);
    this.changes.fire();
    return { removed: true };
  }

  async open(body: Record<string, unknown>): Promise<{ terminal: PublicTerminalInfo; capture: boolean }> {
    const profile = await this.find(body.account);
    const action = body.action ?? 'open';
    if (typeof action !== 'string' || !(actions as readonly string[]).includes(action)) throw new AccountsError(400, `action must be one of ${actions.join(', ')}.`);
    const launchAction = action as LaunchAction;
    const cwd = await this.folder(body.cwd, launchAction);
    // The workspace level of the settings is the project's own, not the terminal folder's; without a project it is the folder's.
    const root = await this.project(body.project, body.cwd === undefined ? undefined : cwd);
    const terminals = this.options.terminals;
    if (!terminals) throw new AccountsError(503, 'This daemon runs without terminals.');

    const { provider } = profile;
    const trusted = isTrusted(this.options.dataFolder, cwd);
    if (launchAction === 'bypass' && !trusted) throw new AccountsError(403, 'Trust this folder before opening a bypass session.');
    const { settings } = this.options;
    const preferred = String(settings.get<string>(`xdevAi.${provider}Executable`, root ?? cwd) ?? '').trim();
    const cli = await findTerminalExecutable(provider, preferred);
    if (!cli) {
      const { name, setup } = terminalProviders[provider];
      throw new AccountsError(409, preferred
        ? `Set xdevAi.${provider}Executable to an absolute executable path on this computer.`
        : `${name} was not found on this computer. Install it (${setup}) or set xdevAi.${provider}Executable.`);
    }

    const signIn = launchAction === 'signIn';
    // As in VS Code: a terminal of a project finds the MCP server of that project, and no other one.
    const mcp = root && trusted ? await this.environment?.(root) ?? {} : {};
    if (provider === 'claude' && signIn) await clearClaudeQuota(profile.configDir);
    const limit = quotaCaptureLimit(settings.get('xdevAi.quotaCapture.terminalsPerAccount', root ?? cwd));
    // The same eligibility as the extension (Claude, trusted, no status line of the project's own, not a Windows sign-in); the pty
    // host then gives the slot, in one step of its own, so two requests cannot both take the last one.
    const decision = await reserveCapture({
      provider, trusted, signIn, platform: process.platform, limit,
      canCapture: () => canCaptureClaudeQuota(profile.configDir, cwd), reserve: () => eligible
    });
    const slot = decision.capture ? await terminals.reserveSlot(profile.configDir, limit) : undefined;
    // The slot goes back at once when the rest throws; otherwise the terminal adopts it when it opens, and gives it back when it closes.
    const opened = await holdSlot(slot, held => { void terminals.releaseSlot(held).catch(() => undefined); }, () => false, async () => {
      const capture = slot ? {
        slot, hook: join(this.options.mediaFolder, 'claude-quota.cjs'), node: process.execPath,
        // quotaSettingsFile names a path under media/.
        settingsFile: join(this.options.mediaFolder, ...quotaSettingsFile(process.platform, workerBash(process.env)).split('/').slice(1))
      } : undefined;
      const launch = terminalLaunch({
        profile, action: launchAction, platform: process.platform, systemRoot: process.env.SystemRoot, cli, remote: false, capture, cwd
      });
      void this.profiles.touch(profile);
      return terminals.open({ ...launch, env: { ...launch.env, ...mcp } });
    });
    return { terminal: opened!, capture: Boolean(slot) };
  }

  private name(value: unknown): string {
    if (typeof value !== 'string' || !validTerminalProfileName(value.trim())) throw new AccountsError(400, 'name must be 1 to 80 characters on one line.');
    return value.trim();
  }

  /**
   * The folder a terminal starts in: absolute and existing. A sign-in may leave it out and starts in the home folder. The path is
   * resolved once (`..` removed) and that one string is checked for trust, used for settings, and given to the terminal.
   */
  private async folder(value: unknown, action: LaunchAction): Promise<string> {
    if (value === undefined && action === 'signIn') return homedir();
    if (typeof value !== 'string' || !value || value.length > 4096 || !isAbsolute(value)) throw new AccountsError(400, 'cwd must be the absolute path of a folder.');
    const cwd = resolve(value);
    // A network path that does not answer must not hold the request.
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([
      (this.options.stat ?? stat)(cwd).then(info => (info.isDirectory() ? 'folder' : 'not'), () => 'not'),
      new Promise<'late'>(done => { timer = setTimeout(() => done('late'), this.options.statMs ?? 2_000); }),
    ]);
    clearTimeout(timer);
    if (answer === 'late') throw new AccountsError(400, 'The folder did not answer.');
    if (answer === 'not') throw new AccountsError(400, 'cwd is not a folder that exists.');
    return cwd;
  }

  /**
   * The project a terminal belongs to, if the request names one: a project the user added (404 for any other path), resolved once. A
   * `cwd` that was given must be inside the project's folder (or one of its workspace's folders).
   */
  private async project(value: unknown, cwd: string | undefined): Promise<string | undefined> {
    if (value === undefined) return undefined;
    const projects = this.options.projects;
    if (!projects) throw new AccountsError(400, 'This daemon has no projects.');
    const path = resolve(projects.known(value));
    if (cwd !== undefined && !projects.contains(path, cwd)) throw new AccountsError(400, 'cwd is outside the project.');
    return path;
  }

  private async find(account: unknown): Promise<TerminalProfile> {
    const match = typeof account === 'string' ? accountPattern.exec(account) : null;
    if (!match) throw new AccountsError(400, 'account must be an id from the accounts list, such as claude:<uuid>.');
    const profile = (await this.profiles.list(match[1] as TerminalProvider)).find(candidate => basename(candidate.configDir) === match[2]);
    if (!profile) throw new AccountsError(404, 'No such account.');
    return profile;
  }

  private async view(profile: TerminalProfile): Promise<PublicAccount> {
    const { configDir, ...rest } = profile;
    return { id: terminalProfileId(profile), ...rest, ...(profile.provider === 'claude' ? { quota: await readClaudeQuota(configDir) } : {}) };
  }
}
