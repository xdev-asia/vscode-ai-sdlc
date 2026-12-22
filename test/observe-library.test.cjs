const assert = require('node:assert/strict');
const { test } = require('node:test');
const { emptyLibraryBase, libraryBase, noteHash, planLibrarySync } = require('../dist/observe-library.js');
const { skillHash } = require('../dist/skill-sync.js');

const now = Date.UTC(2026, 11, 23);
const note = (id, text, pinned = false) => ({ id, text, source: 'You', pinned, time: now });
const skill = (name, instructions) => ({ id: name, name, description: '', instructions, enabled: true });
const document = (name, hash) => ({ name, kind: 'markdown', description: '', hash });
const here = ({ skills = [], memory = [], artifacts = [] } = {}) => ({ skills, memory, artifacts });
const there = ({ rev = 1, skills = [], memory = [], artifacts = [] } = {}) => ({ rev, skills, memory, artifacts });

test('a copy of a note comes down in the same sync that replaces the note it was made from', () => {
  // Both changed n1; the server holds the other text under n1 and this machine's as a copy.
  const local = here({ memory: [note('n1', 'Use pnpm 9')] });
  const remote = there({ memory: [note('n1', 'Use pnpm 10'), note('copy-1', 'Use pnpm 9')] });
  const base = { ...emptyLibraryBase(), memory: { n1: noteHash(note('n1', 'Use pnpm 9')) } };
  assert.deepEqual(planLibrarySync(local, remote, base).memory.pull.map(item => item.text), ['Use pnpm 10', 'Use pnpm 9']);
  // A note that stays here keeps its double away, as before.
  const kept = here({ memory: [note('n1', 'Use pnpm 10'), note('n2', 'Use pnpm 9')] });
  assert.deepEqual(planLibrarySync(kept, remote, base).memory.pull, []);
  // The other way round: a note of the server that this sync replaces there does not hold back the same text from here.
  const mine = here({ memory: [note('n1', 'New text'), note('n3', 'Use pnpm 10')] });
  const agreed = { ...emptyLibraryBase(), memory: { n1: noteHash(note('n1', 'Use pnpm 10')) } };
  assert.deepEqual(planLibrarySync(mine, there({ memory: [note('n1', 'Use pnpm 10')] }), agreed).memory.upsert.map(item => item.id), ['n1', 'n3']);
});

test('what both sides agreed on is remembered while they differ, so a change that came in between is taken, not written over', () => {
  const before = { skills: { S: skillHash(skill('S', 'v1')) }, memory: { n1: noteHash(note('n1', 'One')) }, artifacts: { doc: 'h1' } };
  const local = here({ skills: [skill('S', 'v1')], memory: [note('n1', 'One')], artifacts: [{ name: 'Doc', hash: 'h1' }] });
  // The answer to what this machine sent holds a teammate's change that this machine has not read yet.
  const remote = there({ skills: [skill('S', 'v2')], memory: [note('n1', 'Two')], artifacts: [document('Doc', 'h2')] });
  const base = libraryBase(local, remote, before);
  assert.deepEqual(base, before);
  const next = planLibrarySync(local, remote, base);
  assert.deepEqual([next.memory.upsert, next.artifacts.upsert, next.skills.upsert], [[], [], []], 'nothing of a teammate is replaced');
  assert.deepEqual([next.memory.pull.length, next.artifacts.pull.length, next.skills.pulled, next.skills.conflicts], [1, 1, 1, 0]);
  // Deleted by a teammate in between: it leaves this machine too, instead of going back.
  const gone = planLibrarySync(local, there(), libraryBase(local, there(), before));
  assert.deepEqual([gone.memory.removeLocal, gone.artifacts.removeLocal, gone.skills.removedLocal], [['n1'], ['Doc'], 1]);
  assert.deepEqual([gone.memory.upsert, gone.artifacts.upsert, gone.skills.upsert], [[], [], []]);
});

test('a change made here after the sync sent or took an item starts from what was sent or taken', () => {
  const before = { ...emptyLibraryBase(), artifacts: { doc: 'h1' } };
  // h2 was sent, and changed to h3 here before the sync ended: the server holds this machine's own text, not a teammate's.
  const base = libraryBase(here({ artifacts: [{ name: 'Doc', hash: 'h3' }] }), there({ artifacts: [document('Doc', 'h2')] }), before, new Set(['artifact doc h2']));
  assert.deepEqual(base.artifacts, { doc: 'h2' });
  // Deleted here before the sync ended: the next one removes it there.
  const removed = libraryBase(here(), there({ artifacts: [document('Doc', 'h2')] }), before, new Set(['artifact doc h2']));
  assert.deepEqual(planLibrarySync(here(), there({ artifacts: [document('Doc', 'h2')] }), removed).artifacts.remove, ['Doc']);
  // An item that was to be removed there and is still there, as one the workspace shares, comes back as it does today.
  const back = libraryBase(here(), there({ artifacts: [document('Doc', 'h1')] }), before);
  assert.deepEqual(planLibrarySync(here(), there({ artifacts: [document('Doc', 'h1')] }), back).artifacts.pull.map(item => item.name), ['Doc']);
});
