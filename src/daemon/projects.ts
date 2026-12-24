/**
 * The daemon's projects and trust (docs/specs/2026-12-12-standalone-web-design.md, part 3.8): the folders and `.code-workspace`
 * files the page lists (`<data>/projects.json`), and the trust of their folders (`<data>/trust.json`, `{"folders": [...]}`, which
 * `isTrusted` in accounts.ts reads). A project's path is kept as the user gave it: not made canonical, not resolved through
 * links, so a folder gets the same workspace key in both hosts. Both files are private files (private-file.ts).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type ParseError } from 'jsonc-parser';
import { isTrusted, trustFile } from './accounts';
import { writePrivateFile } from './private-file';
import { emitter } from '../host-event';

export const projectsFile = 'projects.json';

const workspaceFile = /\.code-workspace$/i;
const pathLimit = 4096;
const projectLimit = 200;

/** A refusal with the HTTP status the API answers with. */
export class ProjectsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export type ProjectKind = 'folder' | 'workspace';

/** A project as the page sees it. */
export interface PublicProject {
  /** The path as it was added. */
  path: string;
  /** The base name of the path. */
  name: string;
  kind: ProjectKind;
  /** The folder itself, or the folders of the workspace file; empty when the project is missing. */
  folders: string[];
  /** Every folder of the project is trusted (and there is at least one). */
  trusted: boolean;
  /** The folder or file is gone, or did not answer. */
  missing: boolean;
}

export interface ProjectWarning {
  /** Projects whose paths lead to one real folder or file. */
  code: 'same-real-path';
  paths: string[];
  message: string;
}

export interface DaemonProjectsOptions {
  dataFolder: string;
  /** How long a check of a path may take (default 2 s); a network path that does not answer must not hold a request. */
  statMs?: number;
  /** Reads a path's type (tests give one that never answers). */
  stat?: (path: string) => Promise<{ isDirectory(): boolean; isFile(): boolean }>;
}

/** A path as compared: resolved lexically, without case on Windows. */
function normal(value: string): string {
  return process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
}

export function samePath(a: string, b: string): boolean {
  return normal(a) === normal(b);
}

/** Whether `path` is `root` or inside it, compared lexically as `isTrusted` does. */
export function isInside(root: string, path: string): boolean {
  const base = normal(root), target = normal(path);
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

function readObject(file: string): { value: Record<string, unknown>; bad: boolean } {
  if (!existsSync(file)) return { value: {}, bad: false };
  const errors: ParseError[] = [];
  let value: unknown;
  try { value = parse(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true }); } catch { return { value: {}, bad: true }; }
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) return { value: {}, bad: true };
  return { value: value as Record<string, unknown>, bad: false };
}

/** The folders of a `.code-workspace` file, as VS Code reads them: `path` (relative to the file) or a `file:` `uri`. */
export function workspaceFolders(file: string): string[] {
  const errors: ParseError[] = [];
  let value: unknown;
  try { value = parse(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true }); } catch { return []; }
  const list = errors.length ? undefined : (value as { folders?: unknown } | null)?.folders;
  if (!Array.isArray(list)) return [];
  const folders: string[] = [];
  for (const entry of list) {
    const { path, uri } = (entry && typeof entry === 'object' ? entry : {}) as { path?: unknown; uri?: unknown };
    try {
      if (typeof path === 'string' && path) folders.push(resolve(dirname(file), path));
      else if (typeof uri === 'string' && uri.startsWith('file:')) folders.push(resolve(fileURLToPath(uri)));
    } catch { /* an entry that is not a local path is left out */ }
  }
  return folders;
}

export class DaemonProjects {
  private readonly projects: string;
  private readonly trustPath: string;
  private readonly changes = emitter<void>();
  /** A project was added or removed, or the trust of a folder changed: it can change the trust of another project inside that folder. */
  readonly onDidChange = this.changes.event;

  constructor(private readonly options: DaemonProjectsOptions) {
    this.projects = join(options.dataFolder, projectsFile);
    this.trustPath = join(options.dataFolder, trustFile);
  }

  async list(): Promise<{ projects: PublicProject[]; warnings: ProjectWarning[] }> {
    const paths = this.paths();
    return { projects: await Promise.all(paths.map(path => this.view(path))), warnings: await this.warnings(paths) };
  }

  async add(body: Record<string, unknown>): Promise<{ project: PublicProject; warnings: ProjectWarning[] }> {
    const { path } = await this.check(body.path);
    // From here to the write nothing waits, so two adds cannot overwrite each other.
    const paths = this.paths(true);
    if (!paths.some(known => samePath(known, path))) {
      if (paths.length >= projectLimit) throw new ProjectsError(400, `At most ${projectLimit} projects.`);
      this.writeProjects([...paths, path]);
      this.changes.fire();
    }
    const all = this.paths();
    return { project: await this.view(all.find(known => samePath(known, path)) ?? path), warnings: await this.warnings(all) };
  }

  async remove(body: Record<string, unknown>): Promise<{ removed: true }> {
    const path = this.known(body.path);
    const kind = await this.probe(path);
    const folders = this.ownFolders(path, kind);
    this.writeProjects(this.paths(true).filter(known => !samePath(known, path)));
    // The project's own entries go with it, so no trust stays behind for a project the page can no longer show. A folder trusted
    // through a parent, or by another project's entry, is a different entry and stays. A bad trust.json does not hold a remove.
    const { value, bad } = readObject(this.trustPath);
    if (!bad && Array.isArray(value.folders)) {
      const next = value.folders.filter(entry => typeof entry !== 'string' || !folders.some(folder => samePath(entry, folder)));
      if (next.length !== value.folders.length) writePrivateFile(this.trustPath, JSON.stringify({ ...value, folders: next }, null, 2));
    }
    this.changes.fire();
    return { removed: true };
  }

  /**
   * Adds the project's folders to `trust.json`, or takes them out of it; a folder trusted through a parent stays trusted. A
   * workspace is trusted only with `folders`, the list the page showed in its confirm: when the file lists others now, the
   * answer is 409 and nothing is trusted.
   */
  async trust(body: Record<string, unknown>): Promise<{ project: PublicProject }> {
    const path = this.known(body.path);
    if (typeof body.trusted !== 'boolean') throw new ProjectsError(400, 'trusted must be true or false.');
    const kind = await this.probe(path);
    // A project whose folder is gone can still be untrusted: its entry must not stay behind.
    const folders = this.ownFolders(path, kind);
    if (body.trusted) {
      if (!kind) throw new ProjectsError(400, 'This project is missing.');
      if (!folders.length) throw new ProjectsError(400, 'The workspace file lists no folder to trust.');
      if (kind === 'workspace') {
        const shown = body.folders;
        if (!Array.isArray(shown) || shown.some(folder => typeof folder !== 'string')) throw new ProjectsError(400, 'folders must list the folders the workspace showed.');
        const same = shown.length === folders.length && folders.every(folder => shown.some(entry => samePath(entry as string, folder)));
        if (!same) throw new ProjectsError(409, "The workspace's folders changed; look again.");
      }
    }
    const { value, bad } = readObject(this.trustPath);
    if (bad) throw new ProjectsError(409, `${this.trustPath} is not valid JSON; fix or delete it before trust is changed.`);
    const known = Array.isArray(value.folders) ? value.folders as unknown[] : [];
    const next = body.trusted
      ? [...known, ...folders.filter(folder => !known.some(entry => typeof entry === 'string' && samePath(entry, folder)))]
      : known.filter(entry => typeof entry !== 'string' || !folders.some(folder => samePath(entry, folder)));
    if (existsSync(this.trustPath) || next.length) writePrivateFile(this.trustPath, JSON.stringify({ ...value, folders: next }, null, 2));
    this.changes.fire();
    return { project: await this.view(path) };
  }

  /** Whether every one of these folders is trusted now, and there is at least one. */
  trusted(folders: readonly string[]): boolean {
    return folders.length > 0 && folders.every(folder => isTrusted(this.options.dataFolder, folder));
  }

  /** Whether the path is still a project the person added. */
  has(path: string): boolean {
    return this.paths().some(known => samePath(known, path));
  }

  /** The folders a project trusts for itself: its own path, or the folders of its workspace file. */
  private ownFolders(path: string, kind: ProjectKind | undefined): string[] {
    return kind === 'folder' || (!kind && !workspaceFile.test(path)) ? [path] : workspaceFolders(path);
  }

  /** The folders of a project: itself, or the folders of its workspace file. */
  roots(path: string): string[] {
    return workspaceFile.test(path) && existsSync(path) && !this.isFolder(path) ? workspaceFolders(path) : [path];
  }

  /** Whether `cwd` is inside the project's folder, or inside one of its workspace's folders. */
  contains(path: string, cwd: string): boolean {
    return this.roots(path).some(root => isInside(root, cwd));
  }

  /**
   * Checks a path a client names: absolute, and an existing folder or `.code-workspace` file. Returns it as given (a project
   * keeps its path as typed) with its kind.
   */
  async check(value: unknown): Promise<{ path: string; kind: ProjectKind }> {
    const path = this.path(value);
    const kind = await this.probe(path);
    if (!kind) throw new ProjectsError(400, 'path must be an existing folder or .code-workspace file.');
    return { path, kind };
  }

  private path(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > pathLimit || !isAbsolute(value)) throw new ProjectsError(400, 'path must be an absolute path.');
    return value;
  }

  /** The path of a project the user added (404 for any other), as it is kept in projects.json. */
  known(value: unknown): string {
    const path = this.path(value);
    const found = this.paths().find(known => samePath(known, path));
    if (!found) throw new ProjectsError(404, 'No such project.');
    return found;
  }

  private isFolder(path: string): boolean {
    try { return statSync(path).isDirectory(); } catch { return false; }
  }

  /** The kind of a path, or undefined when it is missing, another kind of file, or did not answer in time. */
  private async probe(path: string): Promise<ProjectKind | undefined> {
    const info = await this.timed((this.options.stat ?? stat)(path));
    if (!info) return undefined;
    if (info.isDirectory()) return 'folder';
    return info.isFile() && workspaceFile.test(path) ? 'workspace' : undefined;
  }

  /** The answer of `work`, or undefined when it fails or takes longer than `statMs`. */
  private async timed<T>(work: Promise<T>): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([
      work.then(value => ({ value }), () => ({ value: undefined })),
      new Promise<{ value: undefined }>(done => { timer = setTimeout(() => done({ value: undefined }), this.options.statMs ?? 2_000); }),
    ]);
    clearTimeout(timer);
    return answer.value;
  }

  private async view(path: string): Promise<PublicProject> {
    const kind = await this.probe(path);
    const name = basename(path) || path;
    if (!kind) return { path, name, kind: workspaceFile.test(path) ? 'workspace' : 'folder', folders: [], trusted: false, missing: true };
    const folders = kind === 'folder' ? [path] : workspaceFolders(path);
    return { path, name, kind, folders, trusted: this.trusted(folders), missing: false };
  }

  /** Part 3.8: a folder reached by two paths gets two workspace keys, so the page says so. */
  private async warnings(paths: string[]): Promise<ProjectWarning[]> {
    const groups = new Map<string, string[]>();
    await Promise.all(paths.map(async path => {
      const real = await this.timed(realpath(path));
      if (real === undefined) return;
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      groups.set(key, [...(groups.get(key) ?? []), path]);
    }));
    // Listed in the order the projects were added.
    return [...groups.values()].filter(group => group.length > 1).map(group => {
      const ordered = paths.filter(path => group.includes(path));
      return { code: 'same-real-path' as const, paths: ordered, message: `${ordered.join(' and ')} lead to the same folder, so each gets its own state, settings, and Squad runs.` };
    });
  }

  /** The paths of projects.json; a missing or bad file lists none (`strict`: a bad file is refused, so a write does not replace it). */
  private paths(strict = false): string[] {
    const { value, bad } = readObject(this.projects);
    if (bad && strict) throw new ProjectsError(409, `${this.projects} is not valid JSON; fix or delete it before a project is changed.`);
    const list = Array.isArray(value.projects) ? value.projects as unknown[] : [];
    return list.map(entry => (entry as { path?: unknown } | null)?.path).filter((path): path is string => typeof path === 'string' && isAbsolute(path));
  }

  private writeProjects(paths: string[]): void {
    writePrivateFile(this.projects, JSON.stringify({ projects: paths.map(path => ({ path })) }, null, 2));
  }
}
