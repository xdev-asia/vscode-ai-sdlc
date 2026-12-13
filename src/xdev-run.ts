/**
 * xdev-run: a worker runs a command of its allowed list by id (`xdev-run t1`) and reads only the failures and a short
 * summary; the whole output goes to a log file it can open. This module is pure (no vscode, no file system, no process):
 * media/xdev-run.cjs reads the rules file, starts the command and writes the log.
 *
 * Safety rests on taking no free command: the first argument names one whole entry of the allowed list, and every
 * further argument may hold only the characters an allowed command may hold, one word each. Whatever arguments the
 * worker's shell hands over, the program started is the program of an allowed entry.
 */
import { win32 } from 'node:path';

/** One allowed command, under the id a worker runs it by. */
export interface RunEntry {
  /** t1, t2, … in the order of the allowed list. */
  id: string;
  /** The entry as the allowed list writes it: `npm test`, `cd api && uv run pytest`. */
  text: string;
  /** The folder of the repository it runs in, when the entry names one. */
  cwd?: string;
  /** The entry without its folder part. */
  command: string;
  program: string;
  args: string[];
}

/** What media/xdev-run.cjs reads from the run's private rules file. */
export interface RunRules {
  version: 1;
  /** The worker's working directory; an entry's folder is relative to it. */
  root: string;
  /** Where the logs go. */
  logs: string;
  logLimitBytes: number;
  commands: RunEntry[];
}

/** A log keeps at most this much output; beyond it the start is cut and the tail is kept. */
export const logLimitBytes = 20 * 1024 * 1024;
/** Output of a passing command shorter than this is printed as it is. */
export const shortOutputLines = 30;
/** Lines printed when no summary is found, for a passing and a failing command. */
export const tailLines = 60;
export const failedTailLines = 80;
const blockLines = 20;
const maxBlocks = 10;
const lineChars = 400;

/** Exit codes of the wrapper itself; any other code is the command's own. */
export const exitNotAllowed = 126;
export const exitBadArgument = 2;
export const exitNotFound = 127;

/** The advice a worker gets when a command is refused, as for a denied command in its report. */
export const commandAdvice = 'Add safe commands to xdevAi.squad.workerAllowedCommands; for a folder of the repository, write { "cwd": "api", "command": "..." }.';

const plainCommand = /^[\w./@:+=-]+(?: [\w./@:+=-]+)*$/;
const folderCommand = /^cd (\S+) && (.+)$/;
const argumentCharacter = /^[\w./@:+=-]$/;

function validFolder(folder: string): boolean {
  return /^[\w.@+-]+(?:\/[\w.@+-]+)*$/.test(folder) && !folder.split('/').some(part => part === '..' || part === '.');
}

function entryText(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry.trim();
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const { cwd, command, ...rest } = entry as Record<string, unknown>;
  // As commandProblem in squad-worker.ts: a command, a text cwd if any, and no other field.
  if (typeof command !== 'string' || (cwd !== undefined && typeof cwd !== 'string') || Object.keys(rest).length) return undefined;
  const folder = typeof cwd === 'string' ? cwd.trim().replace(/\/+$/, '') : '';
  return folder && folder !== '.' ? `cd ${folder} && ${command.trim()}` : command.trim();
}

/**
 * The ids of an allowed list: `t1` for its first usable entry, and so on. An entry with a folder (`cd api && …`, or
 * `{ cwd, command }`) is one id, split into the folder and the command. With `*` in the list there are no ids: such a
 * worker runs any command through plain Bash anyway. An entry that is not a plain command is skipped and gets no id.
 */
export function commandTable(entries: readonly unknown[]): RunEntry[] {
  if (entries.includes('*')) return [];
  const table: RunEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const text = entryText(entry);
    if (!text || text.length > 160 || seen.has(text)) continue;
    const folder = folderCommand.exec(text);
    const command = folder ? folder[2] : text;
    // `cd` is never the program: a folder is written "cd FOLDER && …" (the same rule as commandProblem in squad-worker.ts).
    if ((folder && !validFolder(folder[1])) || !plainCommand.test(command) || /^cd( |$)/.test(command)) continue;
    seen.add(text);
    const [program, ...args] = command.split(' ');
    table.push({ id: `t${table.length + 1}`, text, ...(folder ? { cwd: folder[1] } : {}), command, program, args });
  }
  return table;
}

/** The rules file of a run. */
export function runRules(root: string, logs: string, commands: readonly RunEntry[]): RunRules {
  return { version: 1, root, logs, logLimitBytes, commands: [...commands] };
}

function characterName(character: string): string {
  const names: Record<string, string> = {
    ' ': 'a space', '\n': 'a line break', '\r': 'a carriage return', '\t': 'a tab', '"': 'a quote (")', '\'': 'a quote (\')',
    '\\': 'a backslash (\\)', '`': 'a backtick (`)'
  };
  if (names[character]) return names[character];
  const code = character.codePointAt(0)!;
  return code < 32 || code === 127 ? `the control character U+${code.toString(16).toUpperCase().padStart(4, '0')}` : `the character "${character}"`;
}

/**
 * Why an extra argument is not passed on, or nothing when it is. An argument is one word of the characters an allowed
 * command may hold: letters, digits, and `. / @ : + = -`. A leading `-` is a literal argument for the command.
 */
export function argumentProblem(argument: string): string | undefined {
  if (!argument) return 'An empty argument is not passed on.';
  if (argument.length > 200) return 'An argument longer than 200 characters is not passed on.';
  for (const character of argument) {
    if (!argumentCharacter.test(character)) {
      return `The argument ${JSON.stringify(argument.slice(0, 40))} holds ${characterName(character)}, which xdev-run does not pass on: an argument may hold only letters, digits and . / @ : + = -.`;
    }
  }
  return undefined;
}

/**
 * Where a command's program is, for spawn without a shell. Outside Windows spawn looks it up itself, so it is returned
 * as it is. On Windows spawn does not try PATHEXT, so the program is looked for in the absolute folders of PATH with
 * each extension (`npm` is `npm.cmd`); a program written with a slash is looked for from `cwd`. Undefined when not found.
 */
export function programPath(
  program: string, cwd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, exists: (file: string) => boolean
): string | undefined {
  if (platform !== 'win32') return program;
  const value = (name: string) => Object.entries(env).find(([key, text]) => key.toUpperCase() === name && text)?.[1] ?? '';
  const extensions = (value('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = /\.[^./\\]+$/.test(win32.basename(program)) ? [program, ...extensions.map(extension => program + extension)] : extensions.map(extension => program + extension);
  const folders = /[\\/]/.test(program) ? [cwd] : value('PATH').split(';').filter(folder => folder && win32.isAbsolute(folder));
  for (const folder of folders) {
    for (const name of names) {
      const file = win32.resolve(folder, name);
      if (exists(file)) return file;
    }
  }
  return undefined;
}

/** The two shims put first on a worker's PATH. The .cmd is left out when a path cannot be written in it safely. */
export function shimScripts(wrapper: string, rules: string): { sh: string; cmd?: string } {
  const quoted = (path: string) => `'${path.replace(/\\/g, '/').replace(/'/g, '\'\\\'\'')}'`;
  const sh = `#!/bin/sh\nexec node ${quoted(wrapper)} ${quoted(rules)} "$@"\n`;
  // Risk: cmd.exe reads `%*` again, so an argument with & | < > ^ or % would be run by cmd. xdev-run.cjs refuses every
  // argument that is not one plain word, but only after cmd has parsed the line. Workers use the extensionless shim through
  // Git Bash, which never passes a line through cmd; this .cmd is for a person at cmd or PowerShell.
  const cmd = /[%"&|<>^!\r\n]/.test(wrapper + rules) ? undefined : `@echo off\r\nnode "${wrapper}" "${rules}" %*\r\n`;
  return cmd ? { sh, cmd } : { sh };
}

/** What a worker's prompt says about xdev-run, with the ids; undefined when there are none. */
export function testRunnerPrompt(table: readonly RunEntry[]): { how: string; ids: Record<string, string> } | undefined {
  if (!table.length) return undefined;
  return {
    how: 'Run a listed command as xdev-run <id> to get only the failures and a summary; the full log path is printed.',
    ids: Object.fromEntries(table.map(entry => [entry.id, entry.text]))
  };
}

/** One test runner's reading of an output. */
export interface TestSummary {
  runner: string;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  /** Each failure as the runner printed it. */
  failures: string[][];
}

function lastIndex(lines: readonly string[], accepts: (line: string) => boolean): number {
  for (let index = lines.length - 1; index >= 0; index--) if (accepts(lines[index])) return index;
  return -1;
}

function lastNumber(lines: readonly string[], pattern: RegExp): number | undefined {
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = pattern.exec(lines[index]);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/** Splits `lines` into blocks, each starting at a line `starts` accepts; text before the first start is dropped. */
function blocks(lines: readonly string[], starts: (line: string, index: number) => boolean, ends: (line: string) => boolean = () => false): string[][] {
  const found: string[][] = [];
  let current: string[] | undefined;
  lines.forEach((line, index) => {
    if (ends(line)) {
      current = undefined;
      return;
    }
    if (starts(line, index)) {
      current = [line];
      found.push(current);
    } else current?.push(line);
  });
  return found.map(block => {
    const trimmed = [...block];
    while (trimmed.length > 1 && !trimmed.at(-1)!.trim()) trimmed.pop();
    return trimmed;
  });
}

const indent = (line: string) => /^\s*/.exec(line)![0].length;

/**
 * `node --test`: the spec reporter (`ℹ tests 893`, `ℹ pass 890`, and the "failing tests:" list at the end) or TAP
 * (`# tests 893`, `not ok 3 - name`). Cancelled tests count as failed, todo tests as skipped.
 */
export function parseNodeTest(lines: readonly string[]): TestSummary | undefined {
  const count = (name: string) => lastNumber(lines, new RegExp(`^(?:ℹ|#) ${name} (\\d+)\\s*$`));
  const total = count('tests');
  const pass = count('pass');
  if (total === undefined || pass === undefined) return undefined;
  const failed = (count('fail') ?? 0) + (count('cancelled') ?? 0);
  const skipped = (count('skipped') ?? 0) + (count('todo') ?? 0);
  const list = lastIndex(lines, line => /^✖ failing tests:\s*$/.test(line));
  let failures: string[][];
  if (list >= 0) {
    const rest = lines.slice(list + 1);
    const located = rest.some(line => line.startsWith('test at '));
    failures = blocks(rest, (line, index) => located ? line.startsWith('test at ') : /^\s*✖ /.test(line) && !rest[index - 1]?.startsWith('test at '));
  } else if (lines.some(line => /^\s*not ok \d+ /.test(line))) {
    failures = blocks(lines, line => /^\s*not ok \d+ /.test(line), line => /^\s*ok \d+ |^# (?:tests|Subtest)/.test(line));
  } else {
    // Older spec output: the details are indented under each failing test.
    const found: string[][] = [];
    lines.forEach((line, index) => {
      if (!/^\s*✖ /.test(line) || /^✖ failing tests:/.test(line)) return;
      const block = [line];
      for (let next = index + 1; next < lines.length && (!lines[next].trim() || indent(lines[next]) > indent(line)); next++) block.push(lines[next]);
      found.push(block);
    });
    failures = found;
  }
  return { runner: 'node --test', total, passed: pass, failed, skipped, failures };
}

/** vitest: the `Tests  1 failed | 10 passed (11)` line, and the blocks under "Failed Tests". */
export function parseVitest(lines: readonly string[]): TestSummary | undefined {
  const at = lastIndex(lines, line => /^\s*Tests\s+.*\b(?:failed|passed|skipped)\b.*\(\d+\)\s*$/.test(line));
  if (at < 0) return undefined;
  const line = lines[at];
  const part = (name: string) => Number(new RegExp(`(\\d+) ${name}\\b`).exec(line)?.[1] ?? 0);
  const total = Number(/\((\d+)\)\s*$/.exec(line)![1]);
  const section = lines.findIndex(text => /Failed Tests? \d+/.test(text));
  const separator = (text: string) => /^\s*⎯{3,}/.test(text) || /^\s*Test Files\s/.test(text);
  const failures = section >= 0
    ? blocks(lines.slice(section + 1, at), text => /^\s*FAIL\s/.test(text), separator)
    : lines.filter(text => /^\s*(?:FAIL|×|✗)\s/.test(text)).map(text => [text]);
  return { runner: 'vitest', total, passed: part('passed'), failed: part('failed'), skipped: part('skipped') + part('todo'), failures };
}

/** pytest: the closing `1 failed, 2 passed in 0.12s` line, and the blocks under FAILURES and ERRORS. */
export function parsePytest(lines: readonly string[]): TestSummary | undefined {
  const at = lastIndex(lines, line => /^(?:=+ )?(?:\d+ \w+(?:, \d+ \w+)*|no tests ran) in [\d.]+s\b.*?(?: =+)?$/.test(line.trim()));
  if (at < 0) return undefined;
  const line = lines[at];
  const part = (name: string) => Number(new RegExp(`(\\d+) ${name}\\b`).exec(line)?.[1] ?? 0);
  const failed = part('failed') + part('errors?');
  const passed = part('passed') + part('xpassed');
  const skipped = part('skipped') + part('xfailed');
  const section = lines.findIndex(text => /^=+ (?:FAILURES|ERRORS) =+$/.test(text.trim()));
  let failures: string[][];
  if (section >= 0) {
    const end = lines.findIndex((text, index) => index > section && /^=+ .+ =+$/.test(text.trim()) && !/^=+ (?:FAILURES|ERRORS) =+$/.test(text.trim()));
    failures = blocks(lines.slice(section + 1, end < 0 ? at : end), text => /^_{3,} .+ _{3,}$/.test(text.trim()));
  } else failures = lines.filter(text => /^(?:FAILED|ERROR) /.test(text)).map(text => [text]);
  return { runner: 'pytest', total: failed + passed + skipped, passed, failed, skipped, failures };
}

export interface FilterInput {
  /** The entry as the allowed list writes it, and the extra arguments. */
  command: string;
  /** The combined output (what the log holds). */
  output: string;
  /** The command's exit code; null when a signal ended it. */
  exitCode: number | null;
  signal?: string | null;
  durationMs: number;
  logPath: string;
  /** Bytes cut from the start of the log because of its size cap. */
  cutBytes?: number;
}

const clip = (line: string) => line.length > lineChars ? `${line.slice(0, lineChars - 1)}…` : line;
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function duration(ms: number): string {
  return ms < 1_000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1_000).toFixed(1)} s`;
}

/**
 * Lines that say nothing about the code under test: Node's own stack frames, and the fields of an assertion error that
 * repeat its message (`actual` and `expected` are kept).
 */
const noise = /^\s*at (?:async )?(?:\S.* \()?node:|^\s+(?:generatedMessage|code|operator|diff): /;

function printBlocks(failures: readonly string[][]): string[] {
  const out: string[] = [];
  for (const block of failures.slice(0, maxBlocks)) {
    const kept = block.filter(line => !noise.test(line));
    if (out.length) out.push('');
    out.push(...kept.slice(0, blockLines).map(clip));
    if (kept.length > blockLines) out.push(`  … ${kept.length - blockLines} more lines in the log`);
  }
  if (failures.length > maxBlocks) out.push('', `… ${failures.length - maxBlocks} more failures in the log`);
  return out;
}

/**
 * What a worker reads after a command: a first line with the exit code and the time; the counts when a parser knows
 * the runner; the failure blocks; the path of the full log. A passing command with a short output is printed as it is.
 * Without a summary the last 60 lines are printed, or the last 80 when the command failed or no failure block was
 * found. When the exit code is not 0 no line of the wrapper's own says that anything passed.
 */
export function filterOutput(input: FilterInput): string {
  const lines = input.output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const ok = input.exitCode === 0;
  const ended = input.exitCode === null ? `stopped by ${input.signal ?? 'a signal'}` : `exit ${input.exitCode}`;
  const header = `xdev-run: ${input.command} ${ended} in ${duration(input.durationMs)}`;
  const log = `Full log: ${input.logPath} (${lines.length} lines${input.cutBytes ? `; the first ${megabytes(input.cutBytes)} were cut, only the last ${megabytes(logLimitBytes)} are kept` : ''})`;
  const tail = (count: number) => lines.slice(-count).map(clip);
  if (ok && lines.length < shortOutputLines) return [header, ...lines.map(clip), log].join('\n');
  const summary = parseNodeTest(lines) ?? parseVitest(lines) ?? parsePytest(lines);
  if (!summary) {
    const count = ok ? tailLines : failedTailLines;
    return [header, `No test summary found; the last ${Math.min(count, lines.length)} lines of the output:`, ...tail(count), log].join('\n');
  }
  const skipped = summary.skipped ? `, skipped ${summary.skipped}` : '';
  const counts = ok && !summary.failed
    ? `${summary.runner}: passed ${summary.passed} of ${summary.total}${skipped}`
    : `${summary.runner}: failed ${summary.failed} of ${summary.total}${skipped}${!ok && !summary.failed ? `, yet the command ended with ${ended}` : ''}`;
  if (summary.failures.length) return [header, counts, '', ...printBlocks(summary.failures), '', log].join('\n');
  if (ok) return [header, counts, log].join('\n');
  return [header, counts, `No failure block was found; the last ${Math.min(failedTailLines, lines.length)} lines of the output:`, ...tail(failedTailLines), log].join('\n');
}
