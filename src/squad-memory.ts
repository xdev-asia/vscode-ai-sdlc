import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Memento } from './host-types';
import { checkMemoryText, memoryRefusal } from './memory-filter';
import { FolderBackend, duplicateKey, noteForFile, nodeMemoryFolderFs, type DuplicateNote, type MemoryFolderResolution, type NotePatch, type NotRead, type StoredNote } from './memory-folder';
import { noteHash } from './note-hash';
import { roles, type Role } from './squad';

/**
 * What was done in Squad to the notes of a memory folder, by id: see `SquadMemory.marks`. `removed`: the hash of the text that was there,
 * empty when it is not known. `edited`: for each text a person left, on whichever branch, its hash and the one of the text they began with.
 * `gone`: files that left by themselves.
 */
export interface MemoryMarks { removed: Record<string, string>; edited: Record<string, { from: string; to: string }[]>; dismissed: string[]; gone: string[] }

export interface MemoryNote {
  id: string;
  text: string;
  source: string;
  pinned: boolean;
  time: number;
  /** Where the note applies. A note with none of these four is general and goes to every step. */
  repo?: string;
  paths?: string[];
  roles?: Role[];
  tags?: string[];
}

/** What a step, Lead or a workflow stage is about, for `selectNotes` (xdevAi.squad.memorySelection 'relevant'). */
export interface MemoryQuery {
  /** The repository the step works in; absent for a single-folder workspace and for Lead. */
  repo?: string;
  role?: Role;
  /** The brief or the request. */
  task?: string;
  /** The files the step changed or read about. */
  files?: readonly string[];
  /** The repositories Lead plans for: a note of one of them scores, a note of another is not left out. */
  repositories?: readonly string[];
}

const storageKey = 'squadMemory.v1';
/** The notes that were deleted in a memory folder here, the newest of them. */
const removedKey = 'squadMemoryDeleted.v1';
const editedKey = 'squadMemoryEdits.v1';
const dismissedKey = 'squadMemoryDismissed.v1';
const marksLimit = 1_000;
export const memoryTextLimit = 300;
export const noteLimit = 200;
const contextLimit = 3_000;
export const memoryCharsMin = 500;
export const memoryCharsMax = 12_000;
export const memoryPathLimit = 5;
export const memoryTagLimit = 5;
export const memoryTagLength = 24;
/** The most `*` and `?` in one path glob. */
export const memoryWildcardLimit = 8;
const memoryFieldLength = 200;
/** The most path prefixes a note gets from the files of the step that wrote it. */
const scopePathLimit = 3;
const oldAfterMs = 90 * 86_400_000;
const wordPoints = 2;
const wordPointsMax = 6;
const minWord = 4;

/** `xdevAi.squad.memoryChars`: a whole number from 500 to 12,000, 3,000 when it is not a number. */
export function memoryCharsOf(value: unknown): number {
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.max(memoryCharsMin, Math.min(memoryCharsMax, Math.floor(number))) : contextLimit;
}

/** Finds the folder note a Memento note already has: the same id (or `from`), or the same words and scope, as the backend's duplicate rule. */
function copyFinder(present: readonly StoredNote[]): (note: MemoryNote) => StoredNote | undefined {
  const byId = new Map<string, StoredNote>();
  const byKey = new Map<string, StoredNote>();
  for (const note of present) {
    byId.set(note.id, note);
    if (note.from) byId.set(note.from, note);
    const key = duplicateKey(note);
    // A pinned copy is the one a pin should go to; an unpinned one is the one housekeeping keeps otherwise.
    if (!byKey.has(key) || (note.pinned && !byKey.get(key)!.pinned)) byKey.set(key, note);
  }
  return note => byId.get(note.id) ?? byKey.get(duplicateKey(note));
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function memoryText(input: unknown): string {
  if (typeof input !== 'string') throw new Error('Enter a memory note.');
  const text = input.replace(/\s+/g, ' ').trim();
  if (!text || text.length > memoryTextLimit) throw new Error(`A memory note has 1 to ${memoryTextLimit} characters.`);
  return text;
}

const empty = (input: unknown) => input === null || input === undefined;

/** The repository of a note: up to 200 characters; empty clears it. */
function memoryRepo(input: unknown): string | undefined {
  if (empty(input)) return undefined;
  if (typeof input !== 'string') throw new Error('A memory note\'s repository is text.');
  const repo = input.trim();
  if (repo.length > memoryFieldLength) throw new Error(`A memory note's repository has up to ${memoryFieldLength} characters.`);
  return repo || undefined;
}

/** Globs relative to the repository: at most 5, each up to 200 characters, none that leaves it (`..`, an absolute path). */
function memoryPaths(input: unknown): string[] | undefined {
  if (empty(input)) return undefined;
  if (!Array.isArray(input)) throw new Error('A memory note\'s paths are a list of globs.');
  if (input.length > memoryPathLimit) throw new Error(`A memory note has up to ${memoryPathLimit} paths.`);
  const globs: string[] = [];
  for (const item of input) {
    const glob = typeof item === 'string' ? item.trim().replace(/\\/g, '/') : '';
    if (!glob || glob.length > memoryFieldLength) throw new Error(`A path is 1 to ${memoryFieldLength} characters.`);
    if (glob.startsWith('/') || /^[A-Za-z]:/.test(glob) || glob.includes('\0') || glob.split('/').includes('..')) throw new Error('A path stays inside the repository: no "..", no absolute path.');
    if ((glob.match(/[*?]/g)?.length ?? 0) > memoryWildcardLimit) throw new Error(`A path has up to ${memoryWildcardLimit} wildcards (* or ?).`);
    if (!globs.includes(glob)) globs.push(glob);
  }
  return globs.length ? globs : undefined;
}

function memoryRoles(input: unknown): Role[] | undefined {
  if (empty(input)) return undefined;
  if (!Array.isArray(input)) throw new Error('A memory note\'s roles are a list.');
  const names: Role[] = [];
  for (const item of input) {
    const role = roles.find(candidate => candidate === item);
    if (!role) throw new Error(`A role is one of ${roles.join(', ')}.`);
    if (!names.includes(role)) names.push(role);
  }
  return names.length ? names : undefined;
}

function memoryTags(input: unknown): string[] | undefined {
  if (empty(input)) return undefined;
  if (!Array.isArray(input)) throw new Error('A memory note\'s tags are a list.');
  if (input.length > memoryTagLimit) throw new Error(`A memory note has up to ${memoryTagLimit} tags.`);
  const tags: string[] = [];
  for (const item of input) {
    const tag = typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '';
    if (!tag || tag.length > memoryTagLength) throw new Error(`A tag is 1 to ${memoryTagLength} characters.`);
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags.length ? tags : undefined;
}

/** The value of a check, or undefined when the check refuses it. */
function lenient<T>(check: (input: unknown) => T | undefined, input: unknown): T | undefined {
  try {
    return check(input);
  } catch {
    return undefined;
  }
}

/** A list field of a note from a sync folder: the items that pass the check are kept, the others dropped, and only the first `max` stay. */
function lenientList<T>(check: (input: unknown) => T[] | undefined, input: unknown, max: number): T[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const kept = input.flatMap(item => lenient(check, [item]) ?? []);
  return lenient(check, kept.slice(0, max));
}

function setField<K extends 'repo' | 'paths' | 'roles' | 'tags'>(note: MemoryNote, key: K, value: MemoryNote[K] | undefined): void {
  if (value === undefined) delete note[key];
  else note[key] = value;
}

// English only: notes and tasks in another language get no stop-word filtering, so their short common words count as shared words.
const stopWords = new Set(('about above after again also always before being between both come could does done each else even ever from have here '
  + 'into just like make many more most much must never next only other over same should since some such than that their them then there these '
  + 'they this those through under until very want were what when where which while will with without would your yours').split(' '));

/** The words of a text that can tell one task from another: lower case, at least 4 letters, not a stop word. */
export function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (word.length >= minWord && !stopWords.has(word)) words.add(word);
  }
  return words;
}

/** The points a text earns for the words it shares with a task: 2 for each, up to 6. The word part of `selectNotes`, also used to find a plan template. */
export function wordScore(taskWords: ReadonlySet<string>, text: string): number {
  if (!taskWords.size) return 0;
  let shared = 0;
  for (const word of wordsOf(text)) if (taskWords.has(word)) shared++;
  return Math.min(wordPointsMax, shared * wordPoints);
}

/** Whether `path` is matched by `glob`: `*` and `?` inside a name, `**` across folders; a name with no wildcard also holds what is below it. */
export function matchGlob(glob: string, path: string): boolean {
  const pattern = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const target = path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!pattern) return false;
  if (!/[*?]/.test(pattern)) {
    const folder = pattern.replace(/\/+$/, '');
    return target === folder || target.startsWith(`${folder}/`);
  }
  // By path segments: a `**` segment is any number of folders, and repeated ones are one. No regular expression, so no backtracking blow-up.
  const parts: string[] = [];
  for (const part of pattern.split('/')) {
    if (part && !(part === '**' && parts[parts.length - 1] === '**')) parts.push(part);
  }
  const names = target.split('/').filter(Boolean);
  const failed = new Set<number>();
  const from = (g: number, n: number): boolean => {
    if (g === parts.length) return n === names.length;
    if (parts[g] === '**') {
      if (g === parts.length - 1) return n < names.length;
      const key = g * (names.length + 1) + n;
      if (failed.has(key)) return false;
      for (let skip = n; skip <= names.length; skip++) if (from(g + 1, skip)) return true;
      failed.add(key);
      return false;
    }
    return n < names.length && nameMatches(parts[g], names[n]) && from(g + 1, n + 1);
  };
  return from(0, 0);
}

/** One path part against a pattern with `*` and `?`, in O(pattern x name) and without nested repeats. */
function nameMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === '?' || (pattern[p] !== '*' && pattern[p] === name[n]))) { p++; n++; }
    else if (p < pattern.length && pattern[p] === '*') { star = p++; mark = n; }
    else if (star >= 0) { p = star + 1; n = ++mark; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

/**
 * The globs a note gets from the files a step changed: the folder of each file as `folder/**`, at most three. More
 * than three folders are cut to their first two path parts, then to the first one, and the most used are kept.
 * A file in the repository's root gives none.
 */
export function pathPrefixes(files: readonly string[]): string[] {
  const folders = files
    .map(file => file.trim().replace(/\\/g, '/').replace(/^\.\//, '').split('/').slice(0, -1))
    .filter(parts => parts.length && parts.every(part => part && part !== '..' && part !== '.') && !/^[A-Za-z]:$/.test(parts[0]));
  for (const depth of [Infinity, 2, 1]) {
    const counts = new Map<string, number>();
    for (const parts of folders) {
      const folder = parts.slice(0, depth).join('/');
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
    if (counts.size <= scopePathLimit || depth === 1) {
      return [...counts].sort((a, b) => b[1] - a[1]).slice(0, scopePathLimit).map(([folder]) => `${folder}/**`)
        .filter(glob => glob.length <= memoryFieldLength);
    }
  }
  return [];
}

/** The paths a task names in its own words, as `src/billing/tax.ts` or `src/auth/`. */
function pathsIn(task: string): string[] {
  return task.match(/[\w@.~-]+(?:[\\/][\w@.~-]+)+/g) ?? [];
}

const hasScope = (note: MemoryNote) => !!(note.repo || note.paths?.length || note.roles?.length || note.tags?.length);

/**
 * The notes a task gets, as lines of text, within `limit` characters (a note that does not fit is skipped, never cut).
 * Pinned notes come first, newest first, except a pinned note of another repository. The rest are scored
 * (+4 a path glob matches a changed file or a path in the task, +3 the repository, +2 for each word shared with the
 * task up to 6 points, +1 the role, -1 for a note over 90 days old); a note of another repository, or of other roles, is
 * left out. Those that scored come first, then general notes newest first, then the notes whose metadata did not match.
 * With no query, or when no note has any metadata, this is the order of old: pinned first, then newest first.
 */
export function selectNotes(notes: readonly MemoryNote[], query: MemoryQuery | undefined, limit = contextLimit, now = Date.now()): string[] {
  const newest = (a: MemoryNote, b: MemoryNote) => b.time - a.time;
  const useQuery = !!query && notes.some(hasScope);
  // A project of one repository (Lead's list names one) is that repository; with no repository at all, a note of a repository is left out.
  const repo = query?.repo ?? (query?.repositories?.length === 1 ? query.repositories[0] : undefined);
  const mismatch = (note: MemoryNote) => !!note.repo && (repo ? note.repo !== repo && !query?.repositories?.includes(note.repo) : !query?.repositories?.includes(note.repo));
  const otherRole = (note: MemoryNote) => !!query?.role && !!note.roles?.length && !note.roles.includes(query.role);
  const left = (note: MemoryNote) => useQuery && (mismatch(note) || otherRole(note));
  const pinned = notes.filter(note => note.pinned && !left(note)).sort(newest);
  const rest = notes.filter(note => !note.pinned && !left(note));
  let ordered: MemoryNote[];
  if (!useQuery) ordered = [...pinned, ...rest.sort(newest)];
  else {
    const files = [...(query!.files ?? []), ...pathsIn(query!.task ?? '')];
    const taskWords = wordsOf(query!.task ?? '');
    const scored: { note: MemoryNote; score: number }[] = [];
    const general: MemoryNote[] = [];
    const unmatched: MemoryNote[] = [];
    for (const note of rest) {
      let score = 0;
      if (note.paths?.some(glob => files.some(file => matchGlob(glob, file)))) score += 4;
      if (note.repo && (note.repo === repo || query!.repositories?.includes(note.repo))) score += 3;
      score += wordScore(taskWords, `${note.tags?.join(' ') ?? ''} ${note.text}`);
      if (query!.role && note.roles?.includes(query!.role)) score += 1;
      if (score > 0) scored.push({ note, score: score - (now - note.time > oldAfterMs ? 1 : 0) });
      else (hasScope(note) ? unmatched : general).push(note);
    }
    scored.sort((a, b) => b.score - a.score || newest(a.note, b.note));
    ordered = [...pinned, ...scored.map(item => item.note), ...general.sort(newest), ...unmatched.sort(newest)];
  }
  const lines: string[] = [];
  let size = 0;
  for (const note of ordered) {
    if (size + note.text.length > limit) continue;
    lines.push(note.text);
    size += note.text.length;
  }
  return lines;
}

/**
 * Shared Squad memory: short durable notes that every agent receives with its task.
 * Pinned notes come first; the rest are newest first, or, with a query, those that fit the task first (`selectNotes`),
 * cut to a character budget so the memory never grows the prompt without bound.
 */
export interface SquadMemoryOptions {
  /** Where the project memory folder is now (`resolveMemoryFolder`), asked at every call. Not `ok`, or not given: the Memento, as of old. */
  folder?: () => MemoryFolderResolution;
  /** What names an account on this machine, for the filter. Asked only when a folder is the store. */
  accountNames?: () => Promise<readonly string[]>;
  /**
   * The ids of the folder notes this machine has seen, kept where it survives a restart (workspace state): a seen id whose file
   * is gone, and that `remove()` did not delete, counts as gone (`goneCount()`), so a lost untracked file is noticed.
   */
  seen?: { get(): string[]; set(ids: string[]): void };
}

/** What `move()` did: how many notes became files, those the filter refused (the kind and position, never the text), and how many already had a file. */
export interface MoveResult {
  moved: number;
  refused: { id: string; reason: string }[];
  skipped: number;
}

/** What `listing()` gives: the notes a step may get, the notes of a folder the filter holds back, and the files that are not notes. */
export interface MemoryListing {
  notes: MemoryNote[];
  refused: { note: MemoryNote; reason: string }[];
  notRead: NotRead[];
  duplicates: DuplicateNote[];
}

export interface AddCheckedResult {
  added: number;
  /** One per text the filter refused: what it found, never the matched text. */
  refused: { reason: string }[];
  /** How many old notes were removed to stay within 200. */
  pruned: number;
}

type EditInput = { text?: unknown; pinned?: unknown; repo?: unknown; paths?: unknown; roles?: unknown; tags?: unknown };

/** The fields of an edit, checked by the limits of a note. A field left out is undefined; an empty one is `{ value: undefined }`. */
function editFields(input: EditInput) {
  const text = input.text !== undefined ? memoryText(input.text) : undefined;
  const fields = {
    repo: input.repo !== undefined ? { value: memoryRepo(input.repo) } : undefined,
    paths: input.paths !== undefined ? { value: memoryPaths(input.paths) } : undefined,
    roles: input.roles !== undefined ? { value: memoryRoles(input.roles) } : undefined,
    tags: input.tags !== undefined ? { value: memoryTags(input.tags) } : undefined
  };
  return { text, fields };
}

/** The first reason one of these texts may not go into a committed file, or undefined. The note text is checked first. */
function refusalOf(fields: { text?: string; source?: string; repo?: string; paths?: readonly string[]; tags?: readonly string[] }, accountNames: readonly string[]): string | undefined {
  for (const value of [fields.text, fields.source, fields.repo, ...(fields.paths ?? []), ...(fields.tags ?? [])]) {
    const findings = value ? checkMemoryText(value, { accountNames }) : [];
    if (findings.length) return memoryRefusal(findings);
  }
  return undefined;
}

/** How the message of a refused note begins (`memoryRefusal`), to tell a refusal from another error. */
export const refusalStart = 'This memory note was not saved';

/** What a refusal found, as the words of its message ("an absolute Windows path"); never the matched text. */
export function refusalWords(reason: string): string {
  return /it contains (.+?) \(character/.exec(reason)?.[1] ?? 'something that may not be saved';
}

/**
 * The one chat line for the notes a step or a turn could not save, or undefined when none was refused. It names what was
 * found, never the text: "1 memory note was not saved: it contains an absolute Windows path".
 */
export function refusedLine(refused: readonly { reason: string }[]): string | undefined {
  if (!refused.length) return undefined;
  const found = [...new Set(refused.map(item => refusalWords(item.reason)))].join(', ');
  return refused.length === 1 ? `1 memory note was not saved: it contains ${found}` : `${refused.length} memory notes were not saved: they contain ${found}`;
}

/** What a person reads when an add pruned the folder to 200 notes, or undefined when it removed none. */
export function prunedLine(pruned: number): string | undefined {
  if (!pruned) return undefined;
  return pruned === 1 ? `1 old note was removed to stay within ${noteLimit}` : `${pruned} old notes were removed to stay within ${noteLimit}`;
}

/**
 * What Move reports: "Moved 3 notes; 2 stay local: an email address". The kinds the filter found, never the matched text; the
 * per-note reason with its position is in the Memory view.
 */
export function movedLine(result: MoveResult): string {
  const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
  if (!result.moved && !result.refused.length && !result.skipped) return 'No local notes to move.';
  const found = [...new Set(result.refused.map(item => refusalWords(item.reason)))].join(', ');
  return [
    `Moved ${result.moved} ${plural(result.moved, 'note', 'notes')}`,
    result.refused.length ? `; ${result.refused.length} ${plural(result.refused.length, 'stays', 'stay')} local: ${found}` : '',
    result.skipped ? `${result.refused.length ? ',' : ';'} ${result.skipped} already ${plural(result.skipped, 'has', 'have')} a file` : ''
  ].join('');
}

/** Runs `run` once, `ms` after the last `call()`: a pull of ten files is ten file events and one reload. `dispose` drops a call that is waiting. */
export function debounced(run: () => void, ms: number): { call(): void; dispose(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    call() {
      clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; run(); }, ms);
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/** The line a sync summary adds for the notes a folder store refused, or undefined when none: "2 memory notes refused: <reason>". */
export function refusedSummary(reasons: readonly string[]): string | undefined {
  if (!reasons.length) return undefined;
  const found = [...new Set(reasons.map(refusalWords))].join(', ');
  return `${reasons.length} memory note${reasons.length === 1 ? '' : 's'} refused: ${found}`;
}

/** Why `<folder>/squad` may not be used though the folder resolved: a link or junction is never followed, and a file is no folder. */
function squadProblem(squad: string): string | undefined {
  try {
    const found = nodeMemoryFolderFs.lstat(squad);
    if (!found) return undefined;
    if (found.isSymbolicLink()) return 'the squad folder is a symbolic link or a junction';
    if (!found.isDirectory()) return 'the squad folder is a file, not a folder';
    return undefined;
  } catch (error) {
    return `the squad folder cannot be checked (${(error as NodeJS.ErrnoException)?.code ?? 'error'})`;
  }
}

/** A note as `read()` has always given it: no `from`, no unknown keys. */
function plain(note: StoredNote): MemoryNote {
  const copy: MemoryNote = { id: note.id, text: note.text, source: note.source, pinned: note.pinned, time: note.time };
  if (note.repo) copy.repo = note.repo;
  if (note.paths) copy.paths = [...note.paths];
  if (note.roles) copy.roles = [...note.roles];
  if (note.tags) copy.tags = [...note.tags];
  return copy;
}

export class SquadMemory {
  private writes = Promise.resolve();
  private readonly backends = new Map<string, FolderBackend>();
  /** The account names of the last write or `reload()`: `read()` is synchronous, so it filters a file with these. */
  private names: readonly string[] = [];
  private readonly checked = new WeakMap<StoredNote, { names: readonly string[]; reason?: string }>();

  constructor(private readonly storage: Memento, private readonly options: SquadMemoryOptions = {}) {}

  /** The notes a step may get, newest first. With a folder, a file the filter would refuse is not among them. */
  read(): MemoryNote[] {
    const backend = this.backend();
    if (!backend) return this.storage.get<MemoryNote[]>(storageKey) ?? [];
    return backend.read().filter(note => !this.reasonFor(note)).map(plain);
  }

  /** The folder backend of this call, or undefined for the Memento. One backend is kept for each folder. */
  private backend(): FolderBackend | undefined {
    const resolution = this.options.folder?.();
    if (resolution?.status !== 'ok') return undefined;
    const squad = join(resolution.folder, 'squad');
    if (squadProblem(squad)) return undefined;
    let backend = this.backends.get(squad);
    if (!backend) this.backends.set(squad, backend = new FolderBackend(squad));
    return backend;
  }

  /**
   * Why a folder that resolved is not used: its `squad` folder is a link or a junction, or not a folder. Then the Memento is
   * the store, as for a refused value. Undefined when the folder is usable, off, or not given.
   */
  folderProblem(): string | undefined {
    const resolution = this.options.folder?.();
    return resolution?.status === 'ok' ? squadProblem(join(resolution.folder, 'squad')) : undefined;
  }

  /** A write that was queued while `squad` became a link goes nowhere. */
  private guard(backend: FolderBackend): void {
    const problem = squadProblem(backend.squadFolder);
    if (problem) throw new Error(`Memory notes were not written: ${problem}.`);
  }

  /** Why the filter holds a note of the folder back, with the account names known now. */
  private reasonFor(note: StoredNote): string | undefined {
    const known = this.checked.get(note);
    if (known && known.names === this.names) return known.reason;
    const reason = refusalOf(note, this.names);
    this.checked.set(note, { names: this.names, reason });
    return reason;
  }

  private async loadNames(): Promise<readonly string[]> {
    if (this.options.accountNames) {
      const names = await this.options.accountNames();
      // The same list keeps the same array, so what `reasonFor` worked out for a note is kept.
      if (names.length !== this.names.length || names.some((name, index) => name !== this.names[index])) this.names = [...names];
    }
    return this.names;
  }

  /** The folder read again (what `git pull` brought) and the account names asked again; nothing for the Memento. */
  async reload(): Promise<void> {
    const backend = this.backend();
    if (!backend) return;
    await this.loadNames();
    backend.reload();
    this.markSeen(backend);
  }

  /** Adds the ids of the notes now in the folder to the seen store; an id that left it stays there, which is what makes it gone. */
  private markSeen(backend: FolderBackend): void {
    const seen = this.options.seen;
    if (!seen) return;
    const known = seen.get();
    const added = backend.read().map(note => note.id).filter(id => !known.includes(id));
    if (added.length) seen.set([...known, ...added]);
  }

  private forget(ids: readonly string[]): void {
    const seen = this.options.seen;
    if (!seen || !ids.length) return;
    const known = seen.get();
    if (known.some(id => ids.includes(id))) seen.set(known.filter(id => !ids.includes(id)));
  }

  /**
   * How many notes this machine saw in the folder whose file is gone now, though no `remove()` here deleted it (a branch switch,
   * a stash, a bad merge). Counted as of the last `reload()`; 0 with the folder off. A file that comes back is no longer counted.
   */
  goneCount(): number {
    const backend = this.backend();
    if (!backend || !this.options.seen) return 0;
    return this.goneIds(backend).length;
  }

  /**
   * The notes of the Memento that have no file: no note of the folder has their id, in `id` or `from`. Pinned first, then newest
   * first. Empty with the folder off. The Memento is read as it is: it is never cleared, and the filter has not seen these notes.
   */
  localOnly(): MemoryNote[] {
    const backend = this.backend();
    if (!backend) return [];
    const copies = copyFinder(backend.read());
    return this.mementoNotes(note => !copies(note));
  }

  /** The seen ids that have no file now: the notes this machine saw in the folder and lost. */
  private goneIds(backend: FolderBackend): string[] {
    const present = new Set<string>();
    for (const note of backend.read()) { present.add(note.id); if (note.from) present.add(note.from); }
    return (this.options.seen?.get() ?? []).filter(id => !present.has(id));
  }

  /** Hides the "gone" line: the gone ids leave the seen list. Deletes and restores nothing; a sync with the team may bring these notes again. */
  dismissGone(): void {
    const backend = this.backend();
    if (!backend) return;
    const gone = this.goneIds(backend);
    this.forget(gone);
    if (gone.length) void this.dismiss(gone);
  }

  /** Why a note could not become a file (the filter, a control character, the length of its text), or undefined. One check for `move` and the list. */
  private problemOf(note: MemoryNote, names: readonly string[]): string | undefined {
    const reason = refusalOf({ text: note.text, source: String(note.source ?? '').slice(0, 40), repo: note.repo, paths: note.paths, tags: note.tags }, names);
    if (reason) return reason;
    try {
      noteForFile({ text: note.text });
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : 'This memory note cannot be saved.';
    }
  }

  /** Deletes a note that is only in the Memento (the folder is the store and it has no file). The folder is never touched. */
  removeLocal(id: unknown): Promise<number> {
    const backend = this.backend();
    return this.enqueue(async () => {
      if (!backend || typeof id !== 'string' || !this.localOnly().some(note => note.id === id)) throw new Error('This memory note is no longer available.');
      const notes = (this.storage.get<MemoryNote[]>(storageKey) ?? []).filter(note => note.id !== id);
      await this.storage.update(storageKey, structuredClone(notes));
      return 0;
    });
  }

  /** Whether `id` is a note that is only in the Memento: it goes to `editLocal`, not to `edit`. */
  isLocal(id: unknown): boolean {
    return typeof id === 'string' && this.localOnly().some(note => note.id === id);
  }

  /**
   * What the Memory view lists as "local, not moved": each local-only note with the reason the filter would refuse it now (what
   * `move()` would say: the kind and the position, never the matched text), pinned first. A note that passes has no `reason`.
   * The account names are the ones the last `reload()` or write knew.
   */
  localState(): { id: string; text: string; pinned: boolean; reason?: string }[] {
    return this.localOnly().map(note => {
      const reason = this.problemOf(note, this.names);
      return { id: note.id, text: note.text, pinned: note.pinned, ...(reason ? { reason } : {}) };
    });
  }

  /** Copies of the Memento notes that pass `keep`, pinned first, then newest first. */
  private mementoNotes(keep: (note: MemoryNote) => boolean): MemoryNote[] {
    return (this.storage.get<MemoryNote[]>(storageKey) ?? []).filter(keep)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time)
      .map(note => structuredClone(note));
  }

  /**
   * Writes the local-only notes (those of `ids`, or all) as files, each through the filter with the account names. A note that
   * passes keeps its id, pin, time and scope; one the filter refuses is not written and is returned with its reason; one that has a
   * file already (by id, or by the same text, which the next write would delete as a duplicate) is skipped. The Memento is not changed.
   * Throws when the folder is not the store.
   */
  move(ids?: readonly string[]): Promise<MoveResult> {
    const backend = this.backend();
    if (!backend) {
      const resolution = this.options.folder?.();
      const why = this.folderProblem()
        ?? (resolution?.status === 'refused' ? resolution.reason : resolution?.status === 'off' ? (resolution.reason ?? 'no memory folder is set') : 'no memory folder is set');
      return Promise.reject(new Error(`Memory notes were not moved: ${why.replace(/\.+$/, '')}.`));
    }
    return this.enqueue(async () => {
      this.guard(backend);
      const names = await this.loadNames();
      const result: MoveResult = { moved: 0, refused: [], skipped: 0 };
      // Named ids that already have a file are counted as skipped; all notes are the local-only ones.
      const wanted = ids ? new Set(ids) : undefined;
      // A pinned note whose words a file already has is "in the folder", but its pin must not be lost: the folder copy gets it.
      for (const local of this.mementoNotes(note => note.pinned && (!wanted || wanted.has(note.id)))) {
        const copy = copyFinder(backend.read())(local);
        if (copy && copy.id !== local.id && copy.from !== local.id && !copy.pinned) await backend.edit(copy.id, { pinned: true });
      }
      for (const local of wanted ? this.mementoNotes(note => wanted.has(note.id)) : this.localOnly()) {
        if (copyFinder(backend.read())(local)) {
          result.skipped++;
          continue;
        }
        const reason = this.problemOf(local, names);
        if (reason) {
          result.refused.push({ id: local.id, reason });
          continue;
        }
        try {
          await backend.add({ id: local.id, text: local.text, source: local.source, pinned: local.pinned, time: local.time, repo: local.repo, paths: local.paths, roles: local.roles, tags: local.tags });
        } catch (error) {
          // A text a file cannot hold (a control character): the person rewords it, as for a refusal.
          if (error instanceof Error && /control character|1 to \d+ characters/.test(error.message)) { result.refused.push({ id: local.id, reason: error.message }); continue; }
          throw error;
        }
        result.moved++;
      }
      return result;
    });
  }

  /**
   * Changes a note that is only in the Memento while the folder is the store: `text` (checked by the limits of a note and, with
   * the folder on, by the filter) or `pinned`. A note that has a file is changed with `edit` instead.
   */
  editLocal(id: unknown, input: { text?: unknown; pinned?: unknown }): Promise<number> {
    const backend = this.backend();
    return this.enqueue(async () => {
      if (backend) this.guard(backend);
      const { text } = editFields({ text: input.text });
      const notes = structuredClone(this.storage.get<MemoryNote[]>(storageKey) ?? []);
      const target = notes.find(note => note.id === id);
      if (!target || (backend && !this.localOnly().some(note => note.id === id))) throw new Error('This memory note is no longer available.');
      if (backend && text !== undefined) {
        const reason = refusalOf({ text }, await this.loadNames());
        if (reason) throw new Error(reason);
      }
      if (text !== undefined) target.text = text;
      if (typeof input.pinned === 'boolean') target.pinned = input.pinned;
      await this.storage.update(storageKey, notes);
      return 0;
    });
  }

  /** The notes, the ones the filter holds back with the reason, the files that are not notes, and the duplicates. */
  listing(): MemoryListing {
    const backend = this.backend();
    if (!backend) return { notes: this.read(), refused: [], notRead: [], duplicates: [] };
    const listing: MemoryListing = { notes: [], refused: [], notRead: backend.notRead.slice(), duplicates: backend.duplicates.slice() };
    for (const note of backend.read()) {
      const reason = this.reasonFor(note);
      if (reason) listing.refused.push({ note: plain(note), reason });
      else listing.notes.push(plain(note));
    }
    return listing;
  }

  /** `context(limit)` as of old still works: a number alone is the limit. */
  context(query?: MemoryQuery | number, limit = contextLimit): string[] {
    return typeof query === 'number' ? selectNotes(this.read(), undefined, query) : selectNotes(this.read(), query, limit);
  }

  /** The number of notes added; `addChecked` says what was refused and pruned too. */
  async add(texts: readonly string[], source: string, scope?: { repo?: string; files?: readonly string[] }): Promise<number> {
    return (await this.addChecked(texts, source, scope)).added;
  }

  /** `scope`: where the step that wrote the notes worked, its repository and the files it changed (or read about). */
  addChecked(texts: readonly string[], source: string, scope?: { repo?: string; files?: readonly string[] }): Promise<AddCheckedResult> {
    const backend = this.backend();
    if (!backend) return this.addToMemento(texts, source, scope).then(added => ({ added, refused: [], pruned: 0 }));
    // A repository name over the limit is cut, not dropped: see `addToMemento`.
    const repo = typeof scope?.repo === 'string' ? lenient(memoryRepo, scope.repo.trim().slice(0, memoryFieldLength)) : undefined;
    const paths = scope?.files?.length ? pathPrefixes(scope.files) : [];
    return this.enqueue(async () => {
      this.guard(backend);
      const names = await this.loadNames();
      const result: AddCheckedResult = { added: 0, refused: [], pruned: 0 };
      for (const input of texts) {
        let text: string;
        try {
          text = memoryText(input);
          noteForFile({ text });
        } catch {
          continue;
        }
        const reason = refusalOf({ text, source: String(source).slice(0, 40), repo, paths }, names);
        if (reason) {
          result.refused.push({ reason });
          continue;
        }
        if (backend.read().some(note => normalize(note.text) === normalize(text))) continue;
        await backend.add({ text, source, ...(repo ? { repo } : {}), ...(paths.length ? { paths } : {}) });
        result.added++;
      }
      if (result.added && backend.read().length > noteLimit) {
        const before = backend.read();
        result.pruned = backend.prune(noteLimit);
        // Pruned files are removed by us, not lost.
        const left = new Set(backend.read().map(note => note.id)), pruned = before.filter(note => !left.has(note.id));
        this.forget(pruned.map(note => note.id));
        await this.note(removedKey, pruned.map(note => [note.id, noteHash(note)]));
      }
      return result;
    });
  }

  private addToMemento(texts: readonly string[], source: string, scope?: { repo?: string; files?: readonly string[] }): Promise<number> {
    let added = 0;
    // A repository name over the limit is cut, not dropped: the note keeps a scope that matches no query, so it is never general for other repositories.
    const repo = typeof scope?.repo === 'string' ? lenient(memoryRepo, scope.repo.trim().slice(0, memoryFieldLength)) : undefined;
    const paths = scope?.files?.length ? pathPrefixes(scope.files) : [];
    return this.update(notes => {
      for (const input of texts) {
        let text: string;
        try {
          text = memoryText(input);
        } catch {
          continue;
        }
        if (notes.some(note => normalize(note.text) === normalize(text))) continue;
        const note: MemoryNote = { id: randomUUID(), text, source, pinned: false, time: Date.now() };
        if (repo) note.repo = repo;
        if (paths.length) note.paths = [...paths];
        notes.unshift(note);
        added++;
      }
    }).then(() => added);
  }

  /** A field left out stays; an empty one clears it. A value over its limit, or a glob that leaves the repository, is refused. */
  edit(id: unknown, input: EditInput, byPerson = true): Promise<number> {
    const backend = this.backend();
    if (backend) {
      return this.enqueue(async () => {
        this.guard(backend);
        const { text, fields } = editFields(input);
        const reason = refusalOf({ text, repo: fields.repo?.value, paths: fields.paths?.value, tags: fields.tags?.value }, await this.loadNames());
        if (reason) throw new Error(reason);
        // Two notes with one text are what a duplicate is: the next write would delete one of them.
        if (text !== undefined) {
          const own = typeof id === 'string' ? backend.read().find(note => note.id === id || note.from === id) : undefined;
          if (backend.read().some(note => note !== own && note.id !== own?.id && normalize(note.text) === normalize(text))) {
            throw new Error('Another memory note already has this text.');
          }
        }
        // A key given as undefined clears the field of the file.
        const patch: NotePatch = {};
        if (text !== undefined) patch.text = text;
        if (typeof input.pinned === 'boolean') patch.pinned = input.pinned;
        if (fields.repo) patch.repo = fields.repo.value;
        if (fields.paths) patch.paths = fields.paths.value;
        if (fields.roles) patch.roles = fields.roles.value;
        if (fields.tags) patch.tags = fields.tags.value;
        const before = backend.read().find(note => note.id === id || note.from === id);
        await backend.edit(typeof id === 'string' ? id : '', patch);
        const now = backend.read().find(note => note.id === id || note.from === id);
        if (now && before && byPerson) {
          const was = noteHash(before), to = noteHash(now), edits = this.edits()[now.id] ?? [], from = edits.find(one => one.to === was)?.from ?? was;
          await this.note(editedKey, [[now.id, [...edits.filter(one => one.to !== was && one.to !== to), { from, to }].slice(-5)]]);
        }
        return 0;
      });
    }
    return this.update(notes => {
      const note = notes.find(candidate => candidate.id === id);
      if (!note) throw new Error('This memory note is no longer available.');
      const { text, fields } = editFields(input);
      if (text !== undefined) note.text = text;
      if (typeof input.pinned === 'boolean') note.pinned = input.pinned;
      if (fields.repo) setField(note, 'repo', fields.repo.value);
      if (fields.paths) setField(note, 'paths', fields.paths.value);
      if (fields.roles) setField(note, 'roles', fields.roles.value);
      if (fields.tags) setField(note, 'tags', fields.tags.value);
    }).then(() => 0);
  }

  remove(id: unknown): Promise<number> {
    const backend = this.backend();
    if (backend) {
      return this.enqueue(async () => {
        this.guard(backend);
        if (typeof id === 'string') {
          const own = backend.read().find(note => note.id === id || note.from === id);
          await backend.remove(id);
          // A removal here is not a loss: the id is no longer seen.
          this.forget([own?.id ?? id]);
          const was = own ? noteHash(own) : '';
          await this.note(removedKey, [...new Set([id, own?.id, own?.from])].filter(one => one !== undefined).map(one => [one, was]));
        }
        return 0;
      });
    }
    let was: MemoryNote | undefined;
    return this.update(notes => {
      was = notes.find(note => note.id === id);
      notes.splice(0, notes.length, ...notes.filter(note => note.id !== id));
    }).then(async () => {
      if (was) await this.note(removedKey, [[was.id, noteHash(was)]]);
      return 0;
    });
  }

  /**
   * Merges notes from another copy (a sync folder). Notes are kept by id, with the metadata they come with; nothing is deleted.
   * With a folder, an incoming note matches by `id` or `from` too, and one the filter refuses is not written: `onRefused` gets its reason.
   * `onLeft` gets each note that was not taken, for want of room or because the filter refused it: it is still the other copy's.
   */
  merge(incoming: unknown, onRefused?: (reason: string) => void, onLeft?: (note: MemoryNote) => void): Promise<number> {
    const backend = this.backend();
    if (backend) return this.enqueue(() => this.mergeIntoFolder(backend, incoming, onRefused, onLeft));
    let added = 0;
    const written: string[] = [];
    return this.update(notes => {
      if (!Array.isArray(incoming)) return;
      // What is here stays: a note that a sync pushed out would look deleted to the others. An add makes room, a merge takes what there is.
      for (const item of incoming) {
        const candidate = item as Partial<MemoryNote>;
        if (typeof candidate?.id !== 'string' || typeof candidate.text !== 'string') continue;
        let text: string;
        try {
          text = memoryText(candidate.text);
        } catch {
          continue;
        }
        const existing = notes.find(note => note.id === candidate.id);
        if (existing) {
          if (candidate.pinned === true) existing.pinned = true;
          continue;
        }
        if (notes.some(note => normalize(note.text) === normalize(text))) continue;
        if (notes.length >= noteLimit) {
          onLeft?.(item as MemoryNote);
          continue;
        }
        const note: MemoryNote = {
          id: candidate.id, text,
          source: typeof candidate.source === 'string' ? candidate.source.slice(0, 40) : 'Sync',
          pinned: candidate.pinned === true,
          time: typeof candidate.time === 'number' ? candidate.time : Date.now()
        };
        setField(note, 'repo', lenient(memoryRepo, candidate.repo));
        setField(note, 'paths', lenientList(memoryPaths, candidate.paths, memoryPathLimit));
        setField(note, 'roles', lenientList(memoryRoles, candidate.roles, roles.length));
        setField(note, 'tags', lenientList(memoryTags, candidate.tags, memoryTagLimit));
        notes.push(note);
        written.push(candidate.id);
        added++;
      }
      notes.sort((a, b) => b.time - a.time);
    }).then(async () => {
      if (added) await this.unmark(id => written.includes(id));
      return added;
    });
  }

  /**
   * `merge` for a folder. It does not prune: a sync must not delete files it just wrote. The next `add` that goes over 200
   * prunes, and it removes the oldest notes that are not pinned (pinned notes are all kept), which may be notes this merge wrote.
   */
  private async mergeIntoFolder(backend: FolderBackend, incoming: unknown, onRefused?: (reason: string) => void, onLeft?: (note: MemoryNote) => void): Promise<number> {
    this.guard(backend);
    if (!Array.isArray(incoming)) return 0;
    const names = await this.loadNames();
    let added = 0;
    const written: string[] = [];
    for (const item of incoming) {
      const candidate = item as Partial<MemoryNote> & { from?: unknown };
      if (typeof candidate?.id !== 'string' || typeof candidate.text !== 'string') continue;
      let text: string;
      try {
        text = memoryText(candidate.text);
        noteForFile({ text });
      } catch {
        continue;
      }
      const from = typeof candidate.from === 'string' ? candidate.from : undefined;
      const same = (note: StoredNote) => note.id === candidate.id || note.from === candidate.id || (!!from && (note.id === from || note.from === from));
      const existing = backend.read().find(same);
      if (existing) {
        if (candidate.pinned === true && !existing.pinned) await backend.edit(existing.id, { pinned: true });
        continue;
      }
      const source = typeof candidate.source === 'string' ? candidate.source.slice(0, 40) : 'Sync';
      const repo = lenient(memoryRepo, candidate.repo);
      const paths = lenientList(memoryPaths, candidate.paths, memoryPathLimit);
      const noteRoles = lenientList(memoryRoles, candidate.roles, roles.length);
      const tags = lenientList(memoryTags, candidate.tags, memoryTagLimit);
      const reason = refusalOf({ text, source, repo, paths, tags }, names);
      if (reason) {
        onRefused?.(reason);
        onLeft?.(item as MemoryNote);
        continue;
      }
      if (backend.read().some(note => normalize(note.text) === normalize(text))) continue;
      await backend.add({ id: candidate.id, text, source, pinned: candidate.pinned === true, time: candidate.time, repo, paths, roles: noteRoles, tags });
      written.push(candidate.id);
      added++;
    }
    // A note that is here again is not a deleted one: when its file leaves by itself later, that is no deletion.
    if (added) await this.unmark(id => written.includes(id));
    return added;
  }

  /**
   * Where the notes are kept: the memory folder as the setting names it, which is the same for every host of this computer, or nothing for
   * the editor's storage. What was agreed on with a team is about the notes of one place.
   */
  store(): string {
    const resolution = this.options.folder?.();
    return this.backend() && resolution?.status === 'ok' ? resolution.relative : '';
  }

  /** The notes in the editor's storage, also while a folder is the store: they are used again when the folder is turned off. */
  inEditor(): MemoryNote[] {
    return this.mementoNotes(() => true);
  }

  /**
   * What was done here to the notes of the folder since the last sync with the team. A file does not tell: git takes files away and puts
   * older ones back, with a branch switch or a stash, and that is neither a deletion nor a change of a person.
   */
  marks(): MemoryMarks {
    const backend = this.backend();
    return { removed: this.storage.get<MemoryMarks['removed']>(removedKey) ?? {}, dismissed: this.dismissed(), edited: this.edits(), gone: backend && this.options.seen ? this.goneIds(backend) : [] };
  }

  /**
   * After a sync that agreed on these texts: takes off the marks it dealt with, unless a person made a new one meanwhile. Notes of the team
   * whose files left are listed as gone.
   */
  async settle(marks: MemoryMarks, agreed: Readonly<Record<string, string>>, away: readonly string[]): Promise<void> {
    const backend = this.backend();
    // In the editor's storage, a note can still be there that was deleted in the folder: that mark waits for the folder.
    if (!backend) return this.unmark(id => agreed[id] === undefined, marks);
    const here = new Set(backend.read().map(note => note.id));
    await this.unmark(id => agreed[id] === undefined || here.has(id), marks);
    const edits = Object.entries(this.edits());
    const open = edits.flatMap(([id, list]) => { const left = list.filter(one => agreed[id] !== undefined && one.to !== agreed[id]); return left.length ? [[id, left] as const] : []; });
    if (JSON.stringify(open) !== JSON.stringify(edits)) await this.storage.update(editedKey, Object.fromEntries(open));
    const seen = this.options.seen, known = seen?.get() ?? [], added = away.filter(id => !known.includes(id));
    if (added.length) seen?.set([...known, ...added]);
  }

  private dismissed(): string[] {
    return this.storage.get<string[]>(dismissedKey) ?? [];
  }

  private edits(): MemoryMarks['edited'] {
    return this.storage.get<MemoryMarks['edited']>(editedKey) ?? {};
  }

  private async dismiss(ids: readonly string[]): Promise<void> {
    await this.storage.update(dismissedKey, [...new Set([...this.dismissed(), ...ids])].slice(-marksLimit));
  }

  private async note(key: string, marks: readonly (readonly [string, unknown])[]): Promise<void> {
    const added = new Set(marks.map(([id]) => id)), known = Object.entries(this.storage.get<Record<string, unknown>>(key) ?? {}).filter(([id]) => !added.has(id));
    if (marks.length) await this.storage.update(key, Object.fromEntries([...known, ...marks].slice(-marksLimit)));
  }

  /** Takes the marks of a deletion off; with `asOf`, only those that are still as they were then. */
  private async unmark(off: (id: string) => boolean, asOf?: MemoryMarks): Promise<void> {
    const dismissed = this.dismissed(), still = dismissed.filter(id => !off(id) || (asOf && !asOf.dismissed.includes(id)));
    if (still.length < dismissed.length) await this.storage.update(dismissedKey, still);
    const removed = Object.entries(this.storage.get<MemoryMarks['removed']>(removedKey) ?? {}), left = removed.filter(([id, text]) => !off(id) || (asOf && asOf.removed[id] !== text));
    if (left.length < removed.length) await this.storage.update(removedKey, Object.fromEntries(left));
  }

  /** How many notes a merge can still add. A folder takes all of them. */
  room(): number {
    return this.backend() ? Infinity : Math.max(0, noteLimit - this.read().length);
  }

  /** One write at a time in this window; a failed write does not stop the next. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    // A duplicate file that housekeeping deleted during the task was removed by us, so its id is not "gone". Nobody deleted the note either:
    // the file that stays can be an older one that git put back, which the team does not get.
    const pending = this.writes.then(task).finally(async () => {
      const deleted = this.backend()?.takeDeleted() ?? [];
      this.forget(deleted);
      if (deleted.length) await this.dismiss(deleted);
    });
    this.writes = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private update(change: (notes: MemoryNote[]) => void): Promise<void> {
    return this.enqueue(async () => {
      const notes = structuredClone(this.storage.get<MemoryNote[]>(storageKey) ?? []);
      change(notes);
      const pinned = notes.filter(note => note.pinned);
      const rest = notes.filter(note => !note.pinned).slice(0, Math.max(0, noteLimit - pinned.length));
      await this.storage.update(storageKey, notes.filter(note => note.pinned || rest.includes(note)));
    });
  }
}
