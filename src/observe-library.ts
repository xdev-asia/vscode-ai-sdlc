/**
 * The team library on the operations web: skills, Squad memory and shared artifacts of a project, kept on the
 * server and brought to every machine that works on the project. This decides what one sync sends, takes and
 * removes. Kept free of the VS Code API so tests can run it.
 */
import { createHash } from 'node:crypto';
import { isSyncCopy, mergeSkills, skillHash } from './skill-sync';
import type { ArtifactKind } from './squad-artifacts';
import { skillLimit, type Skill } from './squad-customizations';
import type { MemoryNote } from './squad-memory';

export type LibrarySkill = Pick<Skill, 'name' | 'description' | 'instructions'>;
export interface LibraryArtifact {
  name: string;
  kind: ArtifactKind;
  description: string;
  hash: string;
  by?: string;
}

/** What the server holds for a project. A document comes without its content. */
export interface LibraryIndex {
  rev: number;
  /** When the site's library came back from a backup; absent for one that never did, and from a site of before. */
  restored?: number;
  /** The version of each item and when it was saved, by `libraryItem`. */
  stamps?: ReadonlyMap<string, { version: number; updated: number }>;
  skills: LibrarySkill[];
  memory: MemoryNote[];
  artifacts: LibraryArtifact[];
}

/** The hash of each item when this machine and the server last agreed on it. */
export interface LibraryBase {
  skills: Record<string, string>;
  memory: Record<string, string>;
  artifacts: Record<string, string>;
}

export const emptyLibraryBase = (): LibraryBase => ({ skills: {}, memory: {}, artifacts: {} });

const hashOf = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
/** The same hash the server gives a document, so both sides can tell whether theirs differ. */
export const artifactHash = (kind: string, description: string, content: string) => hashOf(kind, description, content);
export const noteHash = (note: Pick<MemoryNote, 'text' | 'pinned'>) => hashOf(note.text, note.pinned === true);
const noteText = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

export type SyncAction = 'same' | 'push' | 'pull' | 'removeLocal' | 'removeRemote';

/**
 * What to do with one item, from its hash here, on the server, and when both last agreed. A side that still
 * matches the base takes the other side's change, and a side where the item is gone while the other did not
 * change it since means it was deleted there. When both changed, this machine's copy wins.
 */
export function syncAction(local: string | undefined, remote: string | undefined, base: string | undefined): SyncAction {
  if (local === remote) return 'same';
  if (local === undefined) return base !== undefined && base === remote ? 'removeRemote' : 'pull';
  if (remote === undefined) return base !== undefined && base === local ? 'removeLocal' : 'push';
  return local === base ? 'pull' : 'push';
}

export interface LibraryLocal {
  skills: readonly Skill[];
  memory: readonly MemoryNote[];
  /** Each artifact by name with the hash of its kind, description and content. */
  artifacts: readonly { name: string; hash: string }[];
}

export interface LibraryPlan {
  skills: {
    /** The skill list of this machine after the sync, with a teammate's conflicting copy kept as a disabled "(sync copy)". */
    merged: Skill[];
    changed: boolean;
    upsert: LibrarySkill[];
    remove: string[];
    pulled: number;
    conflicts: number;
    /** Conflicts whose text of the teammate, and skills of the team, that found no room among the skills of this machine. */
    uncopied: number;
    left: string[];
    /** Skills a teammate deleted, which leave this machine too. */
    removedLocal: number;
  };
  memory: { upsert: MemoryNote[]; remove: string[]; pull: MemoryNote[]; removeLocal: string[] };
  /** Names of artifacts to send, to ask the server to remove, to fetch, and to remove here. */
  artifacts: { upsert: string[]; remove: string[]; pull: LibraryArtifact[]; removeLocal: string[] };
}

export function planLibrarySync(local: LibraryLocal, remote: LibraryIndex, base: LibraryBase): LibraryPlan {
  const merge = mergeSkills(local.skills, remote.skills, base.skills, skillLimit);
  const wanted = merge.skills.filter(skill => !isSyncCopy(skill.name));
  const left = merge.left.map(skill => skill.name), kept = new Set(left);
  const remoteSkills = new Map(remote.skills.map(skill => [skill.name.toLowerCase(), skill]));
  const wantedNames = new Set(wanted.map(skill => skill.name.toLowerCase()));
  const skills: LibraryPlan['skills'] = {
    merged: merge.skills, pulled: merge.pulled, conflicts: merge.conflicts, uncopied: merge.uncopied.length, left,
    changed: JSON.stringify(merge.skills) !== JSON.stringify(local.skills),
    removedLocal: local.skills.filter(skill => !merge.skills.some(kept => kept.id === skill.id)).length,
    upsert: wanted.filter(skill => {
      const theirs = remoteSkills.get(skill.name.toLowerCase());
      return !theirs || skillHash(theirs) !== skillHash(skill);
    }).map(({ name, description, instructions }) => ({ name, description: description ?? '', instructions })),
    remove: remote.skills.filter(skill => !wantedNames.has(skill.name.toLowerCase()) && !kept.has(skill.name)).map(skill => skill.name)
  };

  const memory: LibraryPlan['memory'] = { upsert: [], remove: [], pull: [], removeLocal: [] };
  const localNotes = new Map(local.memory.map(note => [note.id, note]));
  const remoteNotes = new Map(remote.memory.map(note => [note.id, note]));
  const actions = new Map([...new Set([...localNotes.keys(), ...remoteNotes.keys()])].map(id => {
    const mine = localNotes.get(id), theirs = remoteNotes.get(id);
    return [id, syncAction(mine && noteHash(mine), theirs && noteHash(theirs), base.memory[id])] as const;
  }));
  // Two machines that noted the same thing by themselves hold it under two ids: neither copy travels. A note this sync replaces
  // or removes does not count: the text it had until now is the one a copy brings back.
  const said = (notes: readonly MemoryNote[], going: readonly SyncAction[], note: MemoryNote) =>
    notes.some(other => other.id !== note.id && !going.includes(actions.get(other.id)!) && noteText(other.text) === noteText(note.text));
  for (const [id, action] of actions) {
    const mine = localNotes.get(id), theirs = remoteNotes.get(id);
    if (action === 'push') {
      if (theirs || !said(remote.memory, ['push', 'removeRemote'], mine!)) memory.upsert.push(mine!);
    } else if (action === 'pull') {
      if (mine || !said(local.memory, ['pull', 'removeLocal'], theirs!)) memory.pull.push(theirs!);
    }
    else if (action === 'removeLocal') memory.removeLocal.push(id);
    else if (action === 'removeRemote') memory.remove.push(id);
  }

  const artifacts: LibraryPlan['artifacts'] = { upsert: [], remove: [], pull: [], removeLocal: [] };
  const localArtifacts = new Map(local.artifacts.map(item => [item.name.toLowerCase(), item]));
  const remoteArtifacts = new Map(remote.artifacts.map(item => [item.name.toLowerCase(), item]));
  for (const key of new Set([...localArtifacts.keys(), ...remoteArtifacts.keys()])) {
    const mine = localArtifacts.get(key), theirs = remoteArtifacts.get(key);
    const action = syncAction(mine?.hash, theirs?.hash, base.artifacts[key]);
    if (action === 'push') artifacts.upsert.push(mine!.name);
    else if (action === 'pull') artifacts.pull.push(theirs!);
    else if (action === 'removeLocal') artifacts.removeLocal.push(mine!.name);
    else if (action === 'removeRemote') artifacts.remove.push(theirs!.name);
  }
  return { skills, memory, artifacts };
}

/** An item as the stamps of an index name it. The site keeps a skill and a document by their name in lower case. */
export const libraryItem = (kind: 'skill' | 'note' | 'artifact', key: string) => `${kind} ${kind === 'note' ? key : key.toLowerCase()}`;

/** One text of an item, as `libraryBase` is told that this machine had it. */
export const libraryMark = (kind: 'skill' | 'note' | 'artifact', key: string, hash: string) => `${kind} ${key} ${hash}`;

/**
 * What both sides agree on after a sync, which the next one starts from: the server's text of an item when it is also the one
 * here, or one this machine had during the sync (`had`: read at its start, sent, or taken), so that a change made here meanwhile
 * starts from it. For an item that is here and differs, what was agreed `before` stays: a teammate's change that came in between is
 * then taken by the next sync, not replaced by the text it changed. Any other item, as one the server did not take or one this
 * machine could not save, is left out, so the next sync tries it again instead of reading it as deleted.
 */
export function libraryBase(local: LibraryLocal, remote: LibraryIndex, before: LibraryBase = emptyLibraryBase(), had: ReadonlySet<string> = new Set()): LibraryBase {
  const agree = (kind: 'skill' | 'note' | 'artifact', mine: ReadonlyMap<string, string>, theirs: ReadonlyMap<string, string>, was: Record<string, string>) => {
    const agreed: Record<string, string> = {};
    for (const key of new Set([...mine.keys(), ...theirs.keys()])) {
      const here = mine.get(key), there = theirs.get(key);
      if (there !== undefined && (here === there || had.has(libraryMark(kind, key, there)))) agreed[key] = there;
      else if (here !== undefined && was[key] !== undefined) agreed[key] = was[key];
    }
    return agreed;
  };
  // A skill keeps the name it has here, whatever case the server has it in.
  const names = new Map(local.skills.map(skill => [skill.name.toLowerCase(), skill.name]));
  return {
    skills: agree('skill', new Map(local.skills.filter(skill => !isSyncCopy(skill.name)).map(skill => [skill.name, skillHash(skill)])),
      new Map(remote.skills.map(skill => [names.get(skill.name.toLowerCase()) ?? skill.name, skillHash(skill)])), before.skills),
    memory: agree('note', new Map(local.memory.map(note => [note.id, noteHash(note)])), new Map(remote.memory.map(note => [note.id, noteHash(note)])), before.memory),
    artifacts: agree('artifact', new Map(local.artifacts.map(item => [item.name.toLowerCase(), item.hash])), new Map(remote.artifacts.map(item => [item.name.toLowerCase(), item.hash])), before.artifacts)
  };
}

/** How many items a plan moves, for the summary and to tell whether anything happened. */
export function planCounts(plan: LibraryPlan): { sent: number; received: number; removed: number } {
  return {
    sent: plan.skills.upsert.length + plan.memory.upsert.length + plan.artifacts.upsert.length,
    received: plan.skills.pulled + plan.skills.conflicts + plan.memory.pull.length + plan.artifacts.pull.length,
    removed: plan.skills.remove.length + plan.skills.removedLocal + plan.memory.remove.length + plan.memory.removeLocal.length + plan.artifacts.remove.length + plan.artifacts.removeLocal.length
  };
}
