/**
 * What an AI terminal is started with: the CLI, its arguments, the environment, the PowerShell wrapper of a `.cmd` CLI on Windows,
 * the Claude sign-in script elsewhere, the quota status line, and the session arguments. Pure: no `vscode`, no file or process
 * access. The caller does the asynchronous parts first (finding the CLI, the quota capture decision and its slot, the launch settings
 * file, the session arguments, the MCP environment) and passes the results in (docs/specs/2026-12-12-standalone-web-design.md, part 2.2).
 */
import { extname, join } from 'node:path';
import { claudeLoginScript } from './claude-login';
import { powershellArguments } from './powershell';
import { captureEnvironment, launchSettingsName } from './quota-slots';
import { terminalArguments, terminalProfileEnv, terminalProviders, type TerminalProfile } from './terminal-profiles';
import { terminalIdVariable } from './terminal-restore';

export type LaunchAction = 'open' | 'bypass' | 'signIn';

/** Extra arguments, a terminal name, and Claude Code settings for one session another feature opens. */
export interface ExtraLaunch {
  args: readonly string[];
  name: string;
  /** Claude Code settings for this session only; the caller writes them to `launchSettings` (see `launchSettingsPath`). */
  settings?: Record<string, unknown>;
}

export interface LaunchInput {
  profile: TerminalProfile;
  action: LaunchAction;
  platform: string;
  /** `process.env.SystemRoot`; used for the PowerShell path on Windows. */
  systemRoot?: string;
  /** The CLI's absolute path. */
  cli: string;
  /** Running on a remote host or the web: Codex signs in with a device code. */
  remote: boolean;
  /** The quota capture decision of `reserveCapture` (a slot was reserved), with the hook and the settings file it uses. */
  capture?: { slot: string; hook: string; settingsFile: string };
  extra?: ExtraLaunch;
  /** The file the caller wrote for `extra.settings`; used for `--settings` in place of the quota settings file. */
  launchSettings?: string;
  /** The address and token of xDev AI MCP (`mcpControl().environment()`). */
  mcpEnv?: Readonly<Record<string, string>>;
  /** The arguments of `sessionArguments` and the terminal id of the record, for a terminal that is remembered. */
  session?: { args: readonly string[]; terminalId: string };
  /** The folder the terminal starts in. */
  cwd?: string;
}

export interface TerminalLaunchOptions {
  name: string;
  shellPath: string;
  shellArgs: string[];
  cwd?: string;
  /** A `null` value removes the variable from the terminal's environment. */
  env: Record<string, string | null>;
}

/** The file `--settings` points at for a launch with its own settings: one per account and capture state, under the data folder. */
export function launchSettingsPath(dataFolder: string, configDir: string, capturing: boolean): string {
  return join(dataFolder, 'launch-settings', launchSettingsName(configDir, capturing));
}

/** The text of that file: the quota status line settings, when there are any, with the launching feature's settings over them. */
export function launchSettingsContent(base: Record<string, unknown>, settings: Record<string, unknown>): string {
  return JSON.stringify({ ...base, ...settings }, null, 2);
}

export function terminalLaunch(input: LaunchInput): TerminalLaunchOptions {
  const { profile, action, platform, cli, extra } = input;
  const signIn = action === 'signIn';
  const provider = profile.provider;
  const args = terminalArguments(provider, action, input.remote);
  const env = terminalProfileEnv(profile);
  Object.assign(env, input.mcpEnv);
  if (input.capture) {
    Object.assign(env, captureEnvironment({
      slot: input.capture.slot, hook: input.capture.hook, settingsFile: input.capture.settingsFile, signIn, platform
    }));
  }
  const settingsFile = input.launchSettings ?? input.capture?.settingsFile;
  if (!signIn && settingsFile) args.push('--settings', settingsFile);
  if (extra) args.push(...extra.args);
  if (input.session) {
    args.push(...input.session.args);
    env[terminalIdVariable] = input.session.terminalId;
  }
  let shellPath = cli;
  let shellArgs = args;
  if (platform === 'win32' && extname(cli).toLowerCase() === '.cmd') {
    shellPath = join(input.systemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    env.XDEV_AI_CLI_PATH = cli;
    shellArgs = ['-NoLogo', '-NoProfile', '-Command', `& $env:XDEV_AI_CLI_PATH ${powershellArguments(args)}; exit $LASTEXITCODE`];
  }
  if (provider === 'claude' && signIn && platform !== 'win32') {
    env.XDEV_AI_CLI_PATH = cli;
    shellPath = '/bin/sh';
    shellArgs = ['-c', claudeLoginScript];
  }
  return {
    name: extra?.name ?? [terminalProviders[provider].name, signIn ? 'Sign in' : action === 'bypass' ? 'Bypass' : '', profile.name].filter(Boolean).join(' · '),
    shellPath,
    shellArgs,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env
  };
}
