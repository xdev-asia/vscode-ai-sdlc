/**
 * The spec digest in a Squad run: which specs a plan's tasks share, the artifact that keeps each digest, and what a step
 * is given. The text itself is made by spec-digest.ts. See docs/specs/2026-12-12-squad-token-savings-design.md, Feature 3.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { capDigests, digestHash, digestName, digestSpec, isSpecText, pathsIn, specsNamedIn, type SpecDigest } from './spec-digest';
import type { SquadChat } from './squad-chat';
import type { Job, RunRecord, RunTree } from './squad-types';

/** At most this many specs are digested for one plan: eight tasks, two to a spec. */
const specsPerPlan = 4;
const readLimit = 2_000_000;

/** The path as the artifact names it: below the workspace folder. */
const workspacePath = (repo: string, path: string): string => repo === '.' || !repo ? path : `${repo}/${path}`;

/** The text of a file inside `root`, or undefined: it is missing, is not a file, is large, or is a link that leaves `root`. */
async function readInside(root: string, path: string): Promise<string | undefined> {
  try {
    const file = await realpath(join(root, path));
    const outside = relative(await realpath(root), file);
    if (!outside || outside === '..' || outside.startsWith(`..${sep}`) || isAbsolute(outside)) return undefined;
    const info = await stat(file);
    return info.isFile() && info.size <= readLimit ? await readFile(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

/** A plan is finished when it has runs and none is active. A plan with no run yet (its approval is under way) is not. */
function finishedPlans(chat: SquadChat): (planId: string) => boolean {
  const runs = chat.read().runs ?? [];
  return planId => {
    const own = runs.filter(run => run.planId?.startsWith(planId));
    return own.length > 0 && own.every(run => run.status !== 'active');
  };
}

const source = (path: string, sha: string) => `source: ${path} @ ${sha}`;

/** The artifact of a digest, saved best effort: a full project, 12 digests, or a long name leave the prompts as they are. */
async function keep(chat: SquadChat, planId: string, path: string, digest: string, sha: string, run?: string): Promise<void> {
  try {
    await chat.artifacts?.saveDigest({ name: digestName(path, planId), content: digest, description: source(path, sha) }, run, finishedPlans(chat));
  } catch {
    // The digest goes into the prompts anyway; no plan or step is refused for its artifact.
  }
}

/**
 * At the approval of a plan, after its runs are made: the specs that two or more of its Claude Code tasks name in one
 * repository, which exist, and are long enough (xdevAi.squad.specDigestMinLines, and more than specDigestMaxChars). Each gets
 * one artifact, made from the worktree the steps will read; the artifact names the run when the plan made exactly one.
 * Returns the specs, for each run to keep. Nothing here fails the approval.
 */
export async function shareSpecs(chat: SquadChat, planId: string, jobs: readonly Job[], records: readonly RunRecord[], rootOf: (repo: string) => string | undefined): Promise<{ repo: string; path: string }[]> {
  const options = chat.host?.specDigest?.();
  if (!options) return [];
  const shared: { repo: string; path: string }[] = [];
  try {
    const repos = [...new Set(jobs.filter(job => job.kind === 'claude').map(job => job.repo ?? '.'))];
    for (const repo of repos) {
      const named = specsNamedIn(jobs.filter(job => job.kind === 'claude' && (job.repo ?? '.') === repo).map(job => job.brief), () => true);
      const root = rootOf(repo);
      const tree = records.flatMap(record => record.trees ?? []).find(candidate => candidate.target === repo);
      for (const { path } of named) {
        if (shared.length >= specsPerPlan) break;
        // It exists in the checkout; the steps read the worktree, which starts from a branch that may not have it.
        const inCheckout = root ? await readInside(root, path) : undefined;
        const text = tree ? await readInside(tree.path, path) : inCheckout;
        if (inCheckout === undefined || text === undefined || !isSpecText(text, options.minLines, options.maxChars)) continue;
        shared.push({ repo, path });
        await keep(chat, planId, workspacePath(repo, path), digestSpec(text, options.maxChars), digestHash(text), records.length === 1 ? records[0].id : undefined);
      }
    }
  } catch {
    // Not a reason to refuse a plan: the steps look at the specs again.
  }
  return shared;
}

/**
 * What a step is given as `spec_digest`: for each spec of its plan that its brief names in its repository, the digest of
 * the file as it is in the step's own worktree now. The hash is compared with the artifact's; when it differs, or there is
 * no artifact, the digest is saved again (a new version). A file that is missing gives no digest. A step that continues
 * its session has the digest already and gets none. The total is cut to twice specDigestMaxChars.
 */
export async function stepDigests(chat: SquadChat, record: RunRecord, tree: Pick<RunTree, 'path' | 'target'>, brief: string, resumed: boolean): Promise<SpecDigest[]> {
  const options = chat.host?.specDigest?.();
  const planId = record.planId;
  if (!options || !planId || resumed || !record.specs?.length) return [];
  const named = new Set(pathsIn(brief));
  const entries: SpecDigest[] = [];
  const known = chat.artifacts ? await chat.artifacts.list().catch(() => []) : [];
  for (const { repo, path } of record.specs) {
    if (repo !== tree.target || !named.has(path)) continue;
    const text = await readInside(tree.path, path);
    if (text === undefined || !isSpecText(text, options.minLines, options.maxChars)) continue;
    const sha = digestHash(text);
    const digest = digestSpec(text, options.maxChars);
    const name = workspacePath(repo, path);
    const artifact = known.find(item => item.name.toLowerCase() === digestName(name, planId).toLowerCase());
    if (artifact?.description !== source(name, sha)) await keep(chat, planId, name, digest, sha);
    entries.push({ spec: name, digest, sha, full_spec: path });
  }
  return capDigests(entries, 2 * options.maxChars);
}

/** Removes the digests of the plan of `record` when no run of that plan is open any more: it was finished, or removed. */
export async function releaseDigests(chat: SquadChat, record: Pick<RunRecord, 'id' | 'planId'> | undefined): Promise<void> {
  const planId = record?.planId;
  if (!planId || !chat.artifacts) return;
  if ((chat.read().runs ?? []).some(run => run.id !== record.id && run.planId === planId && run.status === 'active')) return;
  await chat.artifacts.removeDigests(planId).catch(() => undefined);
}
