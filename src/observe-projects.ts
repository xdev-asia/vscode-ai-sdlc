/**
 * Which project of the operations web a run belongs to, in a workspace with several folders
 * (docs/specs/2026-12-23-folder-projects-design.md, part 2). Everything here is decided from the record of the folders and the run.
 */
import { sep } from 'node:path';
import type { RunRecord } from './squad-types';
import { pathKey } from './squad-worktree';
import { changeFigures, deliveryTime } from './value';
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
}

/** What VS Code and the daemon both know of a workspace that is sent to one address. It says where a run goes; the agreement of each says whether it may send it. */
export interface FolderRecord {
  /** A random id that tells the pictures of this workspace from those of other windows. It names nothing. */
  source: string;
  /** The home project first. Absent until a person chose: everything then goes to the first folder of the workspace. */
  folders?: AskedFolder[];
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * The folder of a repository: the deepest one that the repository is or lies in. Else one that lies in the repository, as when a part of it
 * is opened: one that is sent, since the whole repository is that project.
 */
export function folderOf(repository: string, folders: readonly AskedFolder[]): AskedFolder | undefined {
  const path = pathKey(repository);
  const around = folders.filter(folder => inside(path, folder.path)).sort((a, b) => b.path.length - a.path.length);
  const within = folders.filter(folder => inside(folder.path, path));
  return around[0] ?? within.find(folder => folder.sent) ?? within[0];
}

/**
 * The project a run is sent to, or undefined when it is not sent. `mine` are the folders that this host agreed to send beside home;
 * undefined for an agreement from before folders were chosen, which covers only what goes to the home project.
 */
export function projectOfRun(run: Pick<RunRecord, 'time' | 'trees'>, folders: readonly AskedFolder[], mine: readonly string[] | undefined): ProjectName | undefined {
  const home = folders[0], own = (run.trees ?? []).map(tree => folderOf(tree.repo, folders));
  if (!own.length) return home.project;
  if (own.some(folder => !folder?.sent)) return undefined;
  const first = own[0]!, where = run.time < (first.since ?? 0) ? home.project : first.project;
  if (mine ? own.some(folder => folder !== home && !mine.includes(folder!.path)) : where.id !== home.project.id) return undefined;
  return where;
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
  /** The runs that went into a run of another project: when that one was delivered, or undefined when it was not. */
  deliveredWith: ReadonlyMap<string, number | undefined>;
}

export function placesOf(runs: readonly RunRecord[], workflow: Workflow | undefined, project: (run: RunRecord) => ProjectName | undefined): RunPlaces {
  const of = new Map<string, ProjectName>(), byId = new Map(runs.map(run => [run.id, run]));
  for (const run of runs) {
    const where = project(run);
    if (where) of.set(run.id, where);
  }
  const spans = new Set<string>(), deliveredWith = new Map<string, number | undefined>();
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
    deliveredWith.set(run.id, deliveryTime(into));
  }
  return { of, spans, deliveredWith };
}
