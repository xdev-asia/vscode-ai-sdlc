/** What the daemon's API answers, taken from the daemon's own types so the page and the routes cannot drift apart. Types only. */
import type { PublicAccount } from '../accounts';
import type { ProjectWarning, PublicProject } from '../projects';
import type { SettingView } from '../settings';
import type { PublicTerminalInfo } from '../terminals';

export type { ProjectWarning, PublicAccount, PublicProject, PublicTerminalInfo, SettingView };

export interface ProjectsAnswer { projects: PublicProject[]; warnings: ProjectWarning[] }
export interface AccountsAnswer { accounts: PublicAccount[] }
export interface TerminalsAnswer { terminals: PublicTerminalInfo[] }
export interface OpenAnswer { terminal: PublicTerminalInfo; capture: boolean }
export interface TicketAnswer { terminal: string; ticket: string; port: number }
export interface SettingsAnswer { settings: SettingView[] }

export type Provider = 'claude' | 'codex' | 'gemini';
export type LaunchAction = 'open' | 'bypass' | 'signIn';

/** Names as `terminalProviders` in `../../terminal-profiles.ts` has them (a test compares the two); that file uses node modules. */
export const providers: ReadonlyArray<{ id: Provider; name: string; note?: string }> = [
  { id: 'claude', name: 'Claude Code' },
  { id: 'codex', name: 'Codex' },
  { id: 'gemini', name: 'Gemini CLI', note: 'Paid API key, Vertex AI, or Gemini Code Assist Standard/Enterprise only' }
];
