import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digestAuthor, digestLimit, digestPlan, digestPrefix, isDigestName } from './spec-digest';

export const artifactKinds = ['markdown', 'html', 'text', 'json'] as const;
export type ArtifactKind = typeof artifactKinds[number];

export const artifactNameLimit = 80;
export const artifactDescriptionLimit = 300;
export const artifactContentLimit = 200_000;
export const artifactLimit = 100;
const linkLimit = 500;
/** How long a change waits for another window's change, and when a lock is taken to be left behind. */
const lockWaitMs = 10_000;
const lockStaleMs = 30_000;
const busyCodes = ['EPERM', 'EACCES', 'EBUSY'];

/**
 * Removes the lock folder. On Windows another window's look at the folder (its `stat`) can make the removal fail for a moment;
 * a lock that stayed would hold every other window until it is taken to be stale, 30 s later, so the removal is tried again.
 */
async function release(path: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await rmdir(path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'ENOENT' || !busyCodes.includes(code)) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}
const extensions: Record<ArtifactKind, string> = { markdown: 'md', html: 'html', text: 'txt', json: 'json' };

export interface SquadArtifact {
  id: string;
  name: string;
  kind: ArtifactKind;
  description: string;
  /** The page on claude.ai this artifact was published as, if any. Only people it is shared with there can open it. */
  link?: string;
  /** The account, role, or person that saved it last. */
  author: string;
  /** The Squad run it came from, if any. */
  run?: string;
  /** The repositories it tells of, where Squad knows them: it is sent to the operations web only when the folder of each is. */
  repos?: string[];
  time: number;
  updated: number;
  /** How many times it was saved. */
  version: number;
  size: number;
}

export interface ArtifactInput {
  name?: unknown;
  kind?: unknown;
  description?: unknown;
  content?: unknown;
  link?: unknown;
}

/** A digest Squad made: its author and the reserved name both. A user's artifact that happens to be named `Digest: …` is not one. */
export const isDigest =(artifact: Pick<SquadArtifact, 'name' | 'author'>): boolean => artifact.author === digestAuthor && isDigestName(artifact.name);

function nameOf(input: unknown): string {
  const name = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length > artifactNameLimit) throw new Error(`Give the artifact a name of 1 to ${artifactNameLimit} characters.`);
  return name;
}

/** A claude.ai artifact link, or nothing. Other addresses are refused so the panel never shows an arbitrary link. */
export function artifactLink(input: unknown): string | undefined {
  if (input === undefined || input === null || input === '') return undefined;
  if (typeof input !== 'string' || input.length > linkLimit) throw new Error('The link must be a claude.ai artifact address.');
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('The link must be a claude.ai artifact address.');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'claude.ai' || url.username || url.password) throw new Error('The link must be a claude.ai artifact address.');
  return url.toString();
}

/** Says whether the artifact that is here now, if any, is the one a change was made for. */
export type StillThere = (there: { kind: ArtifactKind; description: string; content: string } | undefined) => boolean;

/**
 * Documents every account of a project can read and write: a design, a report, a spec. A page published on
 * claude.ai belongs to the account that made it, so the content is kept here and the page is only linked.
 * Each artifact is one file next to an index, in a folder shared by every window that opens the project.
 */
export class SquadArtifacts {
  private writes = Promise.resolve();
  private readonly saved = new Set<(artifact: SquadArtifact, content: string) => void>();

  /** `lockWaitMs`: how long a change waits for another window's change; tests give a loaded machine longer. */
  constructor(readonly dir: string, private readonly lockWait = lockWaitMs) {}

  /** Calls the listener after each save made in this window, with what was saved. */
  onDidSave(listener: (artifact: SquadArtifact, content: string) => void): { dispose(): void } {
    this.saved.add(listener);
    return { dispose: () => this.saved.delete(listener) };
  }

  /** Newest first. */
  async list(): Promise<SquadArtifact[]> {
    try {
      const parsed = JSON.parse(await readFile(join(this.dir, 'index.json'), 'utf8')) as unknown;
      if (!Array.isArray(parsed)) return [];
      return (parsed as SquadArtifact[])
        .filter(item => item && typeof item.id === 'string' && /^[a-f0-9-]{36}$/.test(item.id) && typeof item.name === 'string' && artifactKinds.includes(item.kind))
        .sort((a, b) => b.updated - a.updated);
    } catch {
      return [];
    }
  }

  /** Whether the list of artifacts can be read. `list` gives none for a lost or damaged one, which must not look like artifacts that were deleted. */
  async readable(): Promise<boolean> {
    try {
      return Array.isArray(JSON.parse(await readFile(join(this.dir, 'index.json'), 'utf8')));
    } catch {
      return false;
    }
  }

  /** The file that holds an artifact's content, for a worker to read. */
  file(artifact: Pick<SquadArtifact, 'id' | 'kind'>): string {
    return join(this.dir, `${artifact.id}.${extensions[artifact.kind]}`);
  }

  private async find(key: unknown): Promise<SquadArtifact> {
    const wanted = typeof key === 'string' ? key.trim().toLowerCase() : '';
    const artifact = wanted ? (await this.list()).find(item => item.id === wanted || item.name.toLowerCase() === wanted) : undefined;
    if (!artifact) throw new Error('There is no artifact with that name or id.');
    return artifact;
  }

  async read(key: unknown): Promise<SquadArtifact & { content: string }> {
    const artifact = await this.find(key);
    try {
      return { ...artifact, content: await readFile(this.file(artifact), 'utf8') };
    } catch {
      throw new Error(`The content of “${artifact.name}” is missing.`);
    }
  }

  /**
   * Adds an artifact, or replaces the one with the same name. `quiet` is for a copy that came from a sync: listeners are not told.
   * With `still`, the text is taken as it is, also without a description, and only when the artifact here is the one that was looked at.
   * The name prefix `Digest: ` is reserved for `saveDigest`: no other caller can create or replace a digest.
   * `repos` are the repositories the text tells of; null when they are not known. Without it they stay as they were.
   */
  async save(input: ArtifactInput, author: string, run?: string, quiet = false, still?: StillThere, repos?: readonly string[] | null): Promise<SquadArtifact> {
    return this.put(input, author, run, quiet, undefined, still, repos);
  }

  /**
   * Saves the digest of a spec (see spec-digest.ts) under the fixed author `Squad digest`. At most `digestLimit` digests are
   * kept: a new one past that removes the oldest digest of a plan that `finished` names (by the 8 characters of its id) and
   * no other artifact; when there is none, or the project holds its 100 artifacts, the save is refused.
   */
  async saveDigest(input: ArtifactInput, run?: string, finished: (planId: string) => boolean = () => false): Promise<SquadArtifact> {
    if (typeof input?.name !== 'string' || !isDigestName(nameOf(input.name))) throw new Error(`A digest is named “${digestPrefix}…”.`);
    return this.put({ ...input, kind: 'markdown' }, digestAuthor, run, true, finished);
  }

  /** Removes the digests of one plan (by its id, or the first 8 characters of it), and only those. Returns how many. */
  async removeDigests(planId: string): Promise<number> {
    const plan = planId.slice(0, 8);
    return this.update(async artifacts => {
      const mine = artifacts.filter(item => isDigest(item) && digestPlan(item.name) === plan);
      for (const item of mine) {
        artifacts.splice(artifacts.indexOf(item), 1);
        await rm(this.file(item), { force: true });
      }
      return mine.length;
    });
  }

  private async put(input: ArtifactInput, author: string, run: string | undefined, quiet: boolean, finished?: (planId: string) => boolean, still?: StillThere, repos?: readonly string[] | null): Promise<SquadArtifact> {
    const name = nameOf(input?.name);
    if (!finished && isDigestName(name)) throw new Error(`The name prefix “${digestPrefix}” is reserved for the spec digests Squad makes. Choose another name.`);
    const content = typeof input?.content === 'string' ? input.content : '';
    if (!content.trim() || content.length > artifactContentLimit) throw new Error(`Give the artifact content of up to ${artifactContentLimit.toLocaleString('en-US')} characters.`);
    const description = typeof input?.description === 'string' ? input.description.replace(/\s+/g, ' ').trim().slice(0, artifactDescriptionLimit) : '';
    const kind = artifactKinds.find(candidate => candidate === input?.kind);
    if (input?.kind !== undefined && input.kind !== null && input.kind !== '' && !kind) throw new Error(`The kind is one of ${artifactKinds.join(', ')}.`);
    const link = artifactLink(input?.link);
    const by = author.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Unknown';
    const artifact = await this.update(async artifacts => {
      const existing = artifacts.find(item => item.name.toLowerCase() === name.toLowerCase());
      if (still) await this.check(existing, name, still);
      // Never replace someone's artifact: a digest of the same name is skipped, and the prompt keeps its digest.
      if (existing && finished && existing.author !== digestAuthor) throw new Error(`“${existing.name}” is not a digest made by Squad (another author saved it), so it is left as it is.`);
      if (!existing && finished) {
        const digests = artifacts.filter(isDigest);
        if (digests.length >= digestLimit) {
          // The oldest first; the first in the index when two were saved in the same millisecond.
          const gone = digests.filter(item => finished(digestPlan(item.name) ?? '')).reduce<SquadArtifact | undefined>((oldest, item) => !oldest || item.updated < oldest.updated ? item : oldest, undefined);
          if (!gone) throw new Error(`A project keeps at most ${digestLimit} digests, and none of them is of a finished plan.`);
          artifacts.splice(artifacts.indexOf(gone), 1);
          await rm(this.file(gone), { force: true });
        }
      }
      if (!existing && artifacts.length >= artifactLimit) throw new Error(`A project keeps ${artifactLimit} artifacts. Remove one first.`);
      const now = Date.now(), about = repos === undefined ? existing?.repos : repos;
      const next: SquadArtifact = {
        id: existing?.id ?? randomUUID(), name, kind: kind ?? existing?.kind ?? 'markdown',
        description: description || (still ? '' : existing?.description) || '', author: by, time: existing?.time ?? now, updated: now,
        version: (existing?.version ?? 0) + 1, size: content.length,
        // A save without a link keeps the page only for its own author, who can update that page. When another
        // account replaces the content, the page still shows the old document, so the link is dropped.
        ...(link ?? (existing?.author === by ? existing.link : undefined) ? { link: link ?? existing?.link } : {}),
        ...(run ?? existing?.run ? { run: run ?? existing?.run } : {}), ...(about ? { repos: [...about] } : {})
      };
      if (existing && existing.kind !== next.kind) await rm(this.file(existing), { force: true });
      await writeFile(this.file(next), content, 'utf8');
      if (existing) artifacts.splice(artifacts.indexOf(existing), 1, next);
      else artifacts.push(next);
      return next;
    });
    for (const listener of quiet ? [] : this.saved) {
      try {
        listener(artifact, content);
      } catch {
        // A listener never fails the save.
      }
    }
    return artifact;
  }

  /** Saves what a worker returned. One that is not valid is skipped, so a bad entry never fails the step. */
  async saveAll(inputs: readonly ArtifactInput[], author: string, run?: string): Promise<SquadArtifact[]> {
    const saved: SquadArtifact[] = [];
    for (const input of inputs) {
      try {
        saved.push(await this.save(input, author, run));
      } catch {
        // Skipped.
      }
    }
    return saved;
  }

  /** How many artifacts with a new name can still be saved. */
  async room(): Promise<number> {
    return Math.max(0, artifactLimit - (await this.list()).length);
  }

  /** Whether the artifact here is still the one a sync looked at, asked while no other change can come in between. */
  private async check(artifact: SquadArtifact | undefined, name: string, still: StillThere): Promise<void> {
    const content = artifact && await readFile(this.file(artifact), 'utf8').catch(() => '');
    if (!still(artifact && { kind: artifact.kind, description: artifact.description ?? '', content: content ?? '' })) throw new Error(`“${name}” changed meanwhile.`);
  }

  async remove(key: unknown, still?: StillThere): Promise<void> {
    const artifact = await this.find(key);
    await this.update(async artifacts => {
      const index = artifacts.findIndex(item => item.id === artifact.id);
      if (still) await this.check(artifacts[index], artifact.name, still);
      if (index >= 0) artifacts.splice(index, 1);
      await rm(this.file(artifact), { force: true });
    });
  }

  /** What a worker is told: the newest artifacts and the file each one can be read from. */
  async context(limit = 20): Promise<{ name: string; kind: ArtifactKind; description?: string; by: string; file: string }[]> {
    // The digests of specs are in the prompt already; they would take the places of real documents, which count in the 20.
    return (await this.list()).filter(artifact => !isDigest(artifact)).slice(0, limit).map(artifact => ({
      name: artifact.name, kind: artifact.kind, ...(artifact.description ? { description: artifact.description } : {}),
      by: artifact.author, file: this.file(artifact)
    }));
  }

  /**
   * Holds the index for one change. Every VS Code window that opens the project writes the same index, and
   * each reads it before it writes, so two windows must not do that at the same time. The lock is a folder,
   * which the file system creates for one caller only; a lock left by a window that died is taken over.
   */
  private async lock(): Promise<() => Promise<void>> {
    const path = join(this.dir, 'index.lock');
    const end = Date.now() + this.lockWait;
    for (;;) {
      try {
        await mkdir(path);
        return () => release(path);
      } catch (error) {
        // On Windows a folder another process has open, or that is being deleted, refuses with EPERM or EACCES instead of EEXIST.
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (code !== 'EEXIST' && !(process.platform === 'win32' && busyCodes.includes(code))) throw error;
      }
      const age = await stat(path).then(info => Date.now() - info.mtimeMs, () => 0);
      if (age > lockStaleMs) await rmdir(path).catch(() => undefined);
      else if (Date.now() > end) throw new Error('The shared artifacts are being changed by another window. Try again.');
      // A short, uneven pause: windows that all wake every 25 ms keep missing the moment the holder lets go.
      else await new Promise(resolve => setTimeout(resolve, 5 + Math.random() * 10));
    }
  }

  private update<T>(change: (artifacts: SquadArtifact[]) => Promise<T>): Promise<T> {
    const pending = this.writes.then(async () => {
      await mkdir(this.dir, { recursive: true });
      const unlock = await this.lock();
      try {
        const artifacts = await this.list();
        const result = await change(artifacts);
        // Written beside the index and renamed, so a reader never sees half a file.
        const draft = join(this.dir, `index.${randomUUID()}.tmp`);
        await writeFile(draft, JSON.stringify(artifacts, null, 1), 'utf8');
        await rename(draft, join(this.dir, 'index.json'));
        return result;
      } finally {
        await unlock();
        // This window's next change would take the lock again at once, before any other window's poll could find it free: let them in.
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    });
    this.writes = pending.then(() => undefined, () => undefined);
    return pending;
  }
}
