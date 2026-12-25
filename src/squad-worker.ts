import { execFile, spawn as spawnProcess, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { gitProgram } from './git-program';
import type { Role } from './squad';
import { envDenyRules, rulePath } from './squad-env';
import type { WorkerMcp } from './squad-mcp';
import { sessionFolder } from './squad-storage';
import type { StablePromptMode, StepRaise } from './squad-types';
import { noCounts, totalOf, type TokenCounts } from './squad-tokens';
import { shellCrashed } from './team-git';
import { terminalProfileEnv, type TerminalProfile } from './terminal-profiles';
import { commandTable, runRules, shimScripts, type RunEntry } from './xdev-run';

export const workerStatuses = ['done', 'blocked'] as const;
export type WorkerStatus = typeof workerStatuses[number];
export type WorkerMode = 'plan' | 'ask' | 'work' | 'gate';

export interface WorkerReport {
  status: WorkerStatus;
  summary: string;
  /** What a blocked worker needs to know to continue. */
  question?: string;
  filesChanged: string[];
  tests: string;
  memory: string[];
  /** Documents for the project's shared artifacts; checked when they are saved. */
  artifacts: Record<string, unknown>[];
  /** The commit message an Implement worker wrote for its change, without trailers. */
  commitMessage?: string;
}

export interface WorkerResult extends WorkerReport {
  sessionId?: string;
  costUsd: number;
  /**
   * Input and output tokens the session used so far, when the CLI reports them instead of a cost. A resumed
   * session reports its total again, so one run used the difference to the total before it.
   */
  tokens: number;
  /** Tokens this run alone used, when the CLI reports that (Claude Code). It then counts in place of `tokens`. */
  usedTokens?: number;
  /** The same tokens by kind, when Claude Code reports them as four valid counts. Codex has none. */
  usage?: TokenCounts;
  turns: number;
  denied: string[];
}

/** Words that name a limit of an account or its plan, between "your" and "limit". */
const planWords = '(?:(?:session|weekly|monthly|daily|hourly|5-hour|usage|spend|spending|rate|plan|plan\'s|workspace|credit|fable|opus|sonnet|haiku|individual|org|organization\'s|channel\'s|team) ){0,3}';

/**
 * How Claude Code and Codex say that an account has no usage left: a plan's session, weekly or monthly limit, a
 * spend limit, or used-up credits. The text of a failure can also hold a line a command printed, so the wording
 * is narrow: a full disk, another service's 429, and the limits of one run (budget, turns, context, output
 * tokens) are not among them.
 */
const limitPattern = new RegExp([
  'your (?:[\\w-]+ )?usage limit', 'usage limit reached', 'usage_limit_reached', 'rate_limit_error', 'insufficient_quota',
  `(?:hit|reached) your ${planWords}(?:limit|spend cap)`,
  '(?:session|weekly|monthly|daily|hour) limit reached', 'out of (?:extra )?(?:usage|credits)',
  'quota exceeded\\. check your plan', 'exceeded your current quota', 'credit balance is too low',
  'API Error: 429', 'last status: 429'
].join('|'), 'i');

/** Whether a worker failed because its account has no usage left, so that another account could do the work. */
export function limitReached(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return limitPattern.test(message);
}

/**
 * Why a worker run ended without its answer: its time limit, its budget or turn limit, a failing exit of the CLI, a
 * Claude Code error, a stop by the person, too much output on one line, or an account with no usage left.
 */
export const workerCauses = ['timeout', 'budget', 'turns', 'exit', 'error', 'stopped', 'output', 'limit'] as const;
export type WorkerCause = typeof workerCauses[number];

/** What is known of a run that failed: its session, when one was seen, and what it cost when the CLI reported it. */
export interface AttemptFacts {
  sessionId?: string;
  costUsd?: number;
  /** The tokens of the session so far, when the CLI reported such a total (Codex). */
  tokens?: number;
  /** The tokens of this run alone, when Claude Code reported them. */
  usedTokens?: number;
  usage?: TokenCounts;
}

/**
 * A worker run that ended without its answer. The message is the one shown before this type existed, so
 * `limitReached` and the text a person reads stay the same; `cause` says why in a form code can test.
 */
export class WorkerError extends Error {
  override readonly cause: WorkerCause;
  sessionId?: string;
  costUsd?: number;
  tokens?: number;
  usedTokens?: number;
  usage?: TokenCounts;

  constructor(cause: WorkerCause, message: string, facts: AttemptFacts = {}) {
    super(message);
    this.cause = cause;
    if (facts.sessionId) this.sessionId = facts.sessionId;
    if (facts.costUsd !== undefined) this.costUsd = facts.costUsd;
    if (facts.tokens !== undefined) this.tokens = facts.tokens;
    if (facts.usedTokens !== undefined) this.usedTokens = facts.usedTokens;
    if (facts.usage) this.usage = facts.usage;
  }
}

/** The cause of a failure that is not a WorkerError: a usage limit by its text, else a plain error. */
const causeOf = (error: unknown): WorkerCause => error instanceof WorkerError ? error.cause : limitReached(error) ? 'limit' : 'error';

/** What a check of an account found out; never holds text from the CLI. */
export type AccountState = 'ok' | 'signed-out' | 'org-disabled' | 'unknown';

const orgDisabledPattern = /organi[sz]ation has disabled .{0,40}(?:subscription access|claude code)/i;
// [Unverified] wording: read from a real failing account when it is seen. A miss is `unknown`, which blocks nothing.
const signedOutPattern = /not logged in|please run \/login|(?:oauth )?(?:token|session) (?:has )?expired|invalid api key|authentication_error/i;

/**
 * The class of a failed start of Claude Code, from its text. The text is read and dropped: only the class is kept.
 * An organization that disabled access and a signed-out account are the two that stop a plan; a usage limit is `ok`
 * (the account can start, and a pool takes another one); anything else, a timeout or nothing, is `unknown`.
 */
export function classifyStartFailure(failure: unknown): AccountState {
  const text = failure instanceof Error ? failure.message : typeof failure === 'string' ? failure : '';
  if (orgDisabledPattern.test(text)) return 'org-disabled';
  if (limitReached(text)) return 'ok';
  if (signedOutPattern.test(text)) return 'signed-out';
  return 'unknown';
}

/** The effort levels of the Claude Code CLI (`--effort`), lowest first. */
export const workerEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type WorkerEffort = typeof workerEfforts[number];

/** The level one step above `level`, or nothing when `level` is not a level, `max` is not a level, or `level` is at or above `max`. */
export function raiseEffort(level: unknown, max: unknown): WorkerEffort | undefined {
  const from = workerEfforts.findIndex(item => item === level);
  const to = workerEfforts.findIndex(item => item === max);
  return from < 0 || to < 0 || from >= to ? undefined : workerEfforts[from + 1];
}

/** The entry of `list` after `current`, or nothing when `current` is the last entry, is not in the list, or is not known. */
export function nextModel(current: string | undefined, list: readonly string[]): string | undefined {
  const at = current === undefined ? -1 : list.indexOf(current);
  return at < 0 ? undefined : list[at + 1];
}

/**
 * The chat line for a rung: what runs at the new level and why. `what` names the retry ("fix round 2"), `max` is
 * the cap for a skipped model rung, and `resets` says what a changed model gets instead of the earlier session.
 */
export function retryLine(rung: RetryRung, role: string, what: string, max: WorkerEffort, resets: string): string {
  if (rung.skipped) return `${role}: ${rung.skipped} (xdevAi.squad.escalateOnRetry).`;
  if (rung.kind === 'model') {
    return `${role}: ${what} runs with model ${rung.to} (was ${rung.from}), the effort being at its cap (${max}; xdevAi.squad.escalateOnRetry). `
      + `A new model starts a new session, so this round does not resume the earlier one: it gets ${resets}.`;
  }
  return rung.unknownBase
    ? `${role}: ${what} runs at effort ${rung.to}. No effort is set for the step or its role, so its base effort is not known (xdevAi.squad.escalateOnRetry).`
    : `${role}: ${what} runs at effort ${rung.to} (was ${rung.from}), raised by xdevAi.squad.escalateOnRetry.`;
}

/** The raise a rung makes, with the record of it for the step; nothing for a skipped rung. */
export function retryRaise(rung: RetryRung, what: string): StepRaise | undefined {
  if (rung.skipped) return undefined;
  return {
    ...(rung.effort ? { effort: rung.effort } : {}), ...(rung.model ? { model: rung.model } : {}),
    entry: { from: rung.from, to: rung.to, why: `${rung.kind}, ${what}` }
  };
}

/** How a retry is escalated (xdevAi.squad.escalateOnRetry). */
export const escalationModes = ['off', 'effort', 'effort+model'] as const;
export type EscalationMode = typeof escalationModes[number];

/** One step up the ladder of a retry: effort first, then the model. */
export interface RetryRung {
  kind: 'effort' | 'model';
  from: string;
  to: string;
  effort?: WorkerEffort;
  model?: string;
  /** The step had no known effort, so the raise went to `high` (or nothing was raised: see `skipped`). */
  unknownBase?: boolean;
  /** Why nothing is raised: the ladder ended, or the cap is below high for an unknown base. */
  skipped?: string;
  /** The ladder has no rung left. */
  ended?: boolean;
}

/**
 * The next rung for a retry of a step whose effort is `effort` and model `model` (either may be unknown): one level of
 * effort up to `max`; only with the effort at its cap and `mode` 'effort+model', the next entry of `models` after the
 * current model. Codex has three levels (low, medium, high) and no model rung. Nothing for 'off'; a rung with `skipped`
 * (and `ended`, when no rung is left) says why nothing is raised.
 */
export function retryRung(input: {
  mode: EscalationMode; max: WorkerEffort; models: readonly string[]; codex: boolean; effort?: WorkerEffort; model?: string;
}): RetryRung | undefined {
  const { mode, models, codex, effort, model } = input;
  if (mode === 'off') return undefined;
  const cap = codex && workerEfforts.indexOf(input.max) > workerEfforts.indexOf('high') ? 'high' : input.max;
  if (!effort) {
    // The base is unknown, so the first raise goes to high. A cap below high could lower the effort, so nothing is raised then.
    if (workerEfforts.indexOf(cap) < workerEfforts.indexOf('high')) {
      return { kind: 'effort', from: 'unknown', to: 'unknown', unknownBase: true, skipped: `the base effort is not known and xdevAi.squad.escalationMaxEffort (${cap}) is not above high, so the effort stays` };
    }
    return { kind: 'effort', from: 'unknown', to: 'high', effort: 'high', unknownBase: true };
  }
  const raised = raiseEffort(effort, cap);
  if (raised) return { kind: 'effort', from: effort, to: raised, effort: raised };
  const none = { kind: 'effort' as const, from: effort, to: effort, ended: true };
  const atCap = `the effort is at its cap (${cap})`;
  if (mode !== 'effort+model' || codex) return { ...none, skipped: `${atCap} and there is no higher effort${codex ? ' for Codex (low, medium, high) and no model rung' : ''}, so the ladder ends` };
  const stays = { ...none, kind: 'model' as const, from: model ?? 'unknown', to: model ?? 'unknown' };
  if (!models.length) return { ...stays, skipped: `${atCap} and xdevAi.squad.escalationModels is empty: no model after it, so the ladder ends` };
  if (!model) return { ...stays, skipped: `${atCap} and the step's current model is not known, so the model stays and the ladder ends` };
  if (!models.includes(model)) return { ...stays, skipped: `${atCap} and ${model} is not in xdevAi.squad.escalationModels, so the model stays and the ladder ends` };
  const next = nextModel(model, models);
  return next ? { kind: 'model', from: model, to: next, model: next } : { ...stays, skipped: `${atCap} and ${model} is the last entry of xdevAi.squad.escalationModels: no model after it, so the ladder ends` };
}

export interface PlanReport {
  reply: string;
  /** Every task is independent and gets its own run. */
  parallel?: boolean;
  tasks: { role: string; brief: string; repo?: string; model?: string; effort?: WorkerEffort }[];
  sessionId?: string;
}

export interface WorkerSettings {
  model?: string;
  /** How much the model thinks before it answers; the CLI's default when absent. Less effort uses fewer tokens. */
  effort?: WorkerEffort;
  budgetUsd: number;
  allowedCommands: readonly string[];
  /** Entries of the allowed-commands settings that were left out, and why. Shown to the user, never to workers. */
  droppedCommands?: readonly DroppedCommand[];
  timeoutMs: number;
  /** Lets workers query a CodeGraph index with `codegraph explore|node|query`. */
  codegraph?: boolean;
  /** MCP servers this project grants the role, and the rules for the tools it may call. Never used by AI gates. */
  mcp?: WorkerMcp;
  /** Variables from the project's .env files, set for the worker's commands. Never in the prompt. */
  env?: Record<string, string>;
  /** Absolute paths of the project's .env files, which no role may read. */
  denyRead?: readonly string[];
  /** The model for Codex workers; Codex's own default when empty. `model` is for Claude Code. */
  codexModel?: string;
  /** The sandbox Codex confines a worker's commands with on Windows. */
  codexWindowsSandbox?: 'mxc' | 'elevated';
  /**
   * Gives the roles that edit `xdev-run <id>`: an allowed command by id, printing the failures and a summary, with the
   * full log in a read-only folder (xdevAi.squad.filterTestOutput).
   */
  filterOutput?: boolean;
}

/**
 * The worker settings the Squad view displays. Everything else stays in the extension host: MCP server
 * definitions can hold tokens in `env` or `headers`, and `env`/`denyRead` describe the project's .env files.
 */
export function workerSummary(settings: WorkerSettings): Pick<WorkerSettings, 'budgetUsd' | 'allowedCommands'> {
  return { budgetUsd: settings.budgetUsd, allowedCommands: [...settings.allowedCommands] };
}

export type ActivityKind ='read' | 'search' | 'edit' | 'run' | 'tool' | 'denied' | 'failed';

export interface WorkerActivity {
  kind: ActivityKind;
  text: string;
  /** On a failed command: it did not run, because Git Bash could not start (`shellCrashed`). */
  shell?: true;
}

export interface WorkerRequest {
  executable: string;
  profile: TerminalProfile;
  cwd: string;
  role: Role;
  mode: WorkerMode;
  prompt: string;
  system: string;
  settings: WorkerSettings;
  signal?: AbortSignal;
  /** A Claude Code session to continue (`--resume`); it must belong to `profile` and `cwd`. */
  resume?: string;
  /** Keep the session of a plan, ask, or gate run so a later run can resume it. Work runs always keep theirs. */
  persist?: boolean;
  /**
   * Folders outside `cwd` the worker may read, such as the main checkout its worktree links to. It edits none of
   * them: each is passed on with rules that say so (`readOnlyRules`), except one whose path no rule can express.
   */
  readDirs?: readonly string[];
  /** The folder of every account. No worker reads another account's folder, or the sign-in files of its own. */
  accounts?: readonly string[];
  /** Called for each tool the worker uses, while it runs. */
  onActivity?: (activity: WorkerActivity) => void;
  /** xdevAi.squad.stablePrompt of a run step: 'prompt+flag' adds `excludeDynamicFlag` when the CLI lists it. */
  stablePrompt?: StablePromptMode;
  /** Called with a line the person should read, such as why a flag was left out. */
  onNotice?: (text: string) => void;
}

export type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export const summaryLimit = 2_000;
/** A Review step's findings are the point of the step, so its summary keeps more than the others'. */
export const summaryLimitFor = (role?: Role): number => role === 'Review' ? 6_000 : summaryLimit;
export const memoryNoteLimit = 300;
const outputLimit = 4_000_000;
/** How long a stopped CLI gets to end before its run is reported as stopped anyway. */
const stopGraceMs = 5_000;
/** How long a CLI that has given its whole answer gets to exit by itself. */
const exitGraceMs = 10_000;

const reportSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: workerStatuses },
    summary: { type: 'string', description: 'What you did or found, for the Lead. Short.' },
    question: { type: 'string', description: 'Only with status "blocked": the one question whose answer lets you continue. The answer comes back into this session.' },
    files_changed: { type: 'array', items: { type: 'string' } },
    tests: { type: 'string', description: 'Commands run and their outcome, or empty.' },
    commit_message: {
      type: 'string',
      description: 'Only when you changed files: the commit message for your change. Follow commit_convention when the task gives one, else the convention in CLAUDE.md, CONTRIBUTING or "git log". A subject line of at most 72 characters, a blank line, then a body when the change needs one. No trailers such as Co-Authored-By: Squad adds them.'
    },
    memory: {
      type: 'array', maxItems: 5, items: { type: 'string' },
      description: 'Durable facts teammates need later (conventions, decisions, pitfalls). Empty if none.'
    },
    artifacts: {
      type: 'array', maxItems: 3,
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'A short title. Saving under an existing name replaces that artifact.' },
          kind: { type: 'string', enum: ['markdown', 'html', 'text', 'json'] },
          description: { type: 'string', description: 'One line on what it is.' },
          content: { type: 'string', description: 'The full document.' },
          link: { type: 'string', description: 'The claude.ai address when you also published it there.' }
        },
        required: ['name', 'content']
      },
      description: 'Documents teammates under other accounts should read later: a design, a report, a spec. Not code that is already in the worktree. Omit when there are none.'
    }
  },
  required: ['status', 'summary', 'files_changed', 'tests', 'memory']
} as const;

const planSchema = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'A short summary of the plan for the user, at most 80 words, without labels or disclaimers.' },
    parallel: { type: 'boolean', description: 'True only when every task is an independent piece of work: each then runs in its own worktree and branch, at the same time.' },
    tasks: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          role: { type: 'string' },
          brief: { type: 'string' },
          repo: { type: 'string', description: 'The repository from "repositories" this task works in. Empty when there is only one.' },
          model: { type: 'string', description: 'Optional, for Claude Code workers: "haiku" for simple mechanical work, "sonnet" for most coding, "opus" for the hardest tasks. Omit to use the configured default.' },
          effort: { type: 'string', enum: [...workerEfforts], description: 'Optional: how much the worker thinks. "low" for simple mechanical work, "medium" for most coding, "high" only for hard problems. Omit to use the configured default.' }
        },
        required: ['role', 'brief']
      }
    }
  },
  required: ['reply', 'tasks']
} as const;

const gateSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['pass', 'changes'] },
    reason: { type: 'string', description: 'Short reason. For changes, what is missing or wrong.' }
  },
  required: ['verdict', 'reason']
} as const;

/** The shape of the answer a run must give: a plan, a verdict, or a worker's report. */
export function workerSchema(mode: WorkerMode): object {
  return mode === 'plan' ? planSchema : mode === 'gate' ? gateSchema : reportSchema;
}

const readTools = ['Read', 'Glob', 'Grep'];
/** Lets Edit and Write change files in the working directory only. A bare "Edit" would allow any path on the machine. */
const editHere = 'Edit(./**)';
/** Files in an account's folder that hold its sign-in. */
export const signInFiles = ['.credentials.json', '.claude.json', 'auth.json', 'oauth_creds.json'];
const gitRead = ['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'];
const codegraphRead = ['Bash(codegraph explore:*)', 'Bash(codegraph node:*)', 'Bash(codegraph query:*)'];

/** Whether a run may change files in its working directory: Implement and Tests at work. Every other run only reads. */
export const editsFiles = (role: Role, mode: WorkerMode): boolean => mode === 'work' && (role === 'Implement' || role === 'Tests');

/**
 * Tools each role may use. Built-in tools outside `tools` are not loaded at all, which keeps
 * tool schemas out of the context. In print mode Claude Code denies anything not allowed
 * instead of prompting, and reports the denial in the result.
 *
 * Read, Glob and Grep are loaded but not in `allowed`: Claude Code then lets them read the working directory
 * and the folders added with `--add-dir`, and denies every other path. Allowing them by name would open the
 * whole machine, including the sign-in files of the other accounts.
 */
export function workerTools(
  role: Role, mode: WorkerMode, allowedCommands: readonly string[], codegraph = false, filterOutput = false
): { tools: string[]; allowed: string[] } {
  const reads = [...gitRead, ...(codegraph ? codegraphRead : [])];
  // Lead plans and answers questions with read-only access, so it can check files instead of guessing.
  if (!editsFiles(role, mode)) return { tools: [...readTools, 'Bash'], allowed: reads };
  // "*" lets Implement and Tests run any shell command without asking.
  // Claude Code checks each part of `cd api && uv run pytest` on its own and lets `cd` into a folder of the working
  // directory pass, so a command for a folder is allowed by the rule for the command itself.
  const commands = allowedCommands.includes('*') ? ['Bash'] : [...new Set(allowedCommands.map(command => `Bash(${splitCommand(command).command}:*)`))];
  // xdev-run takes only the id of an allowed command and plain arguments, so it runs nothing the list does not allow.
  // It is not an entry of the list: the list stays the one place that says what may run.
  const runner = filterOutput && commandTable(allowedCommands).length ? [xdevRunRule] : [];
  return {
    tools: [...readTools, 'Edit', 'Write', 'Bash'],
    allowed: [...reads, editHere, ...commands, ...runner]
  };
}

/** The rule that lets a worker run `xdev-run <id>`. */
export const xdevRunRule = 'Bash(xdev-run:*)';

/** The wrapper behind the shim: media/ beside dist/. */
export const xdevRunScript = join(__dirname, '..', 'media', 'xdev-run.cjs');

/**
 * Prepares xdev-run in a run's private folder, in this order: the `logs` folder, the rules file (only the user may
 * read it), then the shims: an extensionless `#!/bin/sh` script for Git Bash and other shells, and a `.cmd` for cmd and
 * PowerShell. Puts nothing on PATH: the caller puts `folder` first. Returns the folder of the logs.
 */
export function writeTestRunner(folder: string, root: string, table: readonly RunEntry[], wrapper: string = xdevRunScript): string {
  const logs = join(folder, 'logs');
  mkdirSync(logs, { mode: 0o700 });
  const rules = join(folder, 'xdev-run.json');
  writeFileSync(rules, JSON.stringify(runRules(root, logs, table)), { mode: 0o600 });
  const scripts = shimScripts(wrapper, rules);
  writeFileSync(join(folder, 'xdev-run'), scripts.sh, { mode: 0o700 });
  if (scripts.cmd) writeFileSync(join(folder, 'xdev-run.cmd'), scripts.cmd, { mode: 0o700 });
  return logs;
}

/**
 * Rules that keep a worker out of account folders: all of another account's folder, and the sign-in files of its
 * own, which Claude Code itself reads without the worker's tools.
 */
export function accountDenyRules(accounts: readonly string[], own?: string, platform: NodeJS.Platform = process.platform): string[] {
  const key = (path: string) => rulePath(path, platform).replace(/\/+$/, '');
  const mine = own ? key(own) : undefined;
  return [...new Set(accounts.map(key))]
    // A rule cannot hold a comma or a parenthesis; such a folder is still outside every folder the worker may read.
    .filter(path => !/[,()]/.test(path))
    .flatMap(path => path === mine ? signInFiles.map(file => `Read(${path}/${file})`) : [`Read(${path}/**)`]);
}

/**
 * The read-only git commands print what they find. None may write it to a file instead: the file could be anywhere,
 * and the roles that edit nothing run these commands too.
 */
const gitPrintsOnly = 'Bash(git *--output*)';

/** What the path of a rule may not hold: a comma ends the rule, a parenthesis ends its path, and the others are read as a pattern. */
const notInRule = /[,()*?[\]\\]/;

/**
 * How a command may write the path of a folder: as it is, and on Windows also with the other slash, the other case
 * of the drive letter, and the way Git Bash names a drive.
 */
function written(dir: string, platform: NodeJS.Platform): string[] {
  const plain = dir.replace(/[\\/]+$/, '');
  if (platform !== 'win32') return [plain];
  const drives = (path: string) => [path, path.replace(/^[A-Za-z](?=:)/, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase())];
  const forward = plain.replace(/\\/g, '/');
  return [...new Set([...drives(forward), rulePath(plain, platform).slice(1), ...drives(forward.replace(/\//g, '\\'))])];
}

/** A folder as a rule names it, without a slash at the end. */
const ruleFolder = (path: string, platform: NodeJS.Platform) => rulePath(path, platform).replace(/\/+$/, '');

/** One text for a folder however its path is written: Windows ignores case and takes either slash. */
const folderKey = (path: string, platform: NodeJS.Platform) => platform === 'win32' ? ruleFolder(path, platform).toLowerCase() : ruleFolder(path, platform);

/** Whether two paths name one folder. */
export const sameFolder = (a: string, b: string, platform: NodeJS.Platform = process.platform): boolean => folderKey(a, platform) === folderKey(b, platform);

/**
 * Why no rule can close a folder to a worker's edits; nothing when the rules of `readOnlyRules` close it.
 * 'path': the path holds a character a rule cannot express. 'holds-work': the folder is, or holds, `editsIn`, the
 * working directory of a worker that changes files there, so the rule would stop the worker's own edits. A worker
 * that only reads has no `editsIn`.
 */
export function cannotClose(dir: string, editsIn?: string, platform: NodeJS.Platform = process.platform): 'path' | 'holds-work' | undefined {
  const path = ruleFolder(dir, platform);
  if (!path.replace(/^\/+/, '') || notInRule.test(path)) return 'path';
  if (!editsIn) return undefined;
  const [here, folder] = [folderKey(editsIn, platform), folderKey(dir, platform)];
  return here === folder || here.startsWith(`${folder}/`) ? 'holds-work' : undefined;
}

/**
 * Rules that keep a worker from changing the folders it may read besides its working directory: no tool edits a
 * file there (an Edit rule covers every built-in tool that changes files), and none of its commands starts there.
 * A folder that `cannotClose` names gets no rule and stays as it was before these rules: whoever must not hand a
 * worker a folder it could change, as Squad must not for the knowledge repository, asks `cannotClose` first.
 *
 * These rules bind the worker's tools and the commands it writes. A program that an allowed command starts is not
 * bound by them, which is why Squad also compares the knowledge repository before and after a run.
 */
export function readOnlyRules(dirs: readonly string[], editsIn?: string, platform: NodeJS.Platform = process.platform): string[] {
  return [...new Set(dirs)].filter(dir => !cannotClose(dir, editsIn, platform))
    .flatMap(dir => [`Edit(${ruleFolder(dir, platform)}/**)`, ...written(dir, platform).map(text => `Bash(cd *${text}*)`)]);
}

/** A Claude Code model alias (haiku, sonnet, opus) or model id for one task, or nothing when the text is not one. */
export function workerModel(input: unknown): string | undefined {
  const model = typeof input === 'string' ? input.trim() : '';
  return /^[\w.:[\]-]{1,80}$/.test(model) ? model : undefined;
}

/** The effort a task asks for, or nothing when the text is not a level. */
export function workerEffort(input: unknown): WorkerEffort | undefined {
  const effort = typeof input === 'string' ? input.trim().toLowerCase() : '';
  return workerEfforts.find(level => level === effort);
}

const plainCommand = /^[\w./@:+=-]+(?: [\w./@:+=-]+)*$/;
/** A command that runs in a folder of the repository: `cd api && python -m uv run pytest`. */
const folderCommand = /^cd (\S+) && (.+)$/;

/** A folder inside the repository, written with forward slashes: api, packages/web. */
function validFolder(folder: string): boolean {
  return /^[\w.@+-]+(?:\/[\w.@+-]+)*$/.test(folder) && !folder.split('/').some(part => part === '..' || part === '.');
}

/**
 * Why an entry of an allowed-commands setting cannot be used, or nothing when it can. An entry is a command prefix
 * such as `npm test`, `{ "cwd": "api", "command": "uv run pytest" }`, or the same as `cd api && uv run pytest`.
 */
export function commandProblem(entry: unknown): string | undefined {
  if (entry === '*') return undefined;
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const { cwd, command, ...rest } = entry as Record<string, unknown>;
    if (Object.keys(rest).length) return `Unknown field ${Object.keys(rest)[0]}: an entry has "command" and optionally "cwd".`;
    if (typeof command !== 'string' || !command.trim()) return 'The entry has no "command".';
    if (cwd !== undefined && typeof cwd !== 'string') return '"cwd" must be a folder name such as "api".';
    const folder = typeof cwd === 'string' ? cwd.trim().replace(/\/+$/, '') : '';
    return folder && folder !== '.' ? commandProblem(`cd ${folder} && ${command.trim()}`) : commandProblem(command.trim());
  }
  if (typeof entry !== 'string') return 'Not a command: write it as text, or as { "cwd": "api", "command": "..." }.';
  if (!entry.trim()) return 'The command is empty.';
  if (entry.length > 160) return 'The command is longer than 160 characters.';
  const folder = folderCommand.exec(entry);
  if (folder) {
    if (!validFolder(folder[1])) return `"${folder[1]}" is not a folder inside the repository: use a relative path with forward slashes and no "..".`;
    if (folderCommand.test(folder[2])) return 'Only one "cd FOLDER &&" can start a command.';
    if (folder[2] === '*') return '"*" allows every command everywhere; it cannot be limited to a folder.';
    return commandProblem(folder[2]);
  }
  if (/^& |\$env:|\$\(|^\$/.test(entry)) return 'PowerShell syntax: workers run commands in bash. Write the program and its arguments, such as python -m uv run pytest.';
  if (/^cd( |$)/.test(entry) || /&&|\|\||[;|&<>]/.test(entry)) {
    return 'Pipes, redirects, and chained commands are not allowed. For a command in a folder, write { "cwd": "api", "command": "..." } or "cd api && ...".';
  }
  if (/\\/.test(entry)) return 'Use forward slashes in paths.';
  if (/["'`]/.test(entry)) return 'Quotes are not allowed: write a path without spaces, or put the program on PATH.';
  if (!plainCommand.test(entry)) return 'Only letters, digits, spaces between words, and . / @ : + = - are allowed.';
  return undefined;
}

/** The text of a usable allowed-commands entry: an object becomes `cd FOLDER && COMMAND`. */
export function commandText(entry: unknown): string | undefined {
  if (commandProblem(entry)) return undefined;
  if (typeof entry === 'string') return entry;
  const { cwd, command } = entry as { cwd?: string; command: string };
  const folder = (cwd ?? '').trim().replace(/\/+$/, '');
  return folder && folder !== '.' ? `cd ${folder} && ${command.trim()}` : command.trim();
}

/** The folder a command runs in, relative to the repository, and the command itself. */
export function splitCommand(command: string): { cwd?: string; command: string } {
  const folder = folderCommand.exec(command);
  return folder ? { cwd: folder[1], command: folder[2] } : { command };
}

/** An entry of an allowed-commands setting that workers do not get. */
export interface DroppedCommand {
  entry: string;
  reason: string;
  /** The setting it is in, such as workerAllowedCommands. */
  setting?: string;
}

/** The usable commands of an allowed-commands setting, and each entry that was left out with the reason. */
export function readCommands(entries: unknown): { commands: string[]; dropped: DroppedCommand[] } {
  const list = Array.isArray(entries) ? entries : [];
  const commands: string[] = [];
  const dropped: DroppedCommand[] = [];
  for (const entry of list) {
    const text = commandText(entry);
    if (text !== undefined) commands.push(text);
    else dropped.push({ entry: (typeof entry === 'string' ? entry : JSON.stringify(entry) ?? String(entry)).slice(0, 200), reason: commandProblem(entry)! });
  }
  return { commands: [...new Set(commands)], dropped };
}

export function validCommand(command: unknown): command is string {
  return typeof command === 'string' && !commandProblem(command);
}

/** The MCP servers a run starts: none for AI gates, which judge the work only from what they are given. */
export function runMcp(mode: WorkerMode, settings: WorkerSettings): WorkerMcp | undefined {
  return mode !== 'gate' && settings.mcp && Object.keys(settings.mcp.servers).length ? settings.mcp : undefined;
}

/** Files a run reads at start: the system text, and the MCP servers when the run has any. */
export interface WorkerFiles {
  system: string;
  mcp?: string;
  /** The folder of xdev-run's logs, when the run has xdev-run: the worker may read it and not change it. */
  logs?: string;
}

/**
 * Claude Code arguments for one run. The prompt is not among them: it is written to the CLI's standard input, and
 * the system text is read from `files.system`, so neither is ever parsed by a shell. `--strict-mcp-config` always
 * applies, so the user's and the project's own MCP servers are not loaded; only the servers in `files.mcp` start,
 * and only their listed tools are allowed.
 *
 * Every role gets the deny rules: the .env files and the account folders it may not read, the folders of `readDirs`
 * it may read and not change, and git's option to write to a file. Every folder of `readDirs` is passed on, as
 * before these rules; one that no rule can close (`cannotClose`) has none, so a caller that must keep a folder
 * unchanged does not list it then. `cwd` tells which folder a rule must not close for a role that edits files.
 *
 * `supported` lists the flags the CLI is known to accept (`supportsFlag`): `excludeDynamicFlag` is added only for
 * `stablePrompt` 'prompt+flag' and only when listed, because a flag the CLI does not know would make it exit.
 */
export function workerArguments(
  request: Omit<WorkerRequest, 'executable' | 'profile' | 'cwd' | 'signal'> & { profile?: Pick<TerminalProfile, 'configDir'>; cwd?: string }, files: WorkerFiles,
  supported: readonly string[] = []
): string[] {
  const { role, mode, settings, resume, persist } = request;
  // The log folder comes after the readDirs, with the same rules: read, never edited, never a folder to cd into.
  const reads = [...request.readDirs ?? [], ...(files.logs ? [files.logs] : [])];
  const denied = [
    ...envDenyRules(settings.denyRead ?? []), ...accountDenyRules(request.accounts ?? [], request.profile?.configDir),
    ...readOnlyRules(reads, editsFiles(role, mode) ? request.cwd : undefined), gitPrintsOnly
  ];
  const { tools, allowed } = workerTools(role, mode, settings.allowedCommands.filter(validCommand), settings.codegraph, settings.filterOutput);
  const mcp = files.mcp ? runMcp(mode, settings) : undefined;
  if (mcp) allowed.push(...mcp.allowed);
  const args = [
    '-p',
    '--output-format', 'stream-json', '--verbose',
    '--json-schema', JSON.stringify(workerSchema(mode)),
    '--append-system-prompt-file', files.system,
    '--tools', tools.join(','),
    '--permission-mode', 'default',
    '--strict-mcp-config'
  ];
  if (mcp) args.push('--mcp-config', files.mcp!);
  if (allowed.length) args.push('--allowedTools', allowed.join(','));
  for (const dir of reads) args.push('--add-dir', dir);
  args.push('--disallowedTools', denied.join(','));
  if (settings.budgetUsd > 0) args.push('--max-budget-usd', String(settings.budgetUsd));
  if (settings.model) args.push('--model', settings.model);
  if (workerEffort(settings.effort)) args.push('--effort', workerEffort(settings.effort)!);
  if (request.stablePrompt === 'prompt+flag' && supported.includes(excludeDynamicFlag)) args.push(excludeDynamicFlag);
  if (resume) args.push('--resume', resume);
  if (mode !== 'work' && !persist) args.push('--no-session-persistence');
  return args;
}

/** Moves Claude Code's own working-directory, environment and git-status sections out of its system prompt ([Unverified]; see supportsFlag). */
export const excludeDynamicFlag = '--exclude-dynamic-system-prompt-sections';

/** What `<executable> --help` prints. Rejects when it cannot run. `signal` aborts when the answer is no longer waited for: end the program. */
export type HelpText = (executable: string, signal: AbortSignal) => Promise<string>;

/** How long a help is waited for, and how soon after a failed ask the next one may start; `now` is the clock. */
export interface HelpLimits { timeoutMs: number; retryMs: number; now: () => number }
const helpLimits: HelpLimits = { timeoutMs: 5_000, retryMs: 60_000, now: Date.now };

const helpOf: HelpText = (executable, signal) => new Promise((resolve, reject) => {
  const start = launch(executable, ['--help']);
  const child = execFile(start.command, start.args, { timeout: helpLimits.timeoutMs, signal, windowsHide: true, maxBuffer: 1_000_000, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout));
  // cmd.exe is what a .cmd install starts; killing it leaves the program it started, so the tree goes.
  signal.addEventListener('abort', () => {
    if (process.platform === 'win32' && child.pid) spawnProcess('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
  }, { once: true });
});

/** The help of each executable once it gave one, and the time of its last failed ask. A failure is not kept as an answer. */
const helps = new Map<string, { text?: string; failedAt?: number; pending?: Promise<string | undefined> }>();

/** One ask of `<executable> --help`, bounded at `limits.timeoutMs` whatever the program's pipes do; undefined when it could not be read. */
async function askHelp(executable: string, help: HelpText, limits: HelpLimits): Promise<string | undefined> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const text = await Promise.race([
      Promise.resolve().then(() => help(executable, stop.signal)),
      new Promise<undefined>(resolve => { timer = setTimeout(() => { stop.abort(); resolve(undefined); }, limits.timeoutMs); })
    ]);
    return typeof text === 'string' && text ? text : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the CLI at `executable` lists `flag` in its `--help`: true or false once the help was read, undefined when it
 * could not be (an error, an empty help, no answer within `limits.timeoutMs`). A help that was read is kept for the life
 * of the process, whether or not it lists the flag; a failure is not kept, and the help is asked again after
 * `limits.retryMs` at the earliest. `help` stands in for the CLI in tests.
 */
export async function flagAnswer(executable: string, flag: string, help: HelpText = helpOf, limits: Partial<HelpLimits> = {}): Promise<boolean | undefined> {
  const bounds = { ...helpLimits, ...limits };
  let entry = helps.get(executable);
  if (!entry) helps.set(executable, entry = {});
  if (entry.text === undefined) {
    if (!entry.pending && (entry.failedAt === undefined || bounds.now() - entry.failedAt >= bounds.retryMs)) {
      const own = entry;
      own.pending = askHelp(executable, help, bounds).then(text => {
        if (text !== undefined) own.text = text;
        else own.failedAt = bounds.now();
        return text;
      }).finally(() => { own.pending = undefined; });
    }
    await entry.pending;
  }
  return entry.text === undefined ? undefined : new RegExp(`(?<![\\w-])${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(entry.text);
}

/** `flagAnswer` as a yes or no: only a true answer is a yes, so a flag is never passed on without one. */
export async function supportsFlag(executable: string, flag: string, help: HelpText = helpOf, limits: Partial<HelpLimits> = {}): Promise<boolean> {
  return (await flagAnswer(executable, flag, help, limits)) === true;
}

/** Answers whether the CLI at `executable` accepts `flag`: undefined when that could not be told; `flagAnswer` by default. */
export type FlagCheck = (executable: string, flag: string) => Promise<boolean | undefined>;

/** The characters `launch` refuses to hand a `.cmd` install, because cmd.exe would read them. */
export const cmdRefuses = /[%&|<>^\r\n]/;

/**
 * How to start the CLI. On Windows a `.cmd` install only runs through cmd.exe, which reads the whole command line
 * again: `&`, `|`, `<`, `>` and `^` start or redirect commands, `%NAME%` expands, and a line break ends the command.
 * An argument holding any of them is refused rather than handed to cmd.exe.
 */
export function launch(
  executable: string, args: readonly string[], platform: NodeJS.Platform = process.platform, comSpec: string | undefined = process.env.ComSpec,
  product: { name: string; setting: string } = { name: 'Claude Code', setting: 'xdevAi.claudeExecutable' }
): { command: string; args: string[] } {
  // A .bat runs through cmd.exe as a .cmd does (gradlew.bat, for an allowed command run by xdev-run).
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(executable)) return { command: executable, args: [...args] };
  const unsafe = [executable, ...args].find(value => cmdRefuses.test(value));
  if (unsafe !== undefined) {
    throw new Error(`${product.name} is installed as a .cmd script or a .bat script, and Windows cannot pass this value to it safely: ${unsafe.slice(0, 80)}. `
      + `Set ${product.setting} to the .exe instead.`);
  }
  // Without "call", cmd.exe drops the first and the last quote of the line when the script's path is quoted,
  // which it is when the path holds a space, and then looks for a program named by the text up to that space.
  return { command: comSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', 'call', executable, ...args] };
}

/**
 * Arguments for an interactive Claude Code terminal that works on one step. The system text is read from
 * `systemFile`. Through cmd.exe (`script`) the task cannot be an argument either, so it joins the file and a
 * fixed sentence starts the session. Returns the arguments and the text to write to `systemFile`.
 *
 * `readDirs` are folders the session may read and not change, with the rules a headless worker gets (`readOnlyRules`
 * and `gitPrintsOnly`). The person can have any role edit, so the rules leave `cwd` open. A folder no rule can close
 * (`cannotClose`) is left out: the session does not get it. In the terminal the person approves commands, and may have
 * allowed some for good, so no command may name such a folder at all: the session reads it with its read tools. With
 * such a folder the permission mode is `default`, whatever the person's settings choose, so that no mode approves
 * commands or edits there without asking. `--add-dir` and `--disallowedTools` take several values each, so they come
 * after the option that takes one and before the option that ends with the task.
 */
export function terminalArguments(
  step: { system: string; prompt: string; cwd?: string; readDirs?: readonly string[] }, systemFile: string, script: boolean
): { args: string[]; system: string } {
  const read = terminalReads(step.readDirs ?? [], step.cwd);
  return script
    ? { args: [...read, '--append-system-prompt-file', systemFile, 'Start the task described in your instructions.'], system: `${step.system}\n\nYour task:\n${step.prompt}` }
    : { args: [...read, '--append-system-prompt-file', systemFile, step.prompt], system: step.system };
}

/**
 * What lets an interactive Claude Code session read `readDirs` and change nothing there: the permission mode, `--add-dir`
 * and the rules, as `terminalArguments` describes. `closedDirs` get the permission mode and the rules without
 * `--add-dir`: folders the session is not given but may know of. Empty when no folder can be closed. Both options that
 * take several values are last, so the next option ends them.
 */
export function terminalReads(readDirs: readonly string[], cwd: string | undefined, closedDirs: readonly string[] = []): string[] {
  const dirs = [...new Set(readDirs)].filter(dir => !cannotClose(dir, cwd));
  const closed = [...new Set([...dirs, ...closedDirs])].filter(dir => !cannotClose(dir, cwd));
  const named = closed.flatMap(dir => written(dir, process.platform).map(text => `Bash(*${text}*)`));
  const rules = [...readOnlyRules(closed, cwd), ...named, gitPrintsOnly];
  return closed.length ? ['--permission-mode', 'default', ...dirs.flatMap(dir => ['--add-dir', dir]), '--disallowedTools', rules.join(',')] : [];
}

/**
 * Arguments that resume a worker's Claude Code session in an interactive terminal, with `readDirs` to read and
 * `closedDirs` closed as a step continued in a terminal gets them (`terminalReads`). No instructions are passed: Claude
 * Code sends again the ones the session started with, and takes no new ones on a resume. Nothing follows the rules, so
 * no task is read as one of them.
 */
export function resumeArguments(sessionId: string, readDirs: readonly string[], cwd: string, closedDirs: readonly string[] = []): string[] {
  return ['--resume', sessionId, ...terminalReads(readDirs, cwd, closedDirs)];
}

/** The environment of a worker; `firstOnPath`, a run's folder with the xdev-run shim, comes before every folder of PATH. */
export function workerEnvironment(
  profile: TerminalProfile, base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, firstOnPath?: string
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  if (firstOnPath) {
    const key = Object.keys(env).find(name => platform === 'win32' ? name.toUpperCase() === 'PATH' : name === 'PATH') ?? 'PATH';
    env[key] = env[key] ? `${firstOnPath}${platform === 'win32' ? ';' : ':'}${env[key]}` : firstOnPath;
  }
  // Windows reads a name without regard to case, so "anthropic_base_url" is the same variable as "ANTHROPIC_BASE_URL"; elsewhere it is another one.
  const drop = (name: string) => {
    for (const key of Object.keys(env)) if (platform === 'win32' ? key.toUpperCase() === name.toUpperCase() : key === name) delete env[key];
  };
  for (const [key, value] of Object.entries(terminalProfileEnv(profile))) {
    drop(key);
    if (value !== null) env[key] = value;
  }
  drop('CLAUDECODE');
  drop('CLAUDE_CODE_ENTRYPOINT');
  return env;
}

function strings(value: unknown, limit: number, count: number): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      .slice(0, count).map(item => item.trim().slice(0, limit))
    : [];
}

interface ResultMessage {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  session_id?: unknown;
  total_cost_usd?: unknown;
  num_turns?: unknown;
  permission_denials?: unknown;
  /** Written for a Codex run, which reports the tokens of its session so far and no cost. */
  tokens?: unknown;
  /** Written by Claude Code: the tokens of this run alone, by kind. */
  usage?: unknown;
}

const tokenCount = (message: ResultMessage) => typeof message.tokens === 'number' && message.tokens > 0 ? Math.round(message.tokens) : 0;

/**
 * The tokens of one Claude Code run: what the model read, with what it read from and wrote to the prompt cache,
 * and what it wrote. Unlike `tokens`, this is not a session's total, so nothing is taken off for a resumed session.
 */
function tokenUsage(message: ResultMessage): { usage?: TokenCounts; usedTokens?: number } {
  const source = message.usage && typeof message.usage === 'object' ? message.usage as Record<string, unknown> : {};
  const names = { input: 'input_tokens', cacheCreation: 'cache_creation_input_tokens', cacheRead: 'cache_read_input_tokens', output: 'output_tokens' } as const;
  const counts = { ...noCounts };
  let valid = true;
  for (const [key, name] of Object.entries(names) as [keyof TokenCounts, string][]) {
    const count = source[name];
    if (count === undefined) continue;
    // A count that is not a count is read as 0 for the sum, as before, and leaves the split out.
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) counts[key] = Math.round(count);
    else valid = false;
  }
  const sum = totalOf(counts);
  return sum > 0 ? { ...(valid ? { usage: counts } : {}), usedTokens: sum } : {};
}

const activityText = 160;

export function shortPath(value: unknown, cwd: string): string {
  if (typeof value !== 'string') return '';
  const path = isAbsolute(value) ? relative(cwd, value) : value;
  // Shown with forward slashes on every platform.
  return (path.startsWith('..') ? value : path.split(sep).join('/') || '.').slice(-activityText);
}

/** Describes one tool call from the stream for the live activity feed. */
export function describeTool(name: unknown, input: unknown, cwd: string): WorkerActivity | undefined {
  if (typeof name !== 'string' || name === 'StructuredOutput') return undefined;
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (name) {
    case 'Read': return { kind: 'read', text: shortPath(args.file_path, cwd) };
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit':
      return { kind: 'edit', text: shortPath(args.file_path ?? args.notebook_path, cwd) };
    case 'Glob': case 'Grep': {
      const pattern = typeof args.pattern === 'string' ? args.pattern : '';
      const where = typeof args.path === 'string' ? ` in ${shortPath(args.path, cwd)}` : '';
      return { kind: 'search', text: `${pattern}${where}`.slice(0, activityText) };
    }
    case 'Bash': {
      const command = typeof args.command === 'string' ? args.command.replace(/\s+/g, ' ').trim() : '';
      return { kind: 'run', text: command.slice(0, activityText) };
    }
    default: {
      const mcp = /^mcp__([^_].*?)__(.+)$/.exec(name);
      return { kind: 'tool', text: (mcp ? `${mcp[1]} · ${mcp[2]}` : name).slice(0, 80) };
    }
  }
}

/**
 * Reads tool calls from one stream-json event. `calls` remembers each call by id so a tool result that
 * failed or was denied can be reported against the call it belongs to.
 */
export function streamActivities(event: unknown, cwd: string, calls = new Map<string, WorkerActivity>()): WorkerActivity[] {
  const message = event as { type?: unknown; message?: { content?: unknown } };
  if (!Array.isArray(message?.message?.content)) return [];
  if (message.type === 'assistant') {
    return message.message.content.flatMap(block => {
      const item = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
      const activity = item?.type === 'tool_use' ? describeTool(item.name, item.input, cwd) : undefined;
      if (activity && typeof item.id === 'string') calls.set(item.id, activity);
      return activity ? [activity] : [];
    });
  }
  if (message.type !== 'user') return [];
  return message.message.content.flatMap(block => {
    const item = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown };
    if (item?.type !== 'tool_result' || item.is_error !== true || typeof item.tool_use_id !== 'string') return [];
    const call = calls.get(item.tool_use_id);
    if (!call) return [];
    const detail = typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? '');
    const denied = /permission|not allowed|denied|haven't granted|requires approval/i.test(detail);
    // Only a command starts Git Bash; a file or a search result that quotes the text is not this fault.
    const shell = !denied && call.kind === 'run' && shellCrashed(detail);
    return [{ kind: denied ? 'denied' : 'failed', text: call.text, ...(shell ? { shell: true } : {}) } satisfies WorkerActivity];
  });
}

/**
 * One line for a step some of whose commands did not run because Git Bash could not start; '' when none.
 * `commands` is how many commands the worker tried.
 */
export function shellProblem(crashed: number | undefined, commands: number): string {
  if (!crashed || crashed < 0) return '';
  const tried = Math.max(commands, crashed);
  return `Git Bash could not start for ${crashed} of the worker's ${tried} command${tried === 1 ? '' : 's'}, so ${crashed === 1 ? 'it' : 'they'} did not run.`;
}

function readResult(stdout: string): ResultMessage {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    throw new WorkerError('error', 'Claude Code did not return a JSON result. Update Claude Code and try again.');
  }
  if (!value || typeof value !== 'object' || (value as ResultMessage).type !== 'result') {
    throw new WorkerError('error', 'Claude Code returned an unexpected result.');
  }
  return value as ResultMessage;
}

/** The session and the cost of a run, from its result message. */
function attemptFacts(message: ResultMessage): AttemptFacts {
  return {
    ...(typeof message.session_id === 'string' && message.session_id ? { sessionId: message.session_id } : {}),
    ...(typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0 ? { costUsd: message.total_cost_usd } : {}),
    ...(tokenCount(message) ? { tokens: tokenCount(message) } : {}),
    ...tokenUsage(message)
  };
}

function failure(message: ResultMessage): WorkerError | undefined {
  const facts = attemptFacts(message);
  if (message.subtype === 'error_max_budget_usd') return new WorkerError('budget', 'The worker reached its budget limit. Raise xdevAi.squad.workerBudgetUsd or narrow the task.', facts);
  if (message.subtype === 'error_max_turns') return new WorkerError('turns', 'The worker reached its turn limit before finishing.', facts);
  if (message.is_error || message.subtype !== 'success') {
    const detail = typeof message.result === 'string' && message.result.trim() ? message.result.trim().slice(0, 300) : message.subtype;
    const text = `Claude Code stopped: ${detail ?? 'unknown error'}.`;
    return new WorkerError(limitReached(text) ? 'limit' : 'error', text, facts);
  }
  return undefined;
}

function deniedTools(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap(item => {
    const name = (item as { tool_name?: unknown })?.tool_name;
    const command = (item as { tool_input?: { command?: unknown } })?.tool_input?.command;
    if (typeof name !== 'string') return [];
    return [typeof command === 'string' ? `${name}: ${command.slice(0, 80)}` : name];
  }))].slice(0, 10);
}

/**
 * A commit message as a worker wrote it: control characters other than line breaks and tabs are removed, lines lose
 * trailing spaces, the subject is at most 100 characters and the whole message at most 4000. Undefined when the
 * subject is empty.
 */
export function cleanCommitMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lines = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .split('\n').map(line => line.trimEnd());
  while (lines.length && !lines[0].trim()) lines.shift();
  const subject = (lines.shift() ?? '').trim().slice(0, 100);
  if (!subject) return undefined;
  const body = lines.join('\n').trim();
  return (body ? `${subject}\n\n${body}` : subject).slice(0, 4_000).trimEnd();
}

const trailerLine = /^[A-Za-z][\w-]*: \S/;

/** Trailers such as "Co-Authored-By: Name <mail>" put after a commit message, each once. */
export function withTrailers(message: string, trailers: readonly string[]): string {
  const text = message.trimEnd();
  const present = new Set(text.split('\n').map(line => line.trim().toLowerCase()));
  const added = [...new Set(trailers.map(line => line.trim()).filter(line => trailerLine.test(line)))]
    .filter(line => !present.has(line.toLowerCase()));
  if (!added.length) return text;
  const paragraphs = text.split(/\n\s*\n/);
  const endsInTrailers = paragraphs.length > 1 && paragraphs[paragraphs.length - 1].split('\n').every(line => trailerLine.test(line.trim()));
  return `${text}${endsInTrailers ? '\n' : '\n\n'}${added.join('\n')}`;
}

export function parseWorkerOutput(stdout: string, role?: Role): WorkerResult {
  const message = readResult(stdout);
  const error = failure(message);
  if (error) throw error;
  const report = (message.structured_output ?? {}) as Record<string, unknown>;
  const status = workerStatuses.find(candidate => candidate === report.status);
  const summary = typeof report.summary === 'string' ? report.summary.trim().slice(0, summaryLimitFor(role)) : '';
  if (!status || !summary) throw new WorkerError('error', 'The worker did not return a structured report.', attemptFacts(message));
  const question = status === 'blocked' && typeof report.question === 'string' ? report.question.trim().slice(0, 1_000) : '';
  const commitMessage = cleanCommitMessage(report.commit_message);
  return {
    status,
    summary,
    ...(question ? { question } : {}),
    filesChanged: strings(report.files_changed, 300, 100),
    tests: typeof report.tests === 'string' ? report.tests.trim().slice(0, 1_000) : '',
    ...(commitMessage ? { commitMessage } : {}),
    memory: strings(report.memory, memoryNoteLimit, 5),
    artifacts: Array.isArray(report.artifacts)
      ? report.artifacts.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item)).slice(0, 3) : [],
    sessionId: typeof message.session_id === 'string' ? message.session_id : undefined,
    costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0,
    tokens: tokenCount(message),
    ...tokenUsage(message),
    turns: typeof message.num_turns === 'number' ? message.num_turns : 0,
    denied: deniedTools(message.permission_denials)
  };
}

/** Lead ended well, and its answer is no plan. It cost what it cost. */
export class PlanUnreadable extends Error {
  constructor(message: string, readonly costUsd: number) { super(message); }
}

export function parsePlanOutput(stdout: string): PlanReport & { costUsd: number; tokens: number; usedTokens?: number; usage?: TokenCounts } {
  const message = readResult(stdout);
  const error = failure(message);
  if (error) throw error;
  const plan = (message.structured_output ?? {}) as Record<string, unknown>;
  if (typeof plan.reply !== 'string' || !Array.isArray(plan.tasks)) {
    throw new PlanUnreadable('Lead did not return a structured plan.', typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0);
  }
  return {
    reply: plan.reply,
    ...(plan.parallel === true ? { parallel: true } : {}),
    tasks: plan.tasks.map(task => ({
      role: typeof task?.role === 'string' ? task.role : '',
      brief: typeof task?.brief === 'string' ? task.brief : '',
      ...(typeof task?.repo === 'string' && task.repo.trim() ? { repo: task.repo.trim() } : {}),
      ...(workerModel(task?.model) ? { model: workerModel(task?.model) } : {}),
      ...(workerEffort(task?.effort) ? { effort: workerEffort(task?.effort) } : {})
    })),
    costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0,
    tokens: tokenCount(message),
    ...tokenUsage(message),
    ...(typeof message.session_id === 'string' ? { sessionId: message.session_id } : {})
  };
}

export function parseGateOutput(stdout: string): { verdict: 'pass' | 'changes'; reason: string; costUsd: number; tokens: number; usedTokens?: number; usage?: TokenCounts } {
  const message = readResult(stdout);
  const error = failure(message);
  if (error) throw error;
  const gate = (message.structured_output ?? {}) as Record<string, unknown>;
  if ((gate.verdict !== 'pass' && gate.verdict !== 'changes') || typeof gate.reason !== 'string') {
    throw new Error('The reviewer did not return a verdict.');
  }
  return {
    verdict: gate.verdict, reason: gate.reason.trim().slice(0, 4_000),
    costUsd: typeof message.total_cost_usd === 'number' ? message.total_cost_usd : 0, tokens: tokenCount(message), ...tokenUsage(message)
  };
}

/** One run of a CLI that reads its input once and prints JSON lines. */
export interface ProcessRun {
  /** The CLI's name, for messages. */
  name: string;
  start: { command: string; args: string[] };
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  signal?: AbortSignal;
  timeoutMs: number;
  spawn?: Spawn;
  /** What to try when the CLI exits with an error and no answer. */
  hint: string;
  /** Called with each JSON object the CLI prints, and the line it came from. */
  line(event: Record<string, unknown>, text: string): void;
  /** Whether the output holds the answer already; a failing exit code then does not matter. */
  done(): boolean;
  /**
   * Whether the CLI has printed its whole answer and only has to exit. A CLI that then stays open is ended after
   * `exitGraceMs` and its run counts as finished; without this, it is waited for until `timeoutMs`.
   */
  answered?(): boolean;
  /** How long an answered CLI gets to exit by itself; ten seconds when not given. */
  exitGraceMs?: number;
}

/**
 * Starts a CLI, writes `input` to its standard input, and feeds each JSON line it prints to `line`. Rejects when
 * it cannot start, is stopped through `signal`, runs longer than `timeoutMs`, prints too much on one line, or
 * exits with an error before `done`.
 */
export function runProcess(run: ProcessRun): Promise<void> {
  const { name, start, signal } = run;
  return new Promise<void>((resolve, reject) => {
    const child = (run.spawn ?? spawnProcess)(start.command, start.args, { cwd: run.cwd, env: run.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    // A CLI that exits before reading its input closes the pipe; the close handler reports that failure.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(run.input);
    let buffer = '';
    let stderr = '';
    let settled = false;
    let ending: Error | undefined;
    let grace: NodeJS.Timeout | undefined;
    /** Runs once the answer is complete, in case the CLI does not exit. */
    let lingering: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(lingering);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    /**
     * Ends the CLI and, on Windows, every process under it: a CLI installed as a .cmd script runs under cmd.exe,
     * and ending only that shell would leave the CLI working in the worktree.
     */
    const stop = () => {
      if (child.exitCode !== null) return;
      if (process.platform === 'win32' && child.pid) {
        spawnProcess('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
          .on('error', () => child.kill('SIGTERM'));
      } else if (!child.killed) child.kill('SIGTERM');
    };
    /** Stops the CLI and reports `error` once it has ended, so nothing still writes to the worktree; after a few seconds at the latest. */
    const end = (error: Error) => {
      if (ending || settled) return;
      ending = error;
      stop();
      if (child.exitCode !== null) finish(error);
      else grace = setTimeout(() => finish(error), stopGraceMs);
    };
    /** Ends a CLI that has answered but stays open, and reports the run as finished once it has ended. */
    const leave = () => {
      if (ending || settled) return;
      stop();
      if (child.exitCode !== null) finish();
      else grace = setTimeout(() => finish(), stopGraceMs);
    };
    const abort = () => end(signal?.reason instanceof Error ? signal.reason : new WorkerError('stopped', 'The worker was stopped.'));
    const timer = setTimeout(() => end(new WorkerError('timeout', `The worker did not finish within ${Math.round(run.timeoutMs / 60_000)} minutes.`)), run.timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const line = (text: string) => {
      const trimmed = text.trim();
      if (!trimmed.startsWith('{')) return;
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      run.line(event as Record<string, unknown>, trimmed);
      const answered = run.answered?.();
      if (!lingering && !settled && answered) lingering = setTimeout(leave, run.exitGraceMs ?? exitGraceMs);
      else if (lingering && answered === false) {
        // The CLI went on working after an answer; wait for the next one.
        clearTimeout(lingering);
        lingering = undefined;
      }
    };
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const text of lines) line(text);
      if (buffer.length > outputLimit) end(new WorkerError('output', 'The worker output was too large.'));
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2_000);
    });
    child.on('error', error => finish(new WorkerError('error', `Could not start ${name}: ${error.message}`)));
    child.on('close', code => {
      line(buffer);
      buffer = '';
      if (ending) return finish(ending);
      if (code === 0 || run.done()) return finish();
      const detail = stderr.trim().split('\n').at(-1)?.slice(0, 300);
      const text = `${name} exited with code ${code}${detail ? `: ${detail}` : ''}. ${run.hint}`;
      finish(new WorkerError(limitReached(text) ? 'limit' : 'exit', text));
    });
  });
}

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * The bash Claude Code starts for a worker's commands on Windows: the one CLAUDE_CODE_GIT_BASH_PATH names, else
 * `bin\bash.exe` of the Git for Windows that `git` belongs to. Undefined on other systems and when no such file is
 * found; a variable that names no file is not replaced by a guess.
 */
export function workerBash(
  env: NodeJS.ProcessEnv, git: () => string = gitProgram, exists: (file: string) => boolean = isFile, platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== 'win32') return undefined;
  const named = Object.entries(env).find(([name, value]) => name.toUpperCase() === 'CLAUDE_CODE_GIT_BASH_PATH' && value)?.[1];
  if (named) return exists(named) ? named : undefined;
  let program: string;
  try {
    program = git();
  } catch {
    return undefined;
  }
  // git.exe is in <Git>\cmd or <Git>\bin, or in <Git>\mingw64\bin and its like.
  const folder = win32.dirname(program);
  const beside = win32.join(folder, '..', 'bin', 'bash.exe');
  if (exists(beside)) return beside;
  const above = win32.join(folder, '..', '..', 'bin', 'bash.exe');
  return /^(mingw|clang|ucrt)/i.test(win32.basename(win32.dirname(folder))) && exists(above) ? above : undefined;
}

/** What one start of the worker's bash gave. `crashed`: it ended with the "add_item" fault and ran nothing. */
export interface ShellProbe {
  ok: boolean;
  crashed: boolean;
  code: number | null;
  /** The end of what bash wrote to standard error. */
  stderr: string;
}

/**
 * Starts bash once, as a worker's command would: in `cwd`, with `env`. Resolves with undefined when bash did not
 * start at all, which says nothing about the fault. The process gets no time limit and is never ended from here:
 * Git Bash keeps one table for all its processes, and a bash ended while it sets that table up leaves it stuck for
 * every other one. In the fault, bash ends by itself after about 15 seconds.
 */
export function probeShell(
  bash: string, cwd: string, env: NodeJS.ProcessEnv, spawn: Spawn = spawnProcess, started?: (child: ChildProcess) => void
): Promise<ShellProbe | undefined> {
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(bash, ['-c', 'echo xdev-shell-ok'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch {
      return resolve(undefined);
    }
    started?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.on('error', () => undefined).setEncoding('utf8').on('data', (chunk: string) => { stdout = (stdout + chunk).slice(-2_000); });
    child.stderr?.on('error', () => undefined).setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2_000); });
    child.on('error', () => resolve(undefined));
    child.on('close', code => resolve({ ok: code === 0 && stdout.includes('xdev-shell-ok'), crashed: shellCrashed(stderr), code, stderr }));
  });
}

/** The parts of the check of a worker's shell; a test supplies its own. */
export interface ShellCheck {
  platform?: NodeJS.Platform;
  /** The bash to probe for a worker with this environment; undefined when there is none to probe. */
  bash?: (env: NodeJS.ProcessEnv) => string | undefined;
  spawn?: Spawn;
  /** Waits between two probes, and rejects when `signal` stops the run. */
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** How long one probe is waited for. After that it is left running and the worker starts without its answer. */
  patienceMs?: number;
}

/** How often the worker's shell is probed before the step is refused, and the wait between two probes. */
const shellProbes = 4;
const shellProbeWaitMs = 15_000;
/** The fault ends a probe after about 15 seconds. One that takes this long shows something else, which is not looked for here. */
const shellPatienceMs = 60_000;

export const shellStuckMessage = 'Git Bash could not start on this machine (its shared state is stuck: "add_item … errno 1"), so the worker could run no command. '
  + 'Close other Git Bash windows and programs that use it, or wait a few minutes, then run the step again.';

/** Whether a worker was refused because its shell could not start. Starting it again at once would only probe again. */
export function shellStuck(error: unknown): boolean {
  return error instanceof Error && error.message === shellStuckMessage;
}

const stopReason = (signal?: AbortSignal): Error => signal?.reason instanceof Error ? signal.reason : new Error('The worker was stopped.');

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(stopReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

/** One probe, waited for until it ends, the run is stopped, or `patienceMs` have passed. The process is left alone in each case. */
function probeOnce(bash: string, cwd: string, env: NodeJS.ProcessEnv, check: ShellCheck, signal?: AbortSignal): Promise<ShellProbe | undefined> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess | undefined;
    const leave = (act: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      act();
    };
    // Not waited for any longer: it must not keep the extension host from closing either.
    const stop = () => leave(() => {
      child?.unref?.();
      reject(stopReason(signal));
    });
    const timer = setTimeout(() => leave(() => {
      child?.unref?.();
      resolve(undefined);
    }), check.patienceMs ?? shellPatienceMs);
    signal?.addEventListener('abort', stop, { once: true });
    void probeShell(bash, cwd, env, check.spawn ?? spawnProcess, made => { child = made; }).then(result => leave(() => resolve(result)));
  });
}

/**
 * Before a work step on Windows: starts the worker's bash where the worker will run, with the worker's environment.
 * Git Bash sometimes cannot start for a while on a machine ("fatal error - add_item … errno 1"); a worker started
 * then can run no command, and still costs its tokens. On that fault the probe is repeated after a wait, and the
 * step is refused when the last probe still shows it. Anything else, such as no bash to probe or a probe that
 * failed in another way, starts the worker as before: the check looks for this one fault only.
 */
async function shellReady(request: WorkerRequest, env: NodeJS.ProcessEnv, check: ShellCheck): Promise<void> {
  if ((check.platform ?? process.platform) !== 'win32' || request.mode !== 'work') return;
  let bash: string | undefined;
  try {
    bash = (check.bash ?? (worker => workerBash(worker)))(env);
  } catch {
    return;
  }
  if (!bash) return;
  for (let probe = 1; ; probe++) {
    request.signal?.throwIfAborted();
    const result = await probeOnce(bash, request.cwd, env, check, request.signal);
    if (!result?.crashed) return;
    if (probe >= shellProbes) throw new Error(shellStuckMessage);
    try {
      request.onActivity?.({ kind: 'tool', text: `Git Bash did not start (add_item). Trying again in ${shellProbeWaitMs / 1_000} seconds: probe ${probe + 1} of ${shellProbes}.` });
    } catch {
      // The activity feed is informational; never let it break the run.
    }
    await (check.wait ?? pause)(shellProbeWaitMs, request.signal);
  }
}

/** How long the check of the setup waits for its one probe; a worker step waits longer (shellPatienceMs) and tries again. */
export const preflightShellPatienceMs = 20_000;

/**
 * One probe of the worker's shell, for the check of the setup: whether Git Bash hit the known fault now. No wait, no
 * second probe. False when there is nothing to probe (not Windows, no bash), when the probe ended in any other way,
 * when it took longer than `preflightShellPatienceMs` (the process is left alone), and when `signal` stopped it.
 */
export async function shellStuckNow(cwd: string, env: NodeJS.ProcessEnv, check: ShellCheck = {}, signal?: AbortSignal): Promise<boolean> {
  if ((check.platform ?? process.platform) !== 'win32') return false;
  try {
    const bash = (check.bash ?? (worker => workerBash(worker)))(env);
    return bash ? Boolean((await probeOnce(bash, cwd, env, { ...check, patienceMs: check.patienceMs ?? preflightShellPatienceMs }, signal))?.crashed) : false;
  } catch {
    return false;
  }
}

/**
 * Runs Claude Code once in print mode under the given terminal profile. Events stream as JSON lines:
 * tool calls feed `onActivity`, and the final result line is returned for the parse functions.
 *
 * Before a work step on Windows the worker's shell is probed (`shellReady`). A caller that gives its own `spawn`
 * gets no probe unless it gives `shell` too, so a stand-in for the CLI never starts the machine's real Git Bash. The same
 * goes for `flags`: without it no flag is added, so a stand-in never runs the machine's real CLI.
 */
export function runClaude(
  request: WorkerRequest, spawn: Spawn = spawnProcess, shell: ShellCheck | undefined = spawn === spawnProcess ? {} : undefined,
  flags: FlagCheck | undefined = spawn === spawnProcess ? flagAnswer : undefined
): Promise<string> {
  const { executable, profile, cwd, settings, signal } = request;
  if (profile.provider !== 'claude') return Promise.reject(new Error('Headless workers need a Claude Code terminal account.'));
  signal?.throwIfAborted();
  // The system text and the server definitions (which may hold tokens) go in private files, and the prompt goes
  // to standard input, so none of them is on the command line.
  const mcp = runMcp(request.mode, settings);
  const folder = mkdtempSync(join(tmpdir(), 'xdev-squad-run-'));
  let result = '';
  /** The session of this run, from the last stream event that named one. */
  let seen: string | undefined;
  const calls = new Map<string, WorkerActivity>();
  // xdev-run for a role that edits, when the setting is on and the allowed list has ids ("*" has none).
  const runner = settings.filterOutput && editsFiles(request.role, request.mode) ? commandTable(settings.allowedCommands.filter(validCommand)) : [];
  // One environment for the probe and for the CLI. The run's folder, with the xdev-run shim, is first on PATH.
  const env = workerEnvironment(profile, { ...process.env, ...settings.env }, process.platform, runner.length ? folder : undefined);
  /** The transcripts of this worktree before the CLI started; one new or changed since is this run's. Undefined until then. */
  let marks: ReadonlyMap<string, number> | undefined;
  return Promise.resolve().then(() => shell ? shellReady(request, env, shell) : undefined).then(async () => {
    marks = await transcriptMarks(profile.configDir, cwd);
    // The log folder, the rules file and the shims exist before the arguments that name the log folder are built.
    const logs = runner.length ? writeTestRunner(folder, cwd, runner) : undefined;
    const files: WorkerFiles = { system: join(folder, 'system.md'), ...(mcp ? { mcp: join(folder, 'mcp.json') } : {}), ...(logs ? { logs } : {}) };
    writeFileSync(files.system, request.system, { mode: 0o600 });
    if (files.mcp) writeFileSync(files.mcp, JSON.stringify({ mcpServers: mcp!.servers }), { mode: 0o600 });
    // Asked only for prompt+flag; a check that cannot be made, or that fails, adds nothing.
    const answer = request.stablePrompt === 'prompt+flag' && flags ? await flags(executable, excludeDynamicFlag).catch(() => undefined) : false;
    // Said when the help could not be read, not when the CLI does not list the flag.
    if (answer === undefined) request.onNotice?.(`xdevAi.squad.stablePrompt is prompt+flag, but the CLI's --help could not be read, so this run starts without ${excludeDynamicFlag}. It is asked again later.`);
    const supported = answer === true ? [excludeDynamicFlag] : [];
    return runProcess({
      name: 'Claude Code', start: launch(executable, workerArguments(request, files, supported)), cwd,
      env, input: request.prompt, signal, timeoutMs: settings.timeoutMs, spawn,
      hint: 'Sign in to the terminal account again if its session expired.',
      line: (event, text) => {
        if (typeof event.session_id === 'string' && sessionIdPattern.test(event.session_id)) seen = event.session_id;
        if (event.type === 'result') result = text;
        else if (request.onActivity) {
          for (const activity of streamActivities(event, cwd, calls)) {
            try {
              request.onActivity(activity);
            } catch {
              // The activity feed is informational; never let it break the run.
            }
          }
        }
      },
      done: () => Boolean(result)
    });
  }).then(() => result, async (error: unknown) => {
    // A run that failed before the CLI started wrote no transcript.
    throw await failedAttempt(error, seen, signal?.aborted === true, async () => marks ? newestSession(profile.configDir, cwd, marks) : undefined);
  }).finally(() => rmSync(folder, { recursive: true, force: true }));
}

/** A session id as Claude Code writes it, and as a transcript's file name can hold it. */
const sessionIdPattern = /^[\w-]{1,80}$/;

/**
 * The failure of a run as a WorkerError with its session: the one a stream event named, else the newest transcript
 * `fallback` finds. A stop by the person is `stopped` whatever the error says. The message stays as it was.
 */
async function failedAttempt(error: unknown, seen: string | undefined, aborted: boolean, fallback: () => Promise<string | undefined>): Promise<WorkerError> {
  const message = error instanceof Error ? error.message : String(error);
  const typed = error instanceof WorkerError ? error : new WorkerError(aborted ? 'stopped' : causeOf(error), message);
  const failed = aborted && typed.cause !== 'stopped' ? new WorkerError('stopped', message, typed) : typed;
  failed.sessionId ??= seen ?? await fallback().catch(() => undefined);
  return failed;
}

/** How far a file's time may lag behind `Date.now()`; `newestSession` allows it when it is given a time. */
const fileTimeLagMs = 100;

/** Each transcript Claude Code keeps for `cwd` under the account in `configDir`, by file name, with when it was last written. */
async function transcripts(configDir: string, cwd: string): Promise<Map<string, number>> {
  const folder = sessionFolder(configDir, cwd);
  const names = (await readdir(folder).catch(() => [] as string[])).filter(name => name.endsWith('.jsonl') && sessionIdPattern.test(name.slice(0, -6)));
  const found = new Map<string, number>();
  for (const name of names) {
    const time = await stat(join(folder, name)).then(info => info.isFile() ? info.mtimeMs : -1, () => -1);
    if (time >= 0) found.set(name, time);
  }
  return found;
}

/** The transcripts of `cwd` as they are now, for `newestSession` to tell which one a run then wrote. */
export function transcriptMarks(configDir: string, cwd: string): Promise<ReadonlyMap<string, number>> {
  return transcripts(configDir, cwd).catch(() => new Map());
}

/**
 * The newest transcript Claude Code wrote for `cwd` under the account in `configDir` since `since`: its session id, or
 * undefined. `since` is a time, or the transcripts as `transcriptMarks` saw them before the run, in which case a file
 * counts when it is new or was written since; this needs no clock, whose file times can lag behind `Date.now()`. The
 * folder is that of `cwd` alone (`sessionFolder`), so a run in another worktree is never taken.
 */
export async function newestSession(configDir: string, cwd: string, since: number | ReadonlyMap<string, number>): Promise<string | undefined> {
  let newest: { id: string; time: number } | undefined;
  for (const [name, time] of await transcripts(configDir, cwd)) {
    // A file's time comes from the system's coarse clock (up to about 16 ms behind Date.now() on Windows): a file written right after
    // `since` can carry a time just before it. The price: a transcript written up to `fileTimeLagMs` (100 ms) BEFORE `since` is taken too.
    const written = typeof since === 'number' ? time >= since - fileTimeLagMs : since.get(name) !== time;
    if (written && (!newest || time > newest.time)) newest = { id: name.slice(0, -6), time };
  }
  return newest?.id;
}
