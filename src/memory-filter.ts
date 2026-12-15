/**
 * The memory filter (spec 2026-12-15, part 4): text with an email address, an absolute path or the name of an account
 * on this machine is refused. Pure and free of the VS Code API, so the store, the sync paths and scripts/check-memory.cjs
 * use the same code. A finding holds the kind and the position only: the matched text is never returned, so a refusal
 * message cannot repeat a secret into a chat line.
 */

export type MemoryFindingKind = 'email' | 'path-windows' | 'path-home' | 'path-posix' | 'account';

export interface MemoryFinding {
  kind: MemoryFindingKind;
  /** Index of the first character of the match in the text, from 0. The refusal message says `offset + 1`. */
  offset: number;
  /** The line of the match, from 1. */
  line: number;
}

export interface MemoryFilterContext {
  /**
   * What names an account on this machine: display names, ids, profile folder UUIDs and the OS user name. Names under
   * 3 characters are not checked (spec Q8). The host supplies the list, so this file stays free of `vscode`.
   */
  accountNames?: readonly string[];
}

/** The shortest account name that is checked. */
export const minAccountNameLength = 3;

// A first `/` or `~` of a POSIX or home path is matched only after one of these (or at the start of the text).
const boundary = String.raw`(?<![^\s(\[{<"'\`=,;|])`;
const segment = String.raw`[\w.$%~@+-]`;
const systemRoots = 'etc|usr|var|opt|mnt|srv|proc|snap|private|Library|Applications|Volumes|tmp|bin|sbin|lib|dev';

const rules: { kind: MemoryFindingKind; pattern: RegExp }[] = [
  { kind: 'path-windows', pattern: /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/g },
  { kind: 'path-windows', pattern: /\\\\[^\s\\/]+\\[^\s\\]/g },
  { kind: 'path-windows', pattern: /%(?:USERPROFILE|APPDATA|LOCALAPPDATA|HOME)%/gi },
  { kind: 'path-windows', pattern: /file:\/\/\//gi },
  // The local part is at most 64 characters and a label at most 63 (RFC 5321), so a long run without "@" is scanned in linear time.
  { kind: 'email', pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,63}(?![A-Za-z0-9-])/g },
  { kind: 'path-home', pattern: new RegExp(String.raw`${boundary}/(?:Users|home|root|[A-Za-z]/Users)/${segment}`, 'g') },
  { kind: 'path-home', pattern: new RegExp(String.raw`${boundary}/root(?![\w-]|\.\w)`, 'g') },
  { kind: 'path-home', pattern: new RegExp(String.raw`${boundary}~/`, 'g') },
  { kind: 'path-home', pattern: /\$(?:HOME(?![\w])|\{HOME\})/g },
  { kind: 'path-posix', pattern: new RegExp(String.raw`${boundary}/(?:${systemRoots})/${segment}`, 'g') }
];

// Shell redirection in a note about a command is not a leak.
const deviceNames = /^\/dev\/(?:null|stdout|stderr|stdin|zero|urandom)(?![\w/-]|\.\w)/;

// An ssh remote (`git@host:path`, `git@host/path`) and the names RFC 2606 keeps for examples and tests.
const exampleHosts = /(?:^|\.)example\.(?:com|org|net)$|\.(?:test|example|invalid|localhost)$/;

function emailAllowed(match: string, after: string): boolean {
  const at = match.lastIndexOf('@');
  if (match.slice(0, at).toLowerCase() === 'git' && /^[:/]/.test(after)) return true;
  return exampleHosts.test(match.slice(at + 1).toLowerCase());
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function accountPattern(names: readonly string[]): RegExp | undefined {
  // A name that is not text (undefined, null, a number) is skipped, never turned into the word "undefined".
  const usable = [...new Set(names.filter((name): name is string => typeof name === 'string').map(name => name.trim().replace(/\s+/g, ' ')).filter(name => name.length >= minAccountNameLength))]
    .sort((a, b) => b.length - a.length);
  if (!usable.length) return undefined;
  const words = usable.map(name => escape(name).replace(/ /g, String.raw`\s+`)).join('|');
  return new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:${words})(?![\p{L}\p{N}_])`, 'giu');
}

/** What the text holds that must not go into a committed memory file, in order of position; `[]` when nothing. */
export function checkMemoryText(text: string, context: MemoryFilterContext = {}): MemoryFinding[] {
  if (typeof text !== 'string' || !text) return [];
  const found: { kind: MemoryFindingKind; offset: number; end: number }[] = [];
  for (const { kind, pattern } of rules) {
    for (const match of text.matchAll(pattern)) {
      const offset = match.index ?? 0, end = offset + match[0].length;
      if (kind === 'email' && emailAllowed(match[0], text.slice(end))) continue;
      if (kind === 'path-posix' && deviceNames.test(text.slice(offset))) continue;
      found.push({ kind, offset, end });
    }
  }
  const accounts = accountPattern(context.accountNames ?? []);
  if (accounts) for (const match of text.matchAll(accounts)) found.push({ kind: 'account', offset: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  // One finding for one stretch of text: a match that starts inside an earlier one (`/Users/jo` in `C:/Users/jo`) is dropped.
  found.sort((a, b) => a.offset - b.offset || b.end - a.end);
  const result: MemoryFinding[] = [];
  let reached = -1;
  for (const item of found) {
    if (item.offset < reached) continue;
    reached = item.end;
    result.push({ kind: item.kind, offset: item.offset, line: 1 + countNewlines(text, item.offset) });
  }
  return result;
}

function countNewlines(text: string, end: number): number {
  let count = 0;
  for (let at = text.indexOf('\n'); at >= 0 && at < end; at = text.indexOf('\n', at + 1)) count += 1;
  return count;
}

const kindWords: Record<MemoryFindingKind, string> = {
  email: 'an email address',
  'path-windows': 'an absolute Windows path',
  'path-home': 'a home folder path',
  'path-posix': 'a path to a system folder',
  account: 'the name of an account on this machine'
};

/** What a finding is, for a message or a script's line. */
export function memoryKindWords(kind: MemoryFindingKind): string {
  return kindWords[kind];
}

/**
 * The message for a refused text: the kind and the position of the first finding, never the matched text, and a way out.
 * Empty when there is no finding.
 */
export function memoryRefusal(findings: readonly MemoryFinding[]): string {
  const first = findings[0];
  if (!first) return '';
  const more = findings.length - 1;
  return `This memory note was not saved: it contains ${kindWords[first.kind]} (character ${first.offset + 1})${more > 0 ? `, and ${more} more problem${more === 1 ? '' : 's'}` : ''}. `
    + 'Write it without it, for example with <home> or <drive>, and add it again.';
}
