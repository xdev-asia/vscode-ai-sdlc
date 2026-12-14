import { execFile } from 'node:child_process';
import { access, appendFile, lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { folderSize } from './squad-storage';

export const codeContextLimit = 6_000;
const exploreTimeoutMs = 20_000;

export type Exec = (file: string, args: readonly string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<string>;

const exec: Exec = (file, args, { cwd, timeoutMs, signal }) => new Promise((resolve, reject) => {
  execFile(file, [...args], {
    cwd, timeout: timeoutMs, killSignal: 'SIGTERM', maxBuffer: 4_000_000, windowsHide: true, signal,
    env: { ...process.env, NO_COLOR: '1' }
  }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** True when the folder holds a CodeGraph index. */
export async function hasCodegraph(folder: string): Promise<boolean> {
  return access(join(folder, '.codegraph')).then(() => true, () => false);
}

/** Keeps the query to plain words so it cannot be read as options. */
export function exploreQuery(request: string): string {
  return request.replace(/[^\p{L}\p{N}_./ -]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/**
 * Asks CodeGraph for the symbols and call paths relevant to a request. Returns undefined when the index
 * is missing, busy, or slow, so planning never waits on it for long.
 */
export async function exploreCode(
  folder: string, request: string, options: { signal?: AbortSignal; timeoutMs?: number; executable?: string; run?: Exec } = {}
): Promise<string | undefined> {
  const query = exploreQuery(request);
  if (!query || !(await hasCodegraph(folder))) return undefined;
  try {
    const output = await (options.run ?? exec)(options.executable ?? 'codegraph', ['explore', '--max-files', '6', '-p', folder, '--', query], {
      cwd: folder, timeoutMs: options.timeoutMs ?? exploreTimeoutMs, signal: options.signal
    });
    // eslint-disable-next-line no-control-regex
    const text = output.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (!text) return undefined;
    return text.length <= codeContextLimit ? text : `${text.slice(0, codeContextLimit)}\n[Truncated]`;
  } catch {
    options.signal?.throwIfAborted();
    return undefined;
  }
}

const skipped = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'target', 'vendor', 'packages']);

/**
 * Git repositories a run can target: the folder itself when it is a repository, otherwise repositories
 * nested up to `depth` levels below it, as paths relative to the folder.
 */
export async function findRepositories(folder: string, isRepository: (path: string) => Promise<boolean>, depth = 4, limit = 100): Promise<string[]> {
  if (await isRepository(folder)) return ['.'];
  const found: string[] = [];
  const walk = async (path: string, level: number): Promise<void> => {
    if (found.length >= limit || level > depth) return;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    if (entries.some(entry => entry.name === '.git')) found.push(relative(folder, path).split(sep).join('/'));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || skipped.has(entry.name)) continue;
      await walk(join(path, entry.name), level + 1);
    }
  };
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && !skipped.has(entry.name)) await walk(join(folder, entry.name), 1);
  }
  return found.sort();
}

/** A folder of the VS Code workspace: its name as the workspace shows it, and its path on disk. */
export interface WorkspaceRoot {
  name: string;
  path: string;
}

/** A workspace folder with the first part of its repositories' names; '' for the first folder. */
export interface LabeledRoot extends WorkspaceRoot {
  label: string;
}

/**
 * Gives every workspace folder after the first a label that names its repositories. The first folder keeps the
 * names of a one-folder workspace ('.' and paths below it), so its settings and kept runs stay valid. A label that
 * another folder has, or that is an entry of the first folder (`taken`), gets "~2", "~3": no name means two places.
 */
export function labelRoots(roots: readonly WorkspaceRoot[], taken: (name: string) => boolean = () => false): LabeledRoot[] {
  const used = new Set<string>();
  return roots.map((root, index) => {
    if (!index) return { ...root, label: '' };
    const clean = root.name.replace(/[\\/\u0000-\u001f]+/g, '-').trim().slice(0, 80).trim();
    const base = !clean || /^\.+$/.test(clean) ? 'folder' : clean;
    let label = base;
    for (let count = 2; used.has(label) || taken(label); count++) label = `${base}~${count}`;
    used.add(label);
    return { ...root, label };
  });
}

/**
 * Git repositories a run can target in a workspace: those of the first folder by their names of today, then those
 * of every other folder as "<label>" (the folder is the repository) or "<label>/<path below it>".
 */
export async function workspaceRepositories(
  roots: readonly LabeledRoot[], isRepository: (path: string) => Promise<boolean>, depth = 4, limit = 100
): Promise<string[]> {
  const names: string[] = [];
  for (const root of roots) {
    if (names.length >= limit) break;
    const found = await findRepositories(root.path, isRepository, depth, limit - names.length);
    names.push(...found.map(name => !root.label ? name : name === '.' ? root.label : `${root.label}/${name}`));
  }
  return names;
}

/** The folder on disk of a repository name from workspaceRepositories(); undefined for a name that leaves its folder. */
export function resolveRepository(roots: readonly LabeledRoot[], name: string): string | undefined {
  const first = roots[0];
  const parts = name.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
  if (!first || isAbsolute(name) || /^[A-Za-z]:/.test(name) || parts.includes('..')) return undefined;
  const other = roots.slice(1).find(root => root.label === parts[0]);
  return other ? join(other.path, ...parts.slice(1)) : join(first.path, ...parts);
}

/**
 * The folder whose CodeGraph index serves a repository: the repository's own folder when it has an index; for a
 * repository inside the first folder also the first folder, as a one-folder workspace always used it. Undefined
 * when there is no index, so a folder without CodeGraph gets none.
 */
export async function codegraphFolder(
  roots: readonly LabeledRoot[], repo: string, has: (folder: string) => Promise<boolean> = hasCodegraph
): Promise<string | undefined> {
  const own = resolveRepository(roots, repo);
  if (!own) return undefined;
  if (await has(own)) return own;
  const first = roots[0];
  const parts = repo.replace(/\\/g, '/').split('/').filter(part => part && part !== '.');
  const inFirst = first && !roots.slice(1).some(root => root.label === parts[0]);
  return inFirst && own !== first.path && await has(first.path) ? first.path : undefined;
}

/** CodeGraph pauses after a timeout, kept per folder so one slow index does not switch it off for the others. */
export class CodegraphPauses {
  private readonly until = new Map<string, number>();
  paused(folder: string, now = Date.now()): boolean {
    return (this.until.get(folder) ?? 0) > now;
  }
  pause(folder: string, ms: number, now = Date.now()): void {
    this.until.set(folder, now + ms);
  }
}

export const codegraphPauseMs = 10 * 60_000;

// D2: the index is built and refreshed by xDev. Commands, as measured with CodeGraph 1.6.2: `init -y <path>` builds,
// `index <path>` rebuilds, `sync -q <path>` refreshes, `status <path>` says "Not initialized" without an index.

export type IndexMode = 'off' | 'ask' | 'auto';
export const indexBuildLimitMs = 20 * 60_000;
const versionTimeoutMs = 5_000;
const gitTimeoutMs = 15_000;

/** What xDev knows of the index of one folder: the commit it was last made for, its size, and what the last build cost. */
export interface IndexRecord {
  commit?: string;
  bytes?: number;
  buildMs?: number;
  builtAt?: number;
  refreshedAt?: number;
}

export type IndexStatus = 'built' | 'refreshed' | 'busy' | 'recent' | 'unchanged' | 'missing' | 'worktree' | 'failed' | 'timeout' | 'cancelled';

export interface IndexResult {
  status: IndexStatus;
  durationMs?: number;
  bytes?: number;
  /** One plain sentence when the attempt did not finish; the last index is as it was. */
  problem?: string;
}

/** Which folders are being built or refreshed, and what is known of each index. Kept in memory, per window. */
export class CodegraphIndexes {
  private readonly active = new Set<string>();
  private readonly records = new Map<string, IndexRecord>();
  private readonly attempts = new Map<string, number>();
  private chain = false;
  running(folder: string): boolean {
    return this.active.has(folder);
  }
  /** False when the folder is already being built or refreshed. */
  begin(folder: string): boolean {
    if (this.active.has(folder)) return false;
    this.active.add(folder);
    return true;
  }
  end(folder: string): void {
    this.active.delete(folder);
  }
  last(folder: string): IndexRecord | undefined {
    return this.records.get(folder);
  }
  record(folder: string, record: IndexRecord): void {
    this.records.set(folder, record);
  }
  attempted(folder: string): number | undefined {
    return this.attempts.get(folder);
  }
  attempt(folder: string, time: number): void {
    this.attempts.set(folder, time);
  }
  /** One chain of folders at a time: a plan that finds another chain running leaves it to finish. */
  claim(): boolean {
    if (this.chain) return false;
    this.chain = true;
    return true;
  }
  release(): void {
    this.chain = false;
  }
}

export interface IndexOptions {
  run?: Exec;
  executable?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
  /** The commit of the folder's checkout. */
  head?: (folder: string) => Promise<string>;
  /** The bytes the index holds. */
  size?: (folder: string) => Promise<number>;
  /** Runs git in a folder, for the exclude line. */
  git?: (args: readonly string[], cwd: string) => Promise<string>;
  pauses?: CodegraphPauses;
}

const runGit = (args: readonly string[], cwd: string) => exec('git', args, { cwd, timeoutMs: gitTimeoutMs });
const headOf = async (folder: string) => (await runGit(['rev-parse', 'HEAD'], folder)).trim();
const sizeOf = async (folder: string) => (await folderSize(join(folder, '.codegraph'))).bytes;

/** A linked worktree has a `.git` file; the index of a run's worktree would point to a copy that is removed later. */
async function isWorktree(folder: string): Promise<boolean> {
  return lstat(join(folder, '.git')).then(info => info.isFile(), () => false);
}

/**
 * 'present' when the folder has an index, 'missing' when it has none and the `codegraph` program runs, 'no-cli' when it
 * does not run. Nothing is started when the index is there.
 */
export async function indexState(folder: string, options: Pick<IndexOptions, 'run' | 'executable'> = {}): Promise<'present' | 'missing' | 'no-cli'> {
  if (await hasCodegraph(folder)) return 'present';
  try {
    await (options.run ?? exec)(options.executable ?? 'codegraph', ['--version'], { cwd: folder, timeoutMs: versionTimeoutMs });
    return 'missing';
  } catch {
    return 'no-cli';
  }
}

/**
 * The name of the folder whose index is missing for a repository, when a note should say so: the setting `codegraph`
 * is on, the workspace is trusted, the mode is not `off`, and the program runs. Undefined otherwise, and never throws.
 */
export async function missingIndex(
  roots: readonly LabeledRoot[], repo: string, options: { enabled: boolean; trusted: boolean; mode: IndexMode } & Pick<IndexOptions, 'run' | 'executable'>
): Promise<string | undefined> {
  if (!options.enabled || !options.trusted || options.mode === 'off') return undefined;
  try {
    if (await codegraphFolder(roots, repo)) return undefined;
    const folder = resolveRepository(roots, repo);
    return folder && !(await isWorktree(folder)) && await indexState(folder, options) === 'missing' ? folder : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The folders to index for some repositories: where each repository's index is (codegraphFolder), else the repository's
 * own folder. Each folder once, in order, and never a worktree.
 */
export async function indexFolders(
  roots: readonly LabeledRoot[], repositories: readonly string[], has: (folder: string) => Promise<boolean> = hasCodegraph
): Promise<string[]> {
  const folders: string[] = [];
  for (const repo of repositories) {
    const own = resolveRepository(roots, repo);
    if (!own) continue;
    const folder = (await codegraphFolder(roots, repo, has)) ?? own;
    if (!folders.includes(folder) && !(await isWorktree(folder))) folders.push(folder);
  }
  return folders;
}

/**
 * Adds `.codegraph/` to the repository's `.git/info/exclude` (a local file, not tracked) when git would show the folder as
 * untracked: CodeGraph's own `.codegraph/.gitignore` hides what is inside it, not itself. Once; false when there was
 * nothing to add. Never touches `.gitignore` or a tracked file, and never throws.
 */
export async function ensureExcluded(folder: string, git: (args: readonly string[], cwd: string) => Promise<string> = runGit): Promise<boolean> {
  try {
    if (!(await lstat(join(folder, '.git')).then(info => info.isDirectory(), () => false))) return false;
    const shown = await git(['status', '--porcelain', '--untracked-files=all', '--', '.codegraph'], folder);
    if (!shown.trim()) return false;
    const file = resolve(folder, (await git(['rev-parse', '--git-path', 'info/exclude'], folder)).trim());
    const text = await readFile(file, 'utf8').catch(() => '');
    if (text.split(/\r?\n/).some(line => line.trim() === '.codegraph/')) return false;
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${text && !text.endsWith('\n') ? '\n' : ''}.codegraph/\n`);
    return true;
  } catch {
    return false;
  }
}

/** The result of a program that did not finish, in a plain sentence. */
function stopped(error: unknown, signal: AbortSignal | undefined, limitMs: number, kept = true): IndexResult {
  const failure = error as { name?: string; killed?: boolean; message?: string } | undefined;
  const after = kept ? 'the last index is kept' : 'no index was made';
  if (signal?.aborted || failure?.name === 'AbortError') return { status: 'cancelled', problem: `Cancelled; ${after}.` };
  if (failure?.killed) return { status: 'timeout', problem: `Stopped at the time limit of ${Math.round(limitMs / 60_000)} minutes; ${after}.` };
  const line = (failure?.message ?? String(error)).split('\n').find(text => text.trim())?.trim().slice(0, 200) ?? 'unknown error';
  return { status: 'failed', problem: `codegraph failed: ${line}; ${after}.` };
}

/** Runs one CodeGraph command in a folder that is not being built; records what it cost and what the index was made for. */
async function runIndex(folder: string, indexes: CodegraphIndexes, args: readonly string[], kind: 'build' | 'refresh', options: IndexOptions, started: number, kept = true): Promise<IndexResult> {
  const now = options.now ?? Date.now;
  const limit = options.timeoutMs ?? indexBuildLimitMs;
  try {
    await (options.run ?? exec)(options.executable ?? 'codegraph', args, { cwd: folder, timeoutMs: limit, signal: options.signal });
  } catch (error) {
    const result = stopped(error, options.signal, limit, kept);
    if (result.status === 'timeout') options.pauses?.pause(folder, codegraphPauseMs, now());
    return result;
  }
  const finished = now();
  const commit = await (options.head ?? headOf)(folder).catch(() => undefined);
  const bytes = await (options.size ?? sizeOf)(folder).catch(() => undefined);
  await ensureExcluded(folder, options.git);
  const before = indexes.last(folder);
  indexes.record(folder, kind === 'build'
    ? { ...before, commit, bytes, buildMs: finished - started, builtAt: finished }
    : { ...before, commit, bytes: bytes ?? before?.bytes, refreshedAt: finished });
  return { status: kind === 'build' ? 'built' : 'refreshed', durationMs: finished - started, ...(bytes !== undefined ? { bytes } : {}) };
}

/**
 * Builds the index of a folder: `init -y` (`kind` 'init', the default) or a full `index` rebuild. A run stops at its limit
 * of 20 minutes or on the signal and leaves the last state; the folder is free again either way. Never throws.
 */
export async function buildIndex(folder: string, indexes: CodegraphIndexes, options: IndexOptions & { kind?: 'init' | 'rebuild' } = {}): Promise<IndexResult> {
  if (await isWorktree(folder)) return { status: 'worktree', problem: 'A worktree is never indexed; the index belongs to the main checkout.' };
  if (!indexes.begin(folder)) return { status: 'busy' };
  // A first build that does not finish must not leave a partial `.codegraph/` that would count as an index.
  const existed = await hasCodegraph(folder);
  try {
    const started = (options.now ?? Date.now)();
    indexes.attempt(folder, started);
    const result = await runIndex(folder, indexes, options.kind === 'rebuild' ? ['index', folder] : ['init', '-y', folder], 'build', options, started, existed);
    if (result.status !== 'built' && !existed) await rm(join(folder, '.codegraph'), { recursive: true, force: true }).catch(() => undefined);
    return result;
  } catch (error) {
    if (!existed) await rm(join(folder, '.codegraph'), { recursive: true, force: true }).catch(() => undefined);
    return stopped(error, options.signal, options.timeoutMs ?? indexBuildLimitMs, existed);
  } finally {
    indexes.end(folder);
  }
}

/**
 * Brings an index up to date with `sync -q`. Not when there is no index, when one is running in the folder, when
 * `minutes` have not passed since the last attempt, or when HEAD is the commit the index was made for; `force` skips
 * the last two. Never throws.
 */
export async function refreshIndex(folder: string, indexes: CodegraphIndexes, options: IndexOptions & { minutes?: number; force?: boolean } = {}): Promise<IndexResult> {
  const now = options.now ?? Date.now;
  if (!(await hasCodegraph(folder))) return { status: 'missing' };
  if (await isWorktree(folder)) return { status: 'worktree', problem: 'A worktree is never indexed; the index belongs to the main checkout.' };
  // No await between the checks and begin(), so two callers cannot both start.
  if (indexes.running(folder)) return { status: 'busy' };
  const last = indexes.attempted(folder);
  if (!options.force && last !== undefined && now() - last < (options.minutes ?? 30) * 60_000) return { status: 'recent' };
  if (!indexes.begin(folder)) return { status: 'busy' };
  try {
    if (!options.force) {
      const head = await (options.head ?? headOf)(folder).catch(() => undefined);
      if (head && head === indexes.last(folder)?.commit) return { status: 'unchanged' };
    }
    const started = now();
    indexes.attempt(folder, started);
    return await runIndex(folder, indexes, ['sync', '-q', folder], 'refresh', options, started);
  } catch (error) {
    return stopped(error, options.signal, options.timeoutMs ?? indexBuildLimitMs);
  } finally {
    indexes.end(folder);
  }
}

/**
 * With `auto` in a trusted workspace: builds what is missing and refreshes what has an index, in each folder of the
 * repositories, one after the other. A caller that does not await it is not held. Never throws: a program that does not
 * run, or a build that fails, only leaves the folder as it was.
 */
export async function keepIndexes(
  roots: readonly LabeledRoot[], repositories: readonly string[],
  options: IndexOptions & { mode: IndexMode; trusted: boolean; indexes: CodegraphIndexes; minutes: number }
): Promise<void> {
  if (options.mode !== 'auto' || !options.trusted || !options.indexes.claim()) return;
  try {
    for (const folder of await indexFolders(roots, repositories)) {
      if (options.signal?.aborted) break;
      const state = await indexState(folder, options);
      if (state === 'no-cli') break;
      if (state === 'missing') {
        // The same back-off as a refresh: not while paused after a timeout, nor within the minutes of the last attempt. The command is not held back.
        const now = (options.now ?? Date.now)();
        const last = options.indexes.attempted(folder);
        if (options.pauses?.paused(folder, now) || (last !== undefined && now - last < options.minutes * 60_000)) continue;
        await buildIndex(folder, options.indexes, options);
      } else await refreshIndex(folder, options.indexes, options);
    }
  } catch {
    // A plan never depends on the index.
  } finally {
    options.indexes.release();
  }
}

/**
 * Explores the repositories a plan is about, each in the folder that has its CodeGraph index, one after the other.
 * `totalMs` is shared by all of them. A folder that answers nothing for most of its share is paused alone.
 * One excerpt is returned as it is; several are headed by their repository.
 */
export async function exploreRepositories(
  roots: readonly LabeledRoot[], repositories: readonly string[], request: string,
  options: {
    signal?: AbortSignal; totalMs: number; pauses: CodegraphPauses; now?: () => number;
    explore?: (folder: string, request: string, options: { signal?: AbortSignal; timeoutMs: number }) => Promise<string | undefined>;
    has?: (folder: string) => Promise<boolean>;
    /** True while a build or refresh writes the folder's index; the folder is left out then, as a paused one is. */
    busy?: (folder: string) => boolean;
  }
): Promise<{ text?: string; slow: { folder: string; ms: number }[] }> {
  const now = options.now ?? Date.now;
  const explore = options.explore ?? ((folder, text, opts) => exploreCode(folder, text, opts));
  const begin = now();
  const done = new Set<string>();
  const parts: { repo: string; text: string }[] = [];
  const slow: { folder: string; ms: number }[] = [];
  for (const repo of repositories) {
    const folder = await codegraphFolder(roots, repo, options.has);
    if (!folder || done.has(folder) || options.pauses.paused(folder, now()) || options.busy?.(folder)) continue;
    done.add(folder);
    const budget = options.totalMs - (now() - begin);
    if (budget <= 0) break;
    const started = now();
    const text = await explore(folder, request, { signal: options.signal, timeoutMs: budget });
    if (text) parts.push({ repo, text });
    // Only a folder that had at least half of the total time to itself is slow; one that got the leftover is not.
    else if (!options.signal?.aborted && budget >= options.totalMs / 2 && now() - started > budget * 0.75) {
      options.pauses.pause(folder, codegraphPauseMs, now());
      slow.push({ folder, ms: budget });
    }
  }
  if (parts.length < 2) return { text: parts[0]?.text, slow };
  // The limit is shared by the parts, their headings included.
  const heads = parts.map(part => `[${part.repo}]\n`);
  const room = Math.floor((codeContextLimit - heads.reduce((sum, head) => sum + head.length, 0) - 2 * (parts.length - 1)) / parts.length);
  const text = parts.map((part, index) => `${heads[index]}${part.text.length > room ? part.text.slice(0, Math.max(0, room)) : part.text}`).join('\n\n');
  return { text, slow };
}

/**
 * The repositories in the order to explore them: those a request names (whole words, any case, by path or by
 * last name) first, then the others in their order. Names order the list; none is left out.
 */
export function namedFirst(repositories: readonly string[], texts: readonly string[]): string[] {
  const text = texts.join('\n').replace(/\\/g, '/');
  const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = (repo: string) => repo !== '.' && [repo, repo.split('/').at(-1)!].some(name =>
    new RegExp(`(^|[^\\w-])${escaped(name)}(?![\\w-])`, 'i').test(text));
  return [...repositories.filter(named), ...repositories.filter(repo => !named(repo))];
}

/** Picks the repository a plan most likely targets from the paths its text mentions. */
export function suggestRepository(repositories: readonly string[], texts: readonly string[]): string | undefined {
  if (repositories.length === 1) return repositories[0];
  const text = texts.join('\n').replace(/\\/g, '/');
  let best: { repo: string; score: number } | undefined;
  for (const repo of repositories) {
    if (repo === '.') continue;
    const name = repo.split('/').at(-1)!;
    const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const score = (text.match(new RegExp(`(^|[^\\w-])${escaped(repo)}(?![\\w-])`, 'g'))?.length ?? 0) * 3
      + (text.match(new RegExp(`(^|[^\\w-])${escaped(name)}(?![\\w-])`, 'g'))?.length ?? 0);
    if (score > 0 && (!best || score > best.score || (score === best.score && repo.length > best.repo.length))) best = { repo, score };
  }
  return best?.repo;
}
