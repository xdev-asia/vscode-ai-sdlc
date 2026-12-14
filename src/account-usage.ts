import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { powershellArguments } from './powershell';
import type { AccountFact } from './squad-preflight';
import { classifyStartFailure } from './squad-worker';
import { findTerminalExecutable, terminalArguments, terminalProfileEnv, type TerminalProfile } from './terminal-profiles';

export interface UsageWindow {
  label: string;
  used: number;
  resetsAt?: number;
}

export interface AccountUsage {
  plan?: string;
  /** ChatGPT Business (plan team/business): a Standard seat has a 5-hour window, a Premium seat only a weekly one. */
  seat?: 'standard' | 'premium';
  windows: UsageWindow[];
  observedAt?: number;
  signedOut?: boolean;
  unavailable?: boolean;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 60 && /^[\p{L}\p{N} ._+-]+$/u.test(value) ? value : undefined;
}

function windowUsage(label: string, value: unknown, reset: unknown): UsageWindow[] {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000) return [];
  const resetsAt = typeof reset === 'number' && reset > 0 && reset < 253402300800 ? reset * 1000 : undefined;
  return [{ label, used: value, resetsAt }];
}

function durationLabel(minutes: unknown, fallback: string): string {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) return fallback;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

const businessPlans = new Set(['team', 'business', 'self_serve_business', 'self_serve_business_prolite', 'self_serve_business_usage_based']);

/** The rate-limit answer has no seat field: both seats report plan team, so the seat is read from the main windows' lengths. */
export function businessSeat(plan: string | undefined, rateLimits: unknown): AccountUsage['seat'] {
  if (!plan || !businessPlans.has(plan.toLowerCase())) return undefined;
  const limits = object(rateLimits);
  const minutes = (['primary', 'secondary'] as const).filter(key => limits[key] != null).map(key => object(limits[key]).windowDurationMins);
  if (!minutes.length || minutes.some(m => typeof m !== 'number' || !Number.isFinite(m) || m <= 0)) return undefined;
  return (minutes as number[]).some(m => m <= 360) ? 'standard' : 'premium';
}

export function codexUsage(accountResponse: unknown, limitsResponse: unknown): AccountUsage {
  const auth = object(accountResponse);
  const account = object(auth.account);
  const limits = object(limitsResponse);
  const buckets = Object.entries(object(limits.rateLimitsByLimitId));
  if (!buckets.length) buckets.push(['codex', limits.rateLimits]);
  const windows = buckets.flatMap(([id, value]) => {
    const bucket = object(value);
    const name = id === 'codex' ? '' : label(bucket.limitName) ?? label(id) ?? 'Additional limit';
    return (['primary', 'secondary'] as const).flatMap(key => {
      const limit = object(bucket[key]);
      const duration = durationLabel(limit.windowDurationMins, key === 'primary' ? 'Primary' : 'Secondary');
      return windowUsage(name ? `${name} · ${duration}` : duration, limit.usedPercent, limit.resetsAt);
    });
  });
  const plan = label(account.planType) ?? label(object(limits.rateLimits).planType);
  const main = object(limits.rateLimitsByLimitId).codex ?? limits.rateLimits;
  return {
    plan,
    seat: businessSeat(plan, main),
    windows,
    signedOut: auth.account === null && auth.requiresOpenaiAuth === true,
    observedAt: windows.length ? Date.now() : undefined
  };
}

function commandLine(executable: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  if (process.platform !== 'win32' || extname(executable).toLowerCase() !== '.cmd') return { executable, args, env };
  return {
    executable: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `& $env:XDEV_AI_QUOTA_CLI ${powershellArguments(args)}; exit $LASTEXITCODE`],
    env: { ...env, XDEV_AI_QUOTA_CLI: executable }
  };
}

async function readCodex(executable: string, env: NodeJS.ProcessEnv, cwd: string, version: string, signal: AbortSignal): Promise<AccountUsage> {
  const cli = commandLine(executable, [...terminalArguments('codex', 'open', false), 'app-server'], env);
  const child = spawn(cli.executable, cli.args, { env: cli.env, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal });
  const lines = createInterface({ input: child.stdout });
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await new Promise((resolve, reject) => {
      let size = 0;
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 256 * 1024) reject(new Error('Codex quota response exceeded the size limit.'));
      });
      function send(method: string, id?: number, params?: object) {
        child.stdin.write(`${JSON.stringify({ method, id, params })}\n`);
      }
      let account: unknown;
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.on('close', () => reject(new Error('Codex quota process exited.')));
      timeout = setTimeout(() => reject(new Error('Codex quota request timed out.')), 10_000);
      lines.on('line', line => {
        let reply: Record<string, unknown>;
        try { reply = object(JSON.parse(line)); } catch { return; }
        if (reply.id === 3) {
          resolve({ ...codexUsage(account, reply.result), unavailable: Boolean(reply.error) });
        } else if ((reply.id === 1 || reply.id === 2) && reply.error) {
          reject(new Error('Codex quota protocol is unavailable.'));
        } else if (reply.id === 1 && reply.result) {
          send('initialized');
          send('account/read', 2, { refreshToken: false });
        } else if (reply.id === 2) {
          account = reply.result;
          if (object(object(account).account).type === 'chatgpt') send('account/rateLimits/read', 3);
          else resolve(codexUsage(account, undefined));
        }
      });
      child.on('spawn', () => send('initialize', 1, { clientInfo: { name: 'xdev_ai', version } }));
    });
  } finally {
    clearTimeout(timeout);
    lines.close();
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 1000).unref();
    child.once('close', () => clearTimeout(kill));
  }
}

export const claudeQuotaFile = '.xdev-quota.json';
/** The text of the last reading and the second it was taken, which the status line command reads to skip starting node (media/claude-quota.cjs). */
export const claudeQuotaTextFile = '.xdev-quota.txt';
export const claudeQuotaStampFile = '.xdev-quota.stamp';

/** Removes the quota snapshot and the two files of the status line command, for example before a sign-in. */
export async function clearClaudeQuota(configDir: string): Promise<void> {
  await Promise.all([claudeQuotaFile, claudeQuotaTextFile, claudeQuotaStampFile].map(file => unlink(join(configDir, file)).catch(() => undefined)));
}

/**
 * A Claude Team seat reports subscriptionType team either way; a Premium seat carries a Max rate-limit tier
 * (default_claude_max_5x or _20x). Reads only rateLimitTier from the profile's .credentials.json (absent where the
 * login is in the OS keychain), never a token.
 */
export async function claudeTeamSeat(configDir: string, subscription: string | undefined): Promise<AccountUsage['seat']> {
  if (subscription?.toLowerCase() !== 'team') return undefined;
  try {
    const tier = object(object(JSON.parse(await readFile(join(configDir, '.credentials.json'), 'utf8'))).claudeAiOauth).rateLimitTier;
    if (typeof tier !== 'string' || !tier) return undefined;
    return /max_(5|20)x/i.test(tier) ? 'premium' : 'standard';
  } catch {
    return undefined;
  }
}

export async function readClaudeQuota(configDir: string): Promise<AccountUsage> {
  try {
    const snapshot = object(JSON.parse(await readFile(join(configDir, claudeQuotaFile), 'utf8')));
    const windows = object(snapshot.rate_limits);
    const observedAt = snapshot.observedAt;
    if (typeof observedAt !== 'number' || observedAt <= 0 || observedAt > Date.now() + 60_000) return { windows: [] };
    return {
      observedAt,
      windows: [['five_hour', '5h'], ['seven_day', '7d'], ['spend_limit', 'Spend limit']].flatMap(([id, name]) => {
        const limit = object(windows[id]);
        const view = windowUsage(name, limit.used_percentage, limit.resets_at);
        return view.filter(window => window.resetsAt === undefined || window.resetsAt > Date.now());
      })
    };
  } catch {
    return { windows: [] };
  }
}

export async function canCaptureClaudeQuota(configDir: string, cwd?: string): Promise<boolean> {
  const files = [join(configDir, 'settings.json')];
  const home = join(homedir(), '.claude');
  for (let folder = cwd; folder; folder = dirname(folder)) {
    const settings = join(folder, '.claude');
    const isUserSettings = process.platform === 'win32' ? settings.toLowerCase() === home.toLowerCase() : settings === home;
    if (!isUserSettings) files.push(join(settings, 'settings.json'), join(settings, 'settings.local.json'));
    if (folder === dirname(folder)) break;
  }
  const conflicts = await Promise.all(files.map(async file => {
    try {
      return 'statusLine' in object(JSON.parse(await readFile(file, 'utf8')));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }));
  return !conflicts.includes(true);
}

const probeNames = ['PATH', 'HOME', 'USERPROFILE'];
// PATHEXT is needed too: without it PowerShell starts a .cmd install of the CLI and gets no output (measured).
const probeWindowsNames = ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'];

/**
 * The environment a probe of an account's CLI runs in, built from nothing: the account's own variables (its config
 * directory, which sign-in needs), PATH, HOME and USERPROFILE and, on Windows, SystemRoot, ComSpec, TEMP and TMP.
 * Nothing else is copied: not the project's .env values, not a service's variables, not the rest of the environment,
 * because a CLI's failure text can echo its environment.
 */
export function probeEnvironment(profile: TerminalProfile, base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const windows = platform === 'win32';
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...probeNames, ...(windows ? probeWindowsNames : [])]) {
    const key = windows ? Object.keys(base).find(candidate => candidate.toLowerCase() === name.toLowerCase()) : name in base ? name : undefined;
    if (key !== undefined && base[key] !== undefined) env[name] = base[key];
  }
  for (const [key, value] of Object.entries(terminalProfileEnv(profile))) if (value !== null) env[key] = value;
  return env;
}

interface CliRun {
  /** Everything the CLI printed. Read for its class only (classifyStartFailure) and then dropped: never stored, shown or logged. */
  text: string;
  stdout: string;
  failed: boolean;
}

function runCli(executable: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal, timeout: number): Promise<CliRun> {
  const cli = commandLine(executable, args, env);
  return new Promise(resolve => {
    execFile(cli.executable, cli.args, { cwd, env: cli.env, windowsHide: true, signal, timeout, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      resolve({ text: `${stdout}\n${stderr}`, stdout, failed: Boolean(error) });
    });
  });
}

/** Stage 2 of the check of an account: the smallest headless call Squad's own arguments allow. */
const probeCallArguments = ['-p', '--output-format', 'json', '--model', 'haiku', '--max-budget-usd', '0.02', '--no-session-persistence', '--tools', 'Read', 'Reply with: ok'];

/**
 * Whether a Claude Code account can start a step: `claude auth status` (free) and, with `call`, one small call in an empty
 * temporary folder. The answer is a state and nothing else; the CLI's own text is classified and dropped. A failure that is
 * not recognised, a timeout or an abort is `unknown`, which never stops a plan.
 */
export async function probeAccount(
  profile: TerminalProfile, preferred: string, signal: AbortSignal,
  // `statusMs` and `callMs` are how long each CLI run may take; tests give a loaded machine more time than a person's computer needs.
  options: { call?: boolean; statusMs?: number; callMs?: number } = {}
): Promise<AccountFact> {
  let folder: string | undefined;
  try {
    const executable = await findTerminalExecutable(profile.provider, preferred);
    if (!executable) return { state: 'unknown' };
    const env = probeEnvironment(profile);
    signal.throwIfAborted();
    const status = await runCli(executable, ['auth', 'status'], env, profile.configDir, signal, options.statusMs ?? 8_000);
    let auth: Record<string, unknown> | undefined;
    try { auth = object(JSON.parse(status.stdout)); } catch { /* not JSON: classified below */ }
    if (auth?.loggedIn === false) return { state: 'signed-out' };
    if (!auth || status.failed) {
      const state = classifyStartFailure(status.text);
      // A recognised failure stands. One that is not recognised is `unknown`, and the call, when asked for, looks again.
      if (state === 'org-disabled' || state === 'signed-out' || !options.call) return { state: state === 'ok' ? 'unknown' : state };
    } else if (!options.call) return { state: 'ok' };
    folder = await mkdtemp(join(tmpdir(), 'xdev-probe-'));
    signal.throwIfAborted();
    const call = await runCli(executable, probeCallArguments, env, folder, signal, options.callMs ?? 20_000);
    let result: Record<string, unknown> = {};
    try { result = object(JSON.parse(call.stdout)); } catch { /* the text is classified as it is */ }
    if (!call.failed && result.is_error !== true) return { state: 'ok' };
    return { state: classifyStartFailure(call.text) };
  } catch {
    return { state: 'unknown' };
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function readAccountUsage(profile: TerminalProfile, preferred: string, version: string, signal: AbortSignal): Promise<AccountUsage> {
  if (profile.provider === 'gemini') return { windows: [] };
  try {
    const executable = await findTerminalExecutable(profile.provider, preferred);
    if (!executable) return { windows: [], unavailable: true };
    const cwd = profile.configDir;
    signal.throwIfAborted();
    if (profile.provider === 'codex') {
      const env = { ...process.env };
      for (const [key, value] of Object.entries(terminalProfileEnv(profile))) {
        if (value === null) delete env[key];
        else env[key] = value;
      }
      return await readCodex(executable, env, cwd, version, signal);
    }
    const run = await runCli(executable, ['auth', 'status'], probeEnvironment(profile), cwd, signal, 8_000);
    let status: unknown;
    try { status = JSON.parse(run.stdout); } catch { status = undefined; }
    const auth = object(status);
    const plan = label(auth.subscriptionType);
    return { plan, seat: await claudeTeamSeat(cwd, plan), windows: [], signedOut: auth.loggedIn === false, unavailable: !status };
  } catch {
    return { windows: [], unavailable: true };
  }
}

export function planLabel(plan: string | undefined, seat?: AccountUsage['seat']): string | undefined {
  if (!plan) return undefined;
  const name = plan.replace(/[_-]+/g, ' ').replace(/\b\p{L}/gu, letter => letter.toUpperCase());
  return seat ? `${name} · ${seat === 'premium' ? 'Premium' : 'Standard'} seat` : name;
}

/** Highest used share across an account's current windows, or undefined when no reading is known. */
export function highestUse(usage: AccountUsage | undefined, now = Date.now()): number | undefined {
  const windows = usage?.windows.filter(window => !window.resetsAt || window.resetsAt > now) ?? [];
  return windows.length ? Math.max(...windows.map(window => window.used)) : undefined;
}
