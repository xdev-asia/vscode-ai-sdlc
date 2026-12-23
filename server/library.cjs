'use strict';
/**
 * The team library of each project: skills, Squad memory notes and shared documents. A machine sends what it
 * changed and takes what teammates changed, so every machine of a project ends up with the same library.
 * An item is kept as it was sent or not at all: a changed copy would look like a teammate's edit to the sender.
 * A text that is replaced or removed stays among the earlier versions of its item, and a text that two machines changed
 * at the same time is kept as a copy beside the other one, so that no teammate's text is lost.
 */
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join } = require('node:path');

const limits = {
  skills: 40, skillName: 80, skillDescription: 200, skillInstructions: 8_000,
  notes: 200, noteText: 300, artifacts: 100, artifactName: 80, artifactDescription: 300, artifactContent: 200_000,
  /** Earlier versions of one item, their characters in all, how long those of a removed item stay, and how many removed items are listed. */
  versions: 20, versionChars: 2_000_000, removedDays: 90, removed: 1_000,
  knowledgeEntries: 2_000, knowledgeTitle: 200, knowledgePath: 300, knowledgeRecent: 200, knowledgeMachines: 200, knowledgeTotal: 1_000_000
};
const kinds = ['markdown', 'html', 'text', 'json'];
const notePattern = /^[A-Za-z0-9-]{1,64}$/;
/** What an item is called in the versions, with the part of a shelf it is in. */
const partOf = { skill: 'skills', note: 'memory', artifact: 'artifacts' };
const hashOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
/** The same hash a machine gives a note. */
const noteHash = note => hashOf(note.text, note.pinned === true);
const single = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max && value === value.trim() && !/[\r\n\u0000]/.test(value);
/** A name is part of an address, which half of a character that is stored as two cannot be. */
const named = (value, max) => single(value, max) && !/\p{Surrogate}/u.test(value);
const items = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
/** An id made from these parts, of the shape a memory folder keeps: it gives a note with another one an id of its own. */
const noteId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
/** The text of a version of any kind. */
const textOf = version => version.content ?? version.instructions ?? version.text ?? '';
/** Whether two notes say the same: a machine does not take a note that differs from one it has only in this. */
const noteText = text => text.toLowerCase().replace(/\s+/g, ' ').trim();
/** The items a machine removed, each with the version of it that the machine saw here. One of before names no version. */
const removals = part => (Array.isArray(part?.remove) ? part.remove.slice(0, 500) : []).flatMap((key, at) => typeof key === 'string' && key.length <= 100
  ? [{ key, version: Number.isSafeInteger(part.removeVersions?.[at]) ? part.removeVersions[at] : undefined }] : []);
/** The first `max` characters, without half of one that is stored as two: such a text is no part of an address. */
const cut = (text, max) => text.slice(0, max).replace(/[\ud800-\udbff]$/, '');
const commitPattern = /^[0-9a-f]{7,64}$/;
const datePattern = /^\d{4}-\d\d-\d\dT[\d:.+Z-]{5,30}$/;
/**
 * The moment a date of git names (`2026-12-09T09:00:00+07:00`), or undefined when it is not a date or lies more than
 * a day after `now`: a commit is not made in the future, and a clock may be off by hours, not by more.
 */
function timeOf(value, now) {
  const time = typeof value === 'string' && datePattern.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= now + 86_400_000 ? time : undefined;
}
/** A path inside a repository: forward slashes, no drive, no leading slash, no `..`. */
const insidePath = value => single(value, limits.knowledgePath) && !/^([A-Za-z]:|[\\/])/.test(value) && !value.split(/[\\/]/).includes('..');
/** An https address without sign-in data, or undefined. It is kept as a page of the git host: without the `.git` and the slashes a clone's address may end in. */
function webAddress(value) {
  if (!single(value, 300)) return undefined;
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? `https://${url.host}${path}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The list of documents of a workspace's knowledge repository, as a machine read it from its clone. It holds paths
 * and titles, never content. Returns undefined when the list is not usable.
 */
function readKnowledge(input, now) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.head !== 'string' || !commitPattern.test(input.head)) return undefined;
  const entries = [];
  const seen = new Set();
  for (const item of items(input.entries).slice(0, limits.knowledgeEntries)) {
    if (!insidePath(item.path)) continue;
    // One document, however the machine wrote its path.
    const path = item.path.replace(/\\/g, '/');
    if (seen.has(path)) continue;
    seen.add(path);
    const title = typeof item.title === 'string' ? item.title.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, limits.knowledgeTitle) : '';
    entries.push({
      path, title: title || path.split('/').at(-1),
      size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : 0,
      ...(typeof item.hash === 'string' && /^[0-9a-f]{7,64}$/.test(item.hash) ? { hash: item.hash } : {}),
      ...(typeof item.commit === 'string' && commitPattern.test(item.commit) ? { commit: item.commit } : {}),
      ...(timeOf(item.date, now) !== undefined ? { date: item.date } : {})
    });
  }
  const recent = Array.isArray(input.recent) ? input.recent.filter(item => typeof item === 'string' && commitPattern.test(item)).slice(0, limits.knowledgeRecent) : [];
  const remote = webAddress(input.remote);
  return {
    head: input.head, recent: recent.includes(input.head) ? recent : [input.head, ...recent].slice(0, limits.knowledgeRecent),
    ...(remote ? { remote } : {}), ...(single(input.branch, 200) ? { branch: input.branch } : {}),
    ...(timeOf(input.headDate, now) !== undefined ? { headDate: input.headDate } : {}),
    ...(insidePath(input.entry) ? { entry: input.entry.replace(/\\/g, '/') } : {}),
    total: Math.max(entries.length, Number.isSafeInteger(input.total) ? Math.min(input.total, limits.knowledgeTotal) : 0), entries
  };
}

/** Writes the file beside and renames it: a crash, or a backup that reads meanwhile, finds the old text or the new one, never half of one. */
function replaceFile(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

class Library {
  constructor(dir, now = Date.now) {
    this.dir = join(dir, 'library');
    this.file = join(dir, 'library.json');
    this.now = now;
    this.projects = new Map();
    /** The knowledge repository of each workspace, by the id of the shelf the workspace shares. */
    this.knowledge = new Map();
    /** When this library came back from a backup, 0 for one that never did. A machine then takes nothing that is missing here for deleted. */
    this.restored = 0;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.file)) return;
    const data = JSON.parse(readFileSync(this.file, 'utf8'));
    this.restored = data.restored ?? 0;
    for (const [id, saved] of data.knowledge ?? []) this.knowledge.set(id, saved);
    let cutShort = false;
    for (const [id, saved] of data.projects ?? []) {
      this.projects.set(id, {
        rev: saved.rev ?? 0, removed: saved.removed ?? [], skills: new Map(saved.skills.map(item => [item.name.toLowerCase(), item])),
        memory: new Map(saved.memory.map(item => [item.id, item])), artifacts: new Map(saved.artifacts.map(item => [item.name.toLowerCase(), item]))
      });
      // The server stopped while the versions of this item were taken away.
      const shelf = this.projects.get(id), left = shelf.removed.filter(item => existsSync(this.versionsFile(id, item.kind, item.key)));
      cutShort ||= left.length < shelf.removed.length;
      shelf.removed = left;
    }
    // The list names a note by its text, so it leaves the file too.
    if (cutShort) this.save();
    this.prune();
  }

  save() {
    const data = JSON.stringify({ v: 1, projects: [...this.projects].map(([id, shelf]) => [id, {
      rev: shelf.rev, removed: shelf.removed, skills: [...shelf.skills.values()], memory: [...shelf.memory.values()], artifacts: [...shelf.artifacts.values()]
    }]), knowledge: [...this.knowledge], ...(this.restored ? { restored: this.restored } : {}) });
    replaceFile(this.file, data);
  }

  shelf(project) {
    let shelf = this.projects.get(project);
    if (!shelf) this.projects.set(project, shelf = { rev: 0, removed: [], skills: new Map(), memory: new Map(), artifacts: new Map() });
    return shelf;
  }

  artifactFile(project, name) {
    return join(this.dir, project, `${hashOf(name.toLowerCase())}.txt`);
  }

  /** Everything in a project's library; a document comes without its content, which is asked for by name. */
  index(project) {
    const shelf = this.projects.get(project);
    return {
      rev: shelf?.rev ?? 0, skills: [...(shelf?.skills.values() ?? [])], memory: [...(shelf?.memory.values() ?? [])],
      artifacts: [...(shelf?.artifacts.values() ?? [])]
    };
  }

  /**
   * A document with its content. The server writes a document first and then its record: when it stopped in between, the file
   * holds a text that the record does not name, and the one it names is the last of the versions.
   */
  artifact(project, name) {
    const key = String(name).toLowerCase(), item = this.projects.get(project)?.artifacts.get(key);
    const file = item && this.artifactFile(project, item.name);
    if (!file || !existsSync(file)) return undefined;
    const content = readFileSync(file, 'utf8');
    if (hashOf(item.kind, item.description, content) === item.hash) return { ...item, content };
    const last = this.history(project, 'artifact', key)?.versions.at(-1);
    return { ...item, content: last?.version === (item.version ?? 1) ? last.content : content };
  }

  versionsFile(project, kind, key) {
    return join(this.dir, project, 'history', `${kind}-${hashOf(key)}.json`);
  }

  /** The file of an item's earlier versions, or undefined when there is none. */
  history(project, kind, key) {
    try {
      return JSON.parse(readFileSync(this.versionsFile(project, kind, key), 'utf8'));
    } catch {
      // None yet. A file that is damaged does not stop the shelf: its item starts a new one.
      return undefined;
    }
  }

  /** The key an item is kept under: a note by its id, a skill and a document by their name in lower case. */
  keyOf(kind, key) {
    return typeof key !== 'string' || !Object.hasOwn(partOf, kind) ? undefined : kind === 'note' ? key : key.toLowerCase();
  }

  /**
   * The earlier versions of an item, the newest first, each with its text, who saved it and when. `current` is the version
   * that is on the shelf now, absent for a removed item. Undefined for an item the shelf never had, or no longer knows.
   */
  versions(project, kind, wanted) {
    const key = this.keyOf(kind, wanted), shelf = this.projects.get(project);
    if (key === undefined || !shelf) return undefined;
    const item = shelf[partOf[kind]].get(key), kept = this.history(project, kind, key);
    if (!item && !kept) return undefined;
    return { kind, key, name: item ? item.name ?? item.text : kept.name, ...(item ? { current: item.version ?? 1 } : {}), versions: (kept?.versions ?? []).toReversed() };
  }

  /** The items that were removed and whose versions can still be read, the newest first. */
  removedOf(project) {
    return (this.projects.get(project)?.removed ?? []).toReversed();
  }

  /** Takes the earlier versions of an item away, such as a secret that was saved by mistake. What is on the shelf now stays. */
  forgetVersions(project, kind, wanted) {
    const key = this.keyOf(kind, wanted), shelf = this.projects.get(project);
    if (key === undefined || !shelf || !this.history(project, kind, key)) return false;
    rmSync(this.versionsFile(project, kind, key), { force: true });
    if (this.unlist(shelf, kind, key)) this.save();
    return true;
  }

  /** Takes an item off the list of removed ones. */
  unlist(shelf, kind, key) {
    const left = shelf.removed.filter(item => item.kind !== kind || item.key !== key), listed = left.length < shelf.removed.length;
    shelf.removed = left;
    return listed;
  }

  /** The versions of an item that was removed long ago go, and those of the oldest ones when there are too many. */
  prune() {
    const since = this.now() - limits.removedDays * 86_400_000;
    let changed = false;
    for (const [project, shelf] of this.projects) {
      const kept = shelf.removed.filter(item => item.at >= since).slice(-limits.removed);
      for (const item of shelf.removed) if (!kept.includes(item)) rmSync(this.versionsFile(project, item.kind, item.key), { force: true });
      changed ||= kept.length < shelf.removed.length;
      shelf.removed = kept;
    }
    if (changed) this.save();
  }

  /**
   * Adds an item that is about to be replaced or removed to its earlier versions. A document comes with its content. The
   * version can be there already, when the server stopped before the change it was kept for was saved.
   */
  keepVersion(project, kind, key, item) {
    const kept = (this.history(project, kind, key)?.versions ?? []).filter(old => old.version !== (item.version ?? 1) || textOf(old) !== textOf(item));
    kept.push({ version: 1, ...item });
    const size = version => textOf(version).length;
    let total = kept.reduce((sum, version) => sum + size(version), 0);
    while (kept.length > 1 && (kept.length > limits.versions || total > limits.versionChars)) total -= size(kept.shift());
    replaceFile(this.versionsFile(project, kind, key), JSON.stringify({ kind, key, name: item.name ?? item.text, versions: kept }));
  }

  /** The number of the version that is saved now: one more than the last, also after the item was removed and came back. */
  nextVersion(project, kind, key, old) {
    return (old ? old.version ?? 1 : this.history(project, kind, key)?.versions.at(-1)?.version ?? 0) + 1;
  }

  /** Takes an item off its shelf and keeps its text among the versions. */
  remove(project, shelf, kind, key, by) {
    const items = shelf[partOf[kind]], item = items.get(key);
    if (!item) return 0;
    this.keepVersion(project, kind, key, kind === 'artifact' ? { ...item, content: this.artifact(project, key)?.content ?? '' } : item);
    if (kind === 'artifact') rmSync(this.artifactFile(project, item.name), { force: true });
    items.delete(key);
    this.unlist(shelf, kind, key);
    shelf.removed.push({ kind, key, name: cut(item.name ?? item.text, limits.noteText), by, at: this.now() });
    return 1;
  }

  /**
   * Keeps a note that two machines changed as a note of its own. Its id is made from its text, so the same change that
   * is sent twice makes one copy, and from a number when someone changed that copy since. Returns the id, or undefined when
   * the shelf is full.
   */
  copyNote(project, shelf, old) {
    for (let number = 1; number <= limits.notes; number++) {
      const id = noteId(old.id, old.text, number), there = shelf.memory.get(id);
      if (there && noteText(there.text) !== noteText(old.text)) continue;
      if (there) return id;
      if (shelf.memory.size >= limits.notes) return undefined;
      shelf.memory.set(id, { ...old, id, version: this.nextVersion(project, 'note', id), source: cut(`Changed twice · ${old.by}`, 40) });
      this.unlist(shelf, 'note', id);
      return id;
    }
    return undefined;
  }

  /** The same for a document: “Design (kept copy)”, then “(kept copy 2)” when that name holds another text. */
  copyArtifact(project, shelf, old, content) {
    for (let number = 1; number <= limits.artifacts; number++) {
      const mark = ` (kept copy${number > 1 ? ` ${number}` : ''})`, name = cut(old.name, limits.artifactName - mark.length).trimEnd() + mark, key = name.toLowerCase();
      if (shelf.artifacts.has(key)) {
        if (this.artifact(project, key)?.content === content) return name;
        continue;
      }
      if (shelf.artifacts.size >= limits.artifacts) return undefined;
      replaceFile(this.artifactFile(project, name), content);
      shelf.artifacts.set(key, { ...old, name, version: this.nextVersion(project, 'artifact', key) });
      this.unlist(shelf, 'artifact', key);
      return name;
    }
    return undefined;
  }

  /**
   * Applies one machine's changes. An item that does not fit is left out and named in `skipped`.
   * A note or a document comes with `base`, the hash of what the machine and this server last agreed on, empty when they
   * never did. When the text here is neither that one nor the new one, a teammate changed it meanwhile: the new text takes
   * its place and the teammate's is kept as a copy, named in `kept`. A machine of before that sends no `base` and gets no copy.
   * A removal comes with the version the machine saw: an item that a teammate changed since stays, named in `stayed`.
   * A note `fromFile` is as git left it in a memory folder, and nobody wrote it: when its text is an earlier one of that note, also of one that
   * was removed, it is not taken and named in `earlier`.
   * So does a skill, in `seen`, 0 when there was none: one that a teammate changed since is not replaced and named in
   * `overtaken`. A skill has no copy here, so the machine reads again and keeps both texts itself.
   */
  apply(project, by, changes) {
    const shelf = this.shelf(project), now = this.now(), skipped = [], kept = [], stayed = [], overtaken = [], earlier = [];
    let applied = 0;
    const stamp = { by, updated: now };
    const changedTwice = (item, held, next) => typeof item.base === 'string' && held !== item.base && held !== next;
    const removeAll = (kind, part) => {
      for (const { key: wanted, version } of removals(part)) {
        const key = this.keyOf(kind, wanted), item = shelf[partOf[kind]].get(key);
        if (item && version !== undefined && version !== (item.version ?? 1)) stayed.push({ kind, key });
        else applied += this.remove(project, shelf, kind, key, by);
      }
    };

    for (const skill of items(changes?.skills?.upsert).slice(0, limits.skills)) {
      const description = skill.description ?? '';
      const fits = named(skill.name, limits.skillName) && typeof description === 'string' && description.length <= limits.skillDescription && !/[\r\n]/.test(description)
        && typeof skill.instructions === 'string' && skill.instructions.trim() && skill.instructions.length <= limits.skillInstructions;
      const key = fits ? skill.name.toLowerCase() : '';
      if (!fits || (!shelf.skills.has(key) && shelf.skills.size >= limits.skills)) {
        skipped.push(`skill ${String(skill.name).slice(0, 80)}`);
        continue;
      }
      const old = shelf.skills.get(key), changed = old && (old.instructions !== skill.instructions || old.description !== description);
      if (changed && Number.isSafeInteger(skill.seen) && skill.seen !== (old.version ?? 1)) {
        overtaken.push({ kind: 'skill', key });
        continue;
      }
      const next = { name: skill.name, description, instructions: skill.instructions, version: this.nextVersion(project, 'skill', key, old), ...stamp };
      if (changed) this.keepVersion(project, 'skill', key, old);
      shelf.skills.set(key, next);
      this.unlist(shelf, 'skill', key);
      applied++;
    }
    removeAll('skill', changes?.skills);

    for (const note of items(changes?.memory?.upsert).slice(0, limits.notes)) {
      const fits = typeof note.id === 'string' && notePattern.test(note.id) && single(note.text, limits.noteText);
      if (!fits || (!shelf.memory.has(note.id) && shelf.memory.size >= limits.notes)) {
        skipped.push(`note ${String(note.id).slice(0, 64)}`);
        continue;
      }
      const old = shelf.memory.get(note.id);
      const next = {
        id: note.id, text: note.text, source: typeof note.source === 'string' ? cut(note.source.replace(/\s+/g, ' '), 40) : '',
        pinned: note.pinned === true, time: typeof note.time === 'number' && Number.isFinite(note.time) && note.time > 0 ? note.time : now,
        version: this.nextVersion(project, 'note', note.id, old), ...stamp
      };
      if (note.fromFile === true && !(old && noteHash(old) === noteHash(next)) && this.history(project, 'note', note.id)?.versions.some(version => noteHash(version) === noteHash(next))) {
        earlier.push({ kind: 'note', key: note.id });
        continue;
      }
      if (old && noteHash(old) !== noteHash(next)) this.keepVersion(project, 'note', note.id, old);
      shelf.memory.set(note.id, next);
      this.unlist(shelf, 'note', note.id);
      if (old && changedTwice(note, noteHash(old), noteHash(next)) && noteText(old.text) !== noteText(next.text)) {
        const copy = this.copyNote(project, shelf, old);
        kept.push({ kind: 'note', key: note.id, name: old.text, ...(copy ? { copy } : {}) });
      }
      applied++;
    }
    removeAll('note', changes?.memory);

    for (const artifact of items(changes?.artifacts?.upsert).slice(0, limits.artifacts)) {
      const description = artifact.description ?? '';
      const fits = named(artifact.name, limits.artifactName) && kinds.includes(artifact.kind) && typeof description === 'string' && description.length <= limits.artifactDescription
        && typeof artifact.content === 'string' && artifact.content.trim() && artifact.content.length <= limits.artifactContent;
      const key = fits ? artifact.name.toLowerCase() : '', old = shelf.artifacts.get(key);
      if (!fits || (!old && shelf.artifacts.size >= limits.artifacts)) {
        skipped.push(`document ${String(artifact.name).slice(0, 80)}`);
        continue;
      }
      const hash = hashOf(artifact.kind, description, artifact.content), before = old && old.hash !== hash ? this.artifact(project, key)?.content : undefined;
      if (before !== undefined) this.keepVersion(project, 'artifact', key, { ...old, content: before });
      const version = this.nextVersion(project, 'artifact', key, old);
      replaceFile(this.artifactFile(project, artifact.name), artifact.content);
      shelf.artifacts.set(key, { name: artifact.name, kind: artifact.kind, description, size: artifact.content.length, version, hash, ...stamp });
      this.unlist(shelf, 'artifact', key);
      if (before !== undefined && changedTwice(artifact, old.hash, hash) && before !== artifact.content) {
        const copy = this.copyArtifact(project, shelf, old, before);
        kept.push({ kind: 'artifact', key, name: old.name, ...(copy ? { copy } : {}) });
      }
      applied++;
    }
    removeAll('artifact', changes?.artifacts);

    if (applied) {
      shelf.rev++;
      this.save();
      this.prune();
    }
    return { applied, skipped, kept, stayed, overtaken, earlier, ...this.index(project) };
  }

  /**
   * Takes the list of documents a machine read from its clone of the workspace's knowledge repository. The list of
   * the newest commit is kept: a clone that is behind does not turn the list back, and is shown as behind.
   * Returns whether this list is the one kept now, or undefined when it is not usable.
   */
  setKnowledge(shelf, machine, by, input) {
    const now = this.now(), next = readKnowledge(input, now);
    if (!next) return undefined;
    const kept = this.knowledge.get(shelf);
    // Of two lines of commits the later head wins, by its moment: the dates carry time zones, so their text does not sort by time.
    const when = list => timeOf(list.headDate, now) ?? -Infinity;
    const newer = !kept || kept.head === next.head || next.recent.includes(kept.head)
      || (!kept.recent.includes(next.head) && when(next) > when(kept));
    const machines = { ...(kept?.machines ?? {}) };
    machines[machine.id] = { label: machine.label, head: next.head, at: now };
    const newest = Object.entries(machines).sort((a, b) => b[1].at - a[1].at).slice(0, limits.knowledgeMachines);
    const changed = newer && (!kept || kept.head !== next.head || JSON.stringify(kept.entries) !== JSON.stringify(next.entries) || kept.entry !== next.entry || kept.remote !== next.remote);
    this.knowledge.set(shelf, { ...(newer ? { ...next, by, updated: changed ? now : kept.updated } : kept), machines: Object.fromEntries(newest) });
    this.save();
    return { kept: newer, changed, head: this.knowledge.get(shelf).head };
  }

  /** The knowledge of a workspace with the commit each machine's clone is at, or undefined when no machine sent one. */
  knowledgeOf(shelf) {
    const kept = this.knowledge.get(shelf);
    if (!kept) return undefined;
    const { machines, recent, ...index } = kept;
    return {
      ...index,
      machines: Object.values(machines).sort((a, b) => b.at - a.at).map(machine => ({
        ...machine, state: machine.head === kept.head ? 'current' : recent.includes(machine.head) ? 'behind' : 'other'
      }))
    };
  }

  forgetKnowledge(shelf) {
    if (this.knowledge.delete(shelf)) this.save();
  }

  /** Takes a machine that was removed out of every knowledge list. The lists stay. Returns whether a list named it. */
  forgetMachine(id) {
    let named = false;
    for (const kept of this.knowledge.values()) {
      if (!kept.machines || !Object.hasOwn(kept.machines, id)) continue;
      delete kept.machines[id];
      named = true;
    }
    if (named) this.save();
    return named;
  }

  /** Removes everything a project's library holds. */
  forget(project) {
    this.forgetKnowledge(project);
    if (!this.projects.delete(project)) return;
    rmSync(join(this.dir, project), { recursive: true, force: true });
    this.save();
  }

  /** How much the library holds, for the storage figures; with `wanted`, only the shelves it accepts. */
  totals(wanted = () => true) {
    let skills = 0, notes = 0, artifacts = 0, bytes = 0;
    for (const [id, shelf] of this.projects) {
      if (!wanted(id)) continue;
      skills += shelf.skills.size;
      notes += shelf.memory.size;
      artifacts += shelf.artifacts.size;
      for (const item of shelf.artifacts.values()) bytes += item.size;
      for (const item of shelf.skills.values()) bytes += item.instructions.length;
    }
    return { skills, notes, artifacts, bytes };
  }
}

module.exports = { Library, libraryLimits: limits, artifactHash: (kind, description, content) => hashOf(kind, description, content) };
