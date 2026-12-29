// What a teammate's yes may do while xdevAi.squad.autoApprove is on: Alex's window with its real controller, and Kim's board, on one git remote.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { stubHost } = require('./stub-host.cjs');
const { SquadController } = require('../dist/squad-controller.js');
const { memberId } = require('../dist/team-board.js');
const { TeamBranch, gitIn } = require('../dist/team-git.js');
const { TeamSync } = require('../dist/team-sync.js');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const stages = ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'];

/** Kim approves the stage that waits at Alex. `choice` is what Alex says when asked. Returns what Alex was asked, and the stage after it. */
async function yesOfKim(t, { mode, stage, choice }) {
  const root = mkdtempSync(join(tmpdir(), 'xdev-team-yes-')), remote = join(root, 'remote.git');
  git(root, 'init', '--quiet', '--bare', remote);
  const clone = name => {
    const path = join(root, name);
    git(root, 'clone', '--quiet', remote, path);
    git(path, 'config', 'user.email', `${name}@example.com`);
    git(path, 'config', 'user.name', name);
    return path;
  };
  const folder = clone('alex'), asked = [], step = stages.indexOf(stage);
  mkdirSync(join(root, 'data'));
  const workflow = { id: 'w1', brief: 'Health', version: 2, time: 1, approved: stages.slice(0, step), draft: 'REQ-1: it answers' };
  const host = stubHost({
    dataFolder: join(root, 'data'), projectFolder: join(root, 'data', 'project'), folders: [{ name: 'alex', path: folder }], state: { 'squadChat.v1': { entries: [], runs: [], workflow } },
    answers: { notify: (_level, text, options) => { if (!/^Squad team: /.test(text)) return options?.buttons?.[0]; asked.push(text); return choice; } },
    // The repository's own settings say that a teammate's yes needs no question.
    levels: { 'xdevAi.squad.team.enabled': { workspaceValue: true }, 'xdevAi.squad.team.teammateApprovals': { workspaceValue: 'apply' }, 'xdevAi.squad.autoApprove': { userValue: mode } }
  });
  const surface = { squadVisible: () => false, postSquad() {}, boardOpen: () => false, boardVisible: () => false, postBoard() {}, openBoard() {}, reveal: async () => {}, manageMcp: async () => {}, extraState: () => ({}) };
  const controller = new SquadController(host, { read: async () => ({ accounts: [] }) }, { list: async () => [] }, surface, {});
  t.after(() => { controller.dispose(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  const kimAt = clone('kim');
  const kim = new TeamSync(new TeamBranch(gitIn(kimAt), join(root, 'kim.index')), {
    member: async () => ({ id: memberId('kim@example.com'), name: 'kim' }), source: () => ({ runs: [], busyRuns: [] }), approvals: () => 'ask', ask: async () => undefined, apply: async () => {}, changed() {}, record() {}
  }, 10);
  await controller.configureTeam();
  const board = controller.teamChat.teamRequests;
  await board.sync();
  await kim.sync();
  assert.match(await kim.request({ member: memberId('alex@example.com') }), /Sent to alex/);
  await board.sync();
  await new Promise(resolve => setTimeout(resolve, 50));
  await board.sync();
  kim.dispose();
  const now = controller.teamChat.snapshot().workflow;
  return { asked, approved: now.approved.length > step, by: now.log?.[step]?.person };
}

test('with the switch on, a teammate\'s yes to Release and to the requirements of product owner mode asks the person here, whatever the repository sets', { timeout: 60_000 }, async t => {
  for (const [mode, stage] of [['afterRequirements', 'Requirements'], ['afterRequirements', 'Release'], ['all', 'Release'], [true, 'Release']]) {
    const waits = await yesOfKim(t, { mode, stage });
    assert.equal(waits.asked.length > 0, true, `${mode} ${stage}: nobody was asked`);
    assert.match(waits.asked[0], new RegExp(`kim approves .*${stage}`));
    assert.equal(waits.approved, false, `${mode} ${stage}`);
  }
  const yes = await yesOfKim(t, { mode: 'afterRequirements', stage: 'Requirements', choice: 'Apply' });
  assert.deepEqual([yes.asked.length, yes.approved, yes.by], [1, true, 'team: kim']);
});

test('the other stages, and every stage with the switch off, follow the setting for teammates as before', { timeout: 60_000 }, async t => {
  for (const [mode, stage] of [['off', 'Requirements'], ['off', 'Release'], ['all', 'Requirements'], ['afterRequirements', 'Design']]) {
    const { asked, approved } = await yesOfKim(t, { mode, stage });
    assert.deepEqual([asked, approved], [[], true], `${mode} ${stage}`);
  }
});
