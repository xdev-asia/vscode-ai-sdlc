import type { HolderState } from './git-bash-holder';
import { agreementFindingText, type AgreementPart } from './command-agreement';
import { readService } from './squad-services';
import { allowedFor, listFor, repositoryLists, verifyPlanFor } from './squad-verify';
import { readCommands, splitCommand, type DroppedCommand } from './squad-worker';
import { commandTable } from './xdev-run';

/**
 * The check of the setup before a plan is approved (and for the workspace without a plan). Plain facts in, findings
 * out; nothing here reads a setting or starts a process. A `stop` finding refuses the approval of a plan; a `warn` one
 * says what will go wrong; a `note` says what cannot be done, such as checking a run.
 */
export type PreflightLevel = 'stop' | 'warn' | 'note';
export type PreflightCode = 'shell' | 'dropped-command' | 'no-verify' | 'same-account' | 'command-not-allowed' | 'service' | 'setup-commands' | 'check-commands' | 'git-bash-holder' | 'account' | 'budget' | 'codegraph';

export interface PreflightFinding {
  level: PreflightLevel;
  code: PreflightCode;
  /** One plain sentence a person can act on. */
  text: string;
  repo?: string;
  task?: number;
  /** Every task a finding about one account is about, when there are several. */
  tasks?: number[];
}

/** What the check of an account found; a state and nothing else, never a text from the CLI. */
export interface AccountFact {
  state: 'ok' | 'signed-out' | 'org-disabled' | 'unknown';
}

export interface PreflightTask {
  role: string;
  /** The repository the task works in ('.' for the workspace folder); undefined for a task that runs no Claude Code worker. */
  repo?: string;
  /** The account the task will run on; undefined when it is not known. */
  account?: string;
  /** The account's name, for the sentence of a finding; the id stands in when it is not given. */
  accountName?: string;
  /** What one attempt of the task may spend (USD) when it runs on Claude Code; 0 is no limit. */
  budgetUsd?: number;
  /** The task asked for its budget itself, instead of taking the global one. */
  ownBudget?: boolean;
  /** The brief, when there is one to read. */
  brief?: string;
  /** The task's number in the plan, from 1. */
  task?: number;
}

export interface PreflightRepo {
  /** Allowed-command entries that workers do not get, each with the reason and the setting it is in. */
  dropped?: readonly { entry: string; reason: string; setting?: string }[];
  /** The verify commands of the repository; undefined when they are not known. */
  verify?: readonly string[];
  /** Where the verify commands come from (see verifyFor); 'own' with none means the repository's own list is empty on purpose. */
  verifySource?: 'own' | 'workspace' | 'allowed' | 'none';
  /** xdevAi.sdlc.repositoryVerifyCommands has lists, but none for this repository. */
  verifyListedElsewhere?: boolean;
  /** Verify entries that are refused, with the reason and the setting: they are reported like dropped entries. */
  verifyIssues?: readonly { entry: string; reason: string; setting?: string }[];
  /** The commands an Implement or Tests worker may run here; '*' allows every command. Undefined when not known. */
  allowed?: readonly string[];
  /** Why the repository's entry of xdevAi.squad.services is not used. */
  service?: string;
  /** xdevAi.squad.filterTestOutput. Only `false` makes `xdev-run <id>` not allowed; when the host does not say, it is read as allowed. */
  filterOutput?: boolean;
  /** The entry comes from a workspace file and is not agreed to on this computer (command-agreement.ts). A refused entry has none. */
  serviceAgreement?: 'needed' | 'changed';
  /** What changed since the agreement, for `changed`. */
  serviceChanged?: readonly AgreementPart[];
  /** The same for the worktree set-up commands of the repository (command-agreement-lists.ts). */
  setupAgreement?: 'needed' | 'changed';
  setupChanged?: readonly AgreementPart[];
  /** The same for its checks, whichever setting supplies them. */
  checksAgreement?: 'needed' | 'changed';
  checksChanged?: readonly AgreementPart[];
  /** The path of the folder that serves the repository when it has no CodeGraph index and the `codegraph` program runs. */
  codegraphMissing?: string;
}

export interface PreflightInput {
  tasks: readonly PreflightTask[];
  /** True for the workspace without a plan: every repository is checked, and the tasks stand for the roles' accounts. */
  workspace?: boolean;
  repos: Readonly<Record<string, PreflightRepo>>;
  /** Whether the worker's shell could not start, when it was probed. */
  shell?: { stuck: boolean };
  /** The state of the window's Git Bash holder (git-bash-holder.ts), when the host knows it. Only `stuck` is a finding. */
  holder?: HolderState;
  /** How many accounts the person can use in all; with one, Review and Implement cannot be on different ones. */
  accountsAvailable?: number;
  /** What the host found out about the accounts of the tasks, by the id in `PreflightTask.account`. */
  accounts?: Readonly<Record<string, AccountFact>>;
}

/** What the host found out about the setup of some repositories. */
export interface PreflightFacts {
  repos: Record<string, PreflightRepo>;
}

/** What to do about the fault; the same words as in shellStuckMessage (squad-worker.ts). */
const shellAdvice = 'Close other Git Bash windows and programs that use it, or wait a few minutes';

export const shellFindingText = 'Git Bash could not start on this machine (its shared state is stuck: "add_item … errno 1"), so a worker could run no command. '
  + `${shellAdvice}, then approve again.`;

/** The note while the holder's last start ended with the fault. No probe ran for it, so it refuses nothing. */
export const holderFindingText = 'The Git Bash process that xDev AI keeps running could not start (its shared state is stuck: "add_item … errno 1"), so commands that need Git Bash may fail. '
  + `xDev AI tries again by itself. ${shellAdvice}.`;

const names: Record<PreflightCode, string> = {
  shell: 'Shell cannot start', 'dropped-command': 'Dropped command', 'no-verify': 'No checks',
  'same-account': 'Same account', 'command-not-allowed': 'Command not allowed', service: 'Service', 'setup-commands': 'Worktree set-up',
  'check-commands': 'Check commands', 'git-bash-holder': 'Git Bash holder', account: 'Account cannot start', budget: 'Budget',
  codegraph: 'CodeGraph index'
};

/** The short plain name of a finding's code. */
export function findingName(code: PreflightCode): string {
  return names[code];
}

export interface RepoFactsInput {
  trusted: boolean;
  /** The labels of the workspace folders after the first. */
  otherLabels: readonly string[];
  repo: string;
  /** xdevAi.sdlc.verifyCommands, xdevAi.sdlc.repositoryVerifyCommands. */
  verifyCommands: unknown;
  repositoryVerifyCommands: unknown;
  /** xdevAi.squad.workerAllowedCommands, xdevAi.squad.repositoryAllowedCommands. */
  workerAllowedCommands: unknown;
  repositoryAllowedCommands: unknown;
  /** xdevAi.squad.services. */
  services: unknown;
}

/** What the settings say about one repository: dropped and refused entries, verify commands, allowed commands, service. */
export function repoFacts(input: RepoFactsInput): PreflightRepo & { dropped: DroppedCommand[]; verifyIssues: DroppedCommand[] } {
  const { repo } = input;
  const own = listFor(repositoryLists(input.repositoryAllowedCommands), repo) ?? [];
  const dropped = [
    ...readCommands(input.workerAllowedCommands).dropped.map(item => ({ ...item, setting: 'workerAllowedCommands' })),
    ...readCommands(own).dropped.map(item => ({ ...item, setting: `repositoryAllowedCommands["${repo}"]` }))
  ];
  const verify = verifyPlanFor({
    trusted: input.trusted, otherLabels: input.otherLabels, repo, verifyCommands: input.verifyCommands,
    repositoryVerifyCommands: input.repositoryVerifyCommands, workerAllowedCommands: input.workerAllowedCommands,
    repositoryAllowedCommands: input.repositoryAllowedCommands
  });
  const verifyIssues = input.trusted ? [
    ...readCommands(input.verifyCommands).dropped.map(item => ({ ...item, setting: 'xdevAi.sdlc.verifyCommands' })),
    ...(Array.isArray(input.verifyCommands) && input.verifyCommands.includes('*')
      ? [{ entry: '*', reason: '"*" is not a check: write the commands.', setting: 'xdevAi.sdlc.verifyCommands' }] : []),
    ...(verify.ignored ?? []).map(item => ({ ...item, setting: `xdevAi.sdlc.repositoryVerifyCommands["${repo}"]` }))
  ] : [];
  return {
    dropped, verifyIssues,
    ...(input.trusted ? {
      verify: verify.commands, verifySource: verify.source,
      verifyListedElsewhere: listFor(repositoryLists(input.repositoryVerifyCommands), repo) === undefined && Object.keys(repositoryLists(input.repositoryVerifyCommands)).length > 0
    } : {}),
    allowed: allowedFor(input.workerAllowedCommands, input.repositoryAllowedCommands, repo),
    service: readService(input.services, repo, 'preflight').problem
  };
}

/** The first words that make text in backticks look like a command. The first words of the allowed commands come on top. */
const commandWords = [
  'npm', 'npx', 'pnpm', 'yarn', 'node', 'python', 'python3', 'pytest', 'go', 'cargo', 'dotnet', 'mvn', 'gradle', 'make', 'docker', 'git',
  'pip', 'pip3', 'uv', 'poetry', './gradlew', './mvnw', 'gradlew', 'bun', 'deno', 'tox', 'jest', 'vitest', 'ruff'
];
/** Test runners and linters that are a whole command alone; any other single word (`npm`, `git`, `make`) is a name, not a command. */
const aloneWords = new Set(['pytest', 'tox', 'jest', 'vitest', 'ruff']);
/** Claude Code lets a worker run these in every role (see gitRead in squad-worker.ts). */
const alwaysAllowed = ['git status', 'git diff', 'git log', 'git show'];
/** A second word that makes the text a sentence, such as "go to the next step", "make sure" or "go ahead". */
const proseWords = new Set(['to', 'sure', 'the', 'a', 'an', 'is', 'are', 'it', 'that', 'this', 'and', 'or', 'not', 'ahead', 'them', 'scripts']);
/** A ban: not to be run. It counts only with a verb of running after it ("do not run", not "do not forget to run"). */
const banned = /(?:\b(?:do not|don't|dont|never|must not|should not|under no circumstances?)\s+(?:run|use|execute|call)\b|không chạy|không được chạy|đừng chạy)/i;
/** The text is left to someone else, or named in order to replace it: "leave `x` to the reviewer", "instead of `x`". */
const leftBefore = /\b(?:leave|instead of|rather than)\s+(?:the\s+)?$/i;
const leftAfter = /^\s*(?:must not|should not|is not to be|are not to be|to the (?:reviewer|human|user|maintainer))\b/i;
/** A sentence that renames or replaces something names the text without asking for it to be run. */
const renaming = /^\s*(?:rename|replace|remove|delete)\b/i;
/** Words before a text that say it is to be run, so that a following "script" or "target" names what is run. */
const running = /\b(?:run|runs|running|execute|executes|build with)\b/i;
const version = /^[v<>=~^]*\d[\w.+-]*$/;
const leadingVariables = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/;

/**
 * Whether the command is covered by `Bash(<allowed>:*)`: the same words, or the allowed words followed by more.
 * `xdev-run <id>` is the allowed command of that id, so it is covered when the id exists; `xdev-run` with anything else
 * (`xdev-run npm test`) is not.
 */
function covered(command: string, allowed: readonly string[], filterOutput?: boolean): boolean {
  const text = command.replace(leadingVariables, '').trim().replace(/\s+/g, ' ');
  if (text === 'xdev-run' || text.startsWith('xdev-run ')) {
    // Without xdevAi.squad.filterTestOutput the worker has no xdev-run at all.
    if (filterOutput === false) return false;
    const id = /^xdev-run (t[1-9]\d*)(?: |$)/.exec(text)?.[1];
    return Boolean(id) && commandTable(allowed).some(entry => entry.id === id);
  }
  return [...alwaysAllowed, ...allowed.map(entry => splitCommand(entry).command.trim().replace(/\s+/g, ' '))]
    .some(rule => text === rule || text.startsWith(`${rule} `));
}

/**
 * The commands a brief names in backticks (code fences are not read), each as the parts a shell would run one after
 * the other, `cd` left out and a leading `NAME=value` skipped. A part counts when its first word is a command word, in
 * lower case, and either a second word follows that is not plain prose, a version or `=`, or it is a test runner that
 * is a command alone. Not read as commands: text with `(`, `{` or `=>`, and `docker compose` alone.
 * Text is skipped when the sentence says not to run it (a ban followed by a verb of running, before it; "must not be
 * run" after it), when it is left to someone else or renamed, and when a noun such as "script", "target" or "task"
 * follows it and nothing before it says to run it ("add an `npm run build:web` script").
 */
function briefCommands(brief: string, words: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const match of brief.matchAll(/`([^`\n]{1,200})`/g)) {
    if (/[({]|=>/.test(match[1])) continue;
    const before = brief.slice(0, match.index).split(/[.!?;]\s+|\n/).at(-1) ?? '';
    const after = brief.slice(match.index + match[0].length);
    if (banned.test(before) || leftBefore.test(before) || leftAfter.test(after) || renaming.test(before)) continue;
    if (/^\s*(?:script|target|task)\b/i.test(after) && !running.test(before)) continue;
    for (const part of match[1].split(/\s*(?:&&|\|\||;|\|)\s*/)) {
      const text = part.trim();
      const [first, second, third] = text.replace(leadingVariables, '').split(/\s+/);
      if (first === 'cd' || !words.has(first)) continue;
      if (!second) {
        if (aloneWords.has(first)) found.push(text);
        continue;
      }
      if (proseWords.has(second) || version.test(second) || second === '=' || (first === 'docker' && second === 'compose' && !third)) continue;
      found.push(text);
    }
  }
  return [...new Set(found)];
}

const settingName = (setting: string) => setting.startsWith('xdevAi.') ? setting : `xdevAi.squad.${setting}`;
const repoLabel = (repo: string) => repo === '.' ? 'the workspace folder' : repo;
const rank: Record<PreflightLevel, number> = { stop: 0, warn: 1, note: 2 };

/** The fixed sentence of a state that stops a task; built from the name and the kind only, never from the CLI's own text. */
export function accountFindingText(state: 'org-disabled' | 'signed-out', name: string): string {
  return state === 'org-disabled'
    ? `The organization of account ${name} has turned off Claude Code for it, so a task on ${name} cannot start. Give the task another account, or disable ${name}.`
    : `Account ${name} is signed out. Sign in again, or give the task another account.`;
}

const dollars = (value: number) => `$${value.toFixed(2)}`;

export function preflight(input: PreflightInput): PreflightFinding[] {
  const found: PreflightFinding[] = [];
  const tasks = input.tasks;
  if (input.shell?.stuck) found.push({ level: 'stop', code: 'shell', text: shellFindingText });
  if (input.holder === 'stuck') found.push({ level: 'note', code: 'git-bash-holder', text: holderFindingText });
  // The repositories the tasks work in; for the workspace, every repository given.
  const used = input.workspace ? Object.keys(input.repos) : [...new Set(tasks.flatMap(task => task.repo ? [task.repo] : []))].filter(repo => Object.hasOwn(input.repos, repo));
  const seen = new Set<string>();
  for (const repo of used) {
    const facts = input.repos[repo];
    for (const item of [...facts.dropped ?? [], ...facts.verifyIssues ?? []]) {
      const key = `${item.setting ?? ''}\n${item.entry}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const own = item.setting?.includes('[');
      found.push({
        level: 'warn', code: 'dropped-command', ...(own ? { repo } : {}),
        text: `${item.setting ? `${settingName(item.setting)}: ` : ''}"${item.entry}" is not used: ${item.reason}`
      });
    }
    if (facts.verify && !facts.verify.length) {
      found.push({
        level: 'note', code: 'no-verify', repo,
        text: `Runs in ${repoLabel(repo)} cannot be checked: ${
          facts.verifySource === 'own' ? 'its own list in xdevAi.sdlc.repositoryVerifyCommands is empty.'
            : facts.verifyIssues?.length ? 'the verify entries listed above are not used.'
              : facts.verifyListedElsewhere ? 'xdevAi.sdlc.repositoryVerifyCommands has lists for other repositories, but no verify command is set for it.'
                : 'no verify command is set in xdevAi.sdlc.verifyCommands or xdevAi.sdlc.repositoryVerifyCommands.'}`
      });
    }
    // Never a stop: Lead and workers search with grep without it. One note per folder.
    const noIndex = `codegraph\n${facts.codegraphMissing}`;
    if (facts.codegraphMissing && !seen.has(noIndex)) {
      seen.add(noIndex);
      // One note per folder path; the folder's name, or its path when another folder in the list has the same name.
      const name = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path;
      const same = used.filter(other => input.repos[other].codegraphMissing && name(input.repos[other].codegraphMissing!) === name(facts.codegraphMissing!)).map(other => input.repos[other].codegraphMissing);
      const where = new Set(same).size > 1 ? facts.codegraphMissing : name(facts.codegraphMissing);
      found.push({ level: 'note', code: 'codegraph', text: `No CodeGraph index in ${where}: Lead and workers search with grep. Build it with "xDev AI: Build CodeGraph Index".` });
    }
    if (facts.service) found.push({ level: 'warn', code: 'service', repo, text: facts.service });
    // A step there fails before its worker starts, so the plan is not approved: the dialog is where the commands are read.
    if (facts.serviceAgreement) found.push({ level: 'stop', code: 'service', repo, text: agreementFindingText(repo, facts.serviceAgreement, facts.serviceChanged) });
    // The set-up commands run before the first worker, so a step there fails as for the service.
    if (facts.setupAgreement) found.push({ level: 'stop', code: 'setup-commands', repo, text: agreementFindingText(repo, facts.setupAgreement, facts.setupChanged, 'setup') });
    // The steps run; only the checks fail, with one check that names the setting, until a person here agrees.
    if (facts.checksAgreement) found.push({ level: 'warn', code: 'check-commands', repo, text: agreementFindingText(repo, facts.checksAgreement, facts.checksChanged, 'checks') });
  }
  // One stop per account that cannot start, listing its tasks. Other states (ok, unknown) add nothing.
  const stopped = new Map<string, { state: 'org-disabled' | 'signed-out'; list: PreflightTask[] }>();
  for (const task of tasks) {
    const state = task.account ? input.accounts?.[task.account]?.state : undefined;
    if (!task.account || (state !== 'org-disabled' && state !== 'signed-out')) continue;
    const entry = stopped.get(task.account) ?? { state, list: [] };
    entry.list.push(task);
    stopped.set(task.account, entry);
  }
  for (const [id, { state, list }] of stopped) {
    const numbers = list.flatMap(task => task.task ? [task.task] : []);
    found.push({
      level: 'stop', code: 'account', text: accountFindingText(state, list.find(task => task.accountName)?.accountName ?? id),
      ...(numbers.length ? { task: numbers[0] } : {}), ...(numbers.length > 1 ? { tasks: numbers } : {})
    });
  }
  // A budget the tasks asked for is shown with the most a plan may spend, per attempt of each step. Never a stop.
  const budgeted = tasks.filter(task => task.budgetUsd !== undefined);
  const own = budgeted.filter(task => task.ownBudget && task.budgetUsd! > 0);
  if (own.length) {
    const each = own.map((task, index) => index ? `task ${task.task ?? '?'} up to ${dollars(task.budgetUsd!)}` : `Task ${task.task ?? '?'} may spend up to ${dollars(task.budgetUsd!)} per attempt`).join(', ');
    const total = budgeted.reduce((sum, task) => sum + task.budgetUsd!, 0);
    const unlimited = budgeted.some(task => task.budgetUsd === 0);
    found.push({ level: 'note', code: 'budget', text: `${each}; the plan up to ${dollars(total)} in all${unlimited ? ', not counting tasks with no limit' : ''}.` });
  }
  const accounts = new Set(tasks.filter(task => task.role === 'Implement' && task.account).map(task => task.account));
  if ((input.accountsAvailable ?? 2) > 1) {
    for (const task of tasks) {
      if (task.role === 'Review' && task.account && accounts.has(task.account)) {
        found.push({
          level: 'warn', code: 'same-account', ...(task.task ? { task: task.task } : {}),
          text: 'Review runs on the same account as Implement, so it is not an independent look: give it another account under Roles, or the task an "account".'
        });
      }
    }
  }
  for (const task of tasks) {
    if (!task.brief || !task.repo || (task.role !== 'Implement' && task.role !== 'Tests')) continue;
    const repo = task.repo;
    const allowed = input.repos[repo]?.allowed;
    if (!allowed || allowed.includes('*')) continue;
    const words = new Set([...commandWords, 'xdev-run', ...allowed.map(entry => splitCommand(entry).command.trim().split(/\s+/)[0])]);
    for (const command of briefCommands(task.brief, words)) {
      const filterOutput = input.repos[repo]?.filterOutput;
      if (covered(command, allowed, filterOutput)) continue;
      const runner = filterOutput === false && /^xdev-run(?: |$)/.test(command.replace(leadingVariables, '').trim());
      found.push({
        level: 'warn', code: 'command-not-allowed', repo, ...(task.task ? { task: task.task } : {}),
        text: `The brief names \`${command.length > 80 ? `${command.slice(0, 79)}…` : command}\`, which workers may not run in ${repoLabel(repo)}. `
          + (runner ? 'xdev-run exists only with xdevAi.squad.filterTestOutput: turn it on, or change the brief to name the command itself.'
            : 'Allow it in xdevAi.squad.workerAllowedCommands or xdevAi.squad.repositoryAllowedCommands, or change the brief.')
      });
    }
  }
  return found.sort((a, b) => rank[a.level] - rank[b.level]);
}
