import { randomUUID } from 'node:crypto';
import type { Memento } from './host-types';
import { roles, type Role } from './squad';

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
export const memoryTextLimit = 300;
const noteLimit = 200;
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
export class SquadMemory {
  private writes = Promise.resolve();

  constructor(private readonly storage: Memento) {}

  read(): MemoryNote[] {
    return this.storage.get<MemoryNote[]>(storageKey) ?? [];
  }

  /** `context(limit)` as of old still works: a number alone is the limit. */
  context(query?: MemoryQuery | number, limit = contextLimit): string[] {
    return typeof query === 'number' ? selectNotes(this.read(), undefined, query) : selectNotes(this.read(), query, limit);
  }

  /** `scope`: where the step that wrote the notes worked, its repository and the files it changed (or read about). */
  add(texts: readonly string[], source: string, scope?: { repo?: string; files?: readonly string[] }): Promise<number> {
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
  edit(id: unknown, input: { text?: unknown; pinned?: unknown; repo?: unknown; paths?: unknown; roles?: unknown; tags?: unknown }): Promise<number> {
    return this.update(notes => {
      const note = notes.find(candidate => candidate.id === id);
      if (!note) throw new Error('This memory note is no longer available.');
      const text = input.text !== undefined ? memoryText(input.text) : undefined;
      const fields = {
        repo: input.repo !== undefined ? { value: memoryRepo(input.repo) } : undefined,
        paths: input.paths !== undefined ? { value: memoryPaths(input.paths) } : undefined,
        roles: input.roles !== undefined ? { value: memoryRoles(input.roles) } : undefined,
        tags: input.tags !== undefined ? { value: memoryTags(input.tags) } : undefined
      };
      if (text !== undefined) note.text = text;
      if (typeof input.pinned === 'boolean') note.pinned = input.pinned;
      if (fields.repo) setField(note, 'repo', fields.repo.value);
      if (fields.paths) setField(note, 'paths', fields.paths.value);
      if (fields.roles) setField(note, 'roles', fields.roles.value);
      if (fields.tags) setField(note, 'tags', fields.tags.value);
    }).then(() => 0);
  }

  remove(id: unknown): Promise<number> {
    return this.update(notes => notes.splice(0, notes.length, ...notes.filter(note => note.id !== id))).then(() => 0);
  }

  /** Merges notes from another copy (a sync folder). Notes are kept by id, with the metadata they come with; nothing is deleted. */
  merge(incoming: unknown): Promise<number> {
    let added = 0;
    return this.update(notes => {
      if (!Array.isArray(incoming)) return;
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
        added++;
      }
      notes.sort((a, b) => b.time - a.time);
    }).then(() => added);
  }

  private update(change: (notes: MemoryNote[]) => void): Promise<void> {
    const pending = this.writes.then(async () => {
      const notes = structuredClone(this.read());
      change(notes);
      const pinned = notes.filter(note => note.pinned);
      const rest = notes.filter(note => !note.pinned).slice(0, Math.max(0, noteLimit - pinned.length));
      await this.storage.update(storageKey, notes.filter(note => note.pinned || rest.includes(note)));
    });
    this.writes = pending.catch(() => undefined);
    return pending;
  }
}
