import type { HandoffMode } from './squad-types';
import type { FileChange } from './squad-worktree';

/** The most characters of the whole `taken_over` object. */
export const handoffLimit = 3_000;
/** The most characters of what the old worker last said. */
export const progressLimit = 1_500;
/** The most entries of the old worker's live log, and the most characters of each. */
export const actionCount = 15;
export const actionLimit = 160;
/** The most changed files named. */
export const fileCount = 50;

/** Parts kept when the whole is over the limit, before a part is dropped to nothing. */
const progressFloor = 500;
const actionFloor = 5;
const fileFloor = 10;

export interface HandoffInput {
  /** `none` keeps the sentence of a takeover as it was before the summary. */
  mode: HandoffMode;
  /** The account the step was taken from. */
  from: string;
  /** A Review step edits nothing: it keeps its sentence. */
  review: boolean;
  /** The takeover happened in a fix round of failed checks. */
  fix: boolean;
  /** The old worker's live log, oldest first. */
  log: readonly { kind: string; text: string }[];
  /** What git measured in the worktree, as `worktrees.changes` returns it. */
  changes: readonly FileChange[];
  /** The last text the old worker wrote, when its transcript could be read. */
  progress?: string;
}

export interface HandoffObject {
  from: string;
  note: string;
  progress?: string;
  last_actions: { kind: string; text: string }[];
  changed_files: { path: string; status: FileChange['status']; added: number; removed: number; binary?: true }[];
  more_changed_files?: string;
  cut?: string;
}

export interface Handoff {
  /** The value of `taken_over`: a sentence, or Squad's summary. */
  taken_over: string | HandoffObject;
  /** `summary` when `taken_over` is the object. */
  mode: HandoffMode;
  /** The characters of `taken_over` as it is sent. */
  chars: number;
}

/** The one sentence a takeover had before the summary: another worker stopped, look at what it changed. */
export function takeoverSentence(review: boolean, fix: boolean): string {
  if (fix) return 'Another worker was fixing the failed checks of this task ("checks_failed") under an account that then had no usage left, and stopped. What it changed so far may be in your working directory: look at the uncommitted changes first, keep what is right, and fix the failures.';
  if (review) return 'Another worker started this review under an account that then had no usage left, and stopped without a report. Do the review from the start.';
  return 'Another worker started this task under an account that then had no usage left, and stopped. What it changed so far may be in your working directory: look at the uncommitted changes first, keep what is right, and finish the task.';
}

const summaryNote = (fix: boolean) => fix
  ? 'The previous worker was fixing the failed checks of this task ("checks_failed") and was stopped by an account limit, not by your task. The files listed are changed and uncommitted. Read `git diff` for them before editing, keep what is right, and fix the failures. Do not redo finished work.'
  : 'The previous worker was stopped by an account limit, not by your task. The files listed are changed and uncommitted. Read `git diff` for them before editing. Do not redo finished work.';

/** The last text a worker wrote in a transcript, or undefined when it wrote none. */
export function lastText(items: readonly { kind: string; text: string }[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const text = items[index].kind === 'text' ? items[index].text.trim() : '';
    if (text) return text;
  }
  return undefined;
}

/**
 * What the account that takes a step over is told of the work done. With `summary` (not for a Review step) it is an
 * object built from what Squad saw, with no model call: the account stopped, the last 15 actions, the files git
 * measured, and what the worker last said. Each part is cut on its own limit, and the whole is cut to 3,000
 * characters, progress first, then the oldest actions, then files; `cut` names every part that lost something. The
 * note is never cut. The text of the old worker is data, not instructions.
 */
export function handoffFor(input: HandoffInput): Handoff {
  if (input.mode === 'none' || input.review) {
    const sentence = takeoverSentence(input.review, input.fix);
    return { taken_over: sentence, mode: 'none', chars: sentence.length };
  }
  const cut = new Set<string>();
  let progress = input.progress?.trim() || undefined;
  if (progress && progress.length > progressLimit) {
    progress = progress.slice(0, progressLimit);
    cut.add('progress');
  }
  const actions = input.log.slice(-actionCount).map(item => {
    if (item.text.length > actionLimit) cut.add('last_actions');
    return { kind: item.kind, text: item.text.slice(0, actionLimit) };
  });
  const files = input.changes.slice(0, fileCount).map(file => ({
    path: file.path, status: file.status, added: file.added, removed: file.removed, ...(file.binary ? { binary: true as const } : {})
  }));
  let unnamed = input.changes.length - files.length;
  if (unnamed > 0) cut.add('changed_files');
  const build = (): HandoffObject => ({
    from: input.from, note: summaryNote(input.fix),
    ...(progress ? { progress } : {}),
    last_actions: actions, changed_files: files,
    ...(unnamed > 0 ? { more_changed_files: `${unnamed} more; "git status" lists them all` } : {}),
    ...(cut.size ? { cut: `Cut: ${['progress', 'last_actions', 'changed_files'].filter(part => cut.has(part)).join(', ')}` } : {})
  });
  const size = () => JSON.stringify(build()).length;
  const shrinkProgress = (floor: number) => {
    if (!progress || progress.length <= floor) return false;
    const next = Math.max(floor, progress.length - Math.max(size() - handoffLimit, 20));
    progress = next ? progress.slice(0, next) : undefined;
    cut.add('progress');
    return true;
  };
  const dropAction = (floor: number) => {
    if (actions.length <= floor) return false;
    actions.shift();
    cut.add('last_actions');
    return true;
  };
  const dropFile = (floor: number) => {
    if (files.length <= floor) return false;
    files.pop();
    unnamed++;
    cut.add('changed_files');
    return true;
  };
  const steps = [() => shrinkProgress(progressFloor), () => dropAction(actionFloor), () => dropFile(fileFloor), () => shrinkProgress(0), () => dropAction(0), () => dropFile(0)];
  while (size() > handoffLimit && steps.some(step => step())) { /* each pass takes something off */ }
  const taken = build();
  return { taken_over: taken, mode: 'summary', chars: JSON.stringify(taken).length };
}
