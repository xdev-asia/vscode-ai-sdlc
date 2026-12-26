// Auto approve on the daemon's page: check 2 of docs/specs/2026-12-22-auto-approve-design.md, with real git and a stand-in for Claude Code.
const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { openFlow, until } = require('./daemon-flow.cjs');

test('with the switch on, a workflow goes from the first draft to a waiting Release draft, and nothing leaves the worktree', { timeout: 120_000 }, async t => {
  const { api, data, path, git, visit } = await openFlow(t, { settings: { 'xdevAi.sdlc.verifyCommands': ['node check.cjs'] }, files: { 'check.cjs': "require('node:fs').accessSync('NEW.md');\n" } });
  await api('/api/accounts/add', { provider: 'claude', name: 'Two' });
  const page = await visit();
  const { tab, say, state, yes, choose, refused, run } = page;
  const [one, two] = await until(() => state().accounts.length === 2 && state().accounts.map(({ id }) => id), 'the accounts');
  say({ type: 'assignAll', account: one });
  await until(() => state().seats.Implement?.account === one, 'the seats');
  say({ type: 'workspace', action: 'autoApprove', on: true });
  await choose(/^Everything up to Release$/);
  const asked = await yes(/^Turn on auto approve\?$/);
  assert.match(asked.payload.detail, /use the account of Lead.*their steps wait for you/, 'one account for every role');
  assert.deepEqual(asked.payload.buttons, ['Turn On']);
  await until(() => state().teamChat.autoApprove, 'the switch');
  say({ ...state().seats.Lead, type: 'save', role: 'Lead', account: two });
  await until(() => state().seats.Lead.account === two, 'the account of Lead');

  const workflow = () => state().teamChat.workflow;
  const head = git('rev-parse', 'HEAD');
  say({ type: 'workspace', action: 'start', brief: 'A page about new things' });
  await until(workflow, 'the workflow');
  say({ type: 'workspace', action: 'draft', id: workflow().id, step: 0 });
  await until(() => { assert.deepEqual(refused(), []); return workflow().approved.length === 5 && workflow().draft; }, `the Release draft: ${JSON.stringify(state().teamChat.entries.slice(-3))}`, 90_000);
  assert.deepEqual(workflow().log.map(({ stage, auto, person }) => [stage, auto ?? false, person]), [
    ['Requirements', true, undefined], ['Design', true, undefined], ['Plan', false, undefined], ['Build', false, undefined], ['Verify', true, undefined]
  ]);
  assert.deepEqual(workflow().checks.map(({ command, ok }) => [command, ok]), [['node check.cjs', true]]);
  assert.equal(run().steps.length, 2);
  assert.deepEqual(run().gates.map(({ kind, auto, by }) => [kind, auto, by]), [['plan', true, undefined]]);

  // One question in all, and nothing left the worktree: main is as it was, and the branch has the commit of the run and no changelog.
  assert.equal(tab.got.filter(({ channel, type, payload }) => channel === 'ui' && type === 'request' && payload?.modal).length, 1);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(path, 'NEW.md')), false);
  const { branch, merged, pushed } = run().trees[0];
  assert.deepEqual([merged, pushed], [undefined, undefined]);
  assert.equal(git('rev-list', '--count', `main..${branch}`), '1');
  assert.equal(git('ls-tree', '--name-only', branch).includes('CHANGELOG.md'), false);

  say({ type: 'squadChat', action: 'autoApproveOff' });
  await until(() => !state().teamChat.autoApprove, 'the end of it');
  assert.equal(tab.got.filter(({ channel, type, payload }) => channel === 'ui' && type === 'request' && payload?.modal).length, 1, 'turning it off asks nothing');
  // The audit log has one entry for each approval, with ids and no text of a draft.
  const audited = () => readFileSync(join(data, 'audit', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(({ action }) => /^auto_approve/.test(action));
  await until(() => audited().length === 6, 'the entries of the audit log');
  assert.deepEqual(audited().map(({ action, details }) => details.stage ?? details.kind ?? `${action} ${details.on}`), ['auto_approve_switch true', 'Requirements', 'Design', 'plan', 'Verify', 'auto_approve_switch false']);
  assert.doesNotMatch(JSON.stringify(audited()), /REQ-1|new things/);
});
