/**
 * Which project of the operations web a run belongs to, in a workspace with several folders
 * (docs/specs/2026-12-23-folder-projects-design.md, part 2). Everything here is decided from the record of the folders and the run.
 */
import { existsSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { RunRecord } from './squad-types';
import { pathKey } from './squad-worktree';
import { changeFigures } from './value';
import type { Workflow } from './workflow';

export interface ProjectName { id: string; name: string }

/** A folder that a person was asked about. */
export interface AskedFolder {
  /** Its `pathKey` at that time: it stands for the folder also when that is gone. */
  path: string;
  /** What the workspace calls it. */
  name: string;
  project: ProjectName;
  sent: boolean;
  /** The first yes. 0 when nothing of this workspace was sent before it, so that it covers all runs. */
  since?: number;
  /** Other folders of the workspace that go with it, worked out each time and not kept: one of the same git repository, and where it was moved to. */
  also?: string[];
}

/** What decides where a run goes: a run, or what its workflow kept of one that was removed. */
export interface PlacedRun { time: number; trees?: readonly { repo: string }[] }

/** What VS Code and the daemon both know of a workspace that is sent to one address. It says where a run goes; the agreement of each says whether it may send it. */
export interface FolderRecord {
  /** A random id that tells the pictures of this workspace from those of other windows. It names nothing. */
  source: string;
  /** The home project first. Absent until a person chose: everything then goes to the first folder of the workspace. */
  folders?: AskedFolder[];
}

function readFolder(value: unknown): AskedFolder | undefined {
  const { path, name, project, sent, since } = (value ?? {}) as Partial<AskedFolder>;
  const whole = typeof path === 'string' && path && typeof name === 'string' && typeof sent === 'boolean' && (since === undefined || Number.isFinite(since))
    && typeof project?.name === 'string' && /^[0-9a-f]{16}$/.test(String(project.id));
  return whole ? { path, name, project: { id: project.id, name: project.name }, sent, ...(since === undefined ? {} : { since }) } : undefined;
}

/** A record as it was kept. One that was damaged is none, and folders that are not whole are left out: they would say wrongly what is sent. */
export function readRecord(value: unknown): FolderRecord | undefined {
  const { source, folders } = (value ?? {}) as Partial<FolderRecord>;
  if (typeof source !== 'string' || !/^[0-9a-f]{16}$/.test(source)) return undefined;
  const read = (Array.isArray(folders) ? folders : []).map(readFolder);
  return read[0]?.sent && read.every(folder => folder !== undefined) ? { source, folders: read as AskedFolder[] } : { source };
}

/**
 * The folders after a person answered which ones are sent. The record may have changed while the question was open, by the other host of this
 * computer: its home, the time of a first yes, and folders that this question did not name stay. `since`: the time for a folder that is sent for the first time.
 */
export function mergeFolders(now: readonly AskedFolder[] | undefined, answer: readonly AskedFolder[], since: number): AskedFolder[] {
  const kept = (folder: AskedFolder, sent: boolean): AskedFolder => {
    const from = now?.find(item => item.path === folder.path)?.since ?? folder.since ?? (sent ? since : undefined);
    return { path: folder.path, name: folder.name, project: folder.project, sent, ...(from === undefined ? {} : { since: from }) };
  };
  const [home = answer[0], ...others] = now ?? [], asked = new Map(answer.map(folder => [folder.path, folder]));
  const beside = [...others.map(folder => asked.get(folder.path) ?? folder), ...answer.filter(folder => folder.path !== home.path && !others.some(other => other.path === folder.path))];
  return [kept(home, true), ...beside.map(folder => kept(folder, folder.sent))];
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** Every place a folder has. */
export const placesOfFolder = (folder: Pick<AskedFolder, 'path' | 'also'>): string[] => [folder.path, ...folder.also ?? []];

/**
 * The folder of a repository: the deepest one that the repository is or lies in. Else one that lies in the repository, as when a part of it
 * is opened: one that is sent, since the whole repository is that project.
 */
export function folderOf(repository: string, folders: readonly AskedFolder[]): AskedFolder | undefined {
  const path = pathKey(repository), places = folders.flatMap(folder => placesOfFolder(folder).map(place => ({ folder, place })));
  const around = places.filter(({ place }) => inside(path, place)).sort((a, b) => b.place.length - a.place.length);
  const within = places.filter(({ place }) => inside(place, path)).map(({ folder }) => folder);
  return around[0]?.folder ?? within.find(folder => folder.sent) ?? within[0];
}

/** The project a run belongs to, or undefined when it is not sent. It is the same for each host of the computer. */
export function placeOfRun(run: PlacedRun, folders: readonly AskedFolder[]): ProjectName | undefined {
  const own = (run.trees ?? []).map(tree => folderOf(tree.repo, folders)), [first] = own;
  if (own.some(folder => !folder?.sent)) return undefined;
  return !first || run.time < (first.since ?? 0) ? folders[0].project : first.project;
}

/**
 * The project this host sends a run to, or undefined when it does not send it. `mine` are the folders that it agreed to send beside home;
 * undefined for an agreement from before folders were chosen, which covers only what goes to the home project.
 */
export function projectOfRun(run: PlacedRun, folders: readonly AskedFolder[], mine: readonly string[] | undefined): ProjectName | undefined {
  const where = placeOfRun(run, folders), [home] = folders;
  const agreed = mine ? (run.trees ?? []).every(tree => { const folder = folderOf(tree.repo, folders); return folder === home || mine.includes(folder?.path ?? ''); }) : where?.id === home.project.id;
  return agreed ? where : undefined;
}

/** The folder of the git repository that a path lies in, as git finds it; undefined for one in no repository, or that is gone. */
export function repositoryOf(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  for (let at = pathKey(path); ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return at;
    if (dirname(at) === at) return undefined;
  }
}

/** The projects that are sent, home first, each once: two folders of one repository are one project. */
export function sentProjects(folders: readonly AskedFolder[], mine: readonly string[] | undefined): ProjectName[] {
  const sent = folders.filter((folder, at) => at === 0 || (folder.sent && mine?.includes(folder.path))).map(folder => folder.project);
  return sent.filter((project, at) => sent.findIndex(other => other.id === project.id) === at);
}

/** What the picture of a project says of its runs beside what is in them. */
export interface RunPlaces {
  /** The project of each run by its id; a run that is not sent is not in it. */
  of: ReadonlyMap<string, ProjectName>;
  /** The runs of a change that is not whole in one project: what it saved cannot be said there. */
  spans: ReadonlySet<string>;
  /** The runs that went into a run of another project, with the last one they are in: it was checked and delivered for them. */
  wentInto: ReadonlyMap<string, RunRecord>;
}

export function placesOf(runs: readonly RunRecord[], workflow: Workflow | undefined, project: (run: RunRecord) => ProjectName | undefined): RunPlaces {
  const of = new Map<string, ProjectName>(), byId = new Map(runs.map(run => [run.id, run]));
  for (const run of runs) {
    const where = project(run);
    if (where) of.set(run.id, where);
  }
  const spans = new Set<string>(), wentInto = new Map<string, RunRecord>();
  for (const change of changeFigures(runs, workflow)) {
    if (new Set(change.runs.map(id => of.get(id)?.id)).size > 1) for (const id of change.runs) spans.add(id);
  }
  for (const run of runs) {
    let into = run.combinedInto ? byId.get(run.combinedInto) : undefined;
    if (!into || of.get(into.id)?.id === of.get(run.id)?.id) continue;
    // A run that combines others can go into another one: the last of them is what was delivered.
    for (const seen = new Set([run.id]); into.combinedInto && byId.has(into.combinedInto) && !seen.has(into.id);) {
      seen.add(into.id);
      into = byId.get(into.combinedInto)!;
    }
    wentInto.set(run.id, into);
  }
  return { of, spans, wentInto };
}
