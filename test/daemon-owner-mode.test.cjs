// Product owner mode on the daemon's page: checks 2, 6 and 11 of docs/specs/2026-12-24-product-owner-mode-design.md, with real git, one
// account and a stand-in for Claude Code. What the card looks like is checked in test/sdlc-webview.test.cjs and e2e/run-web-view.cjs.
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { openFlow, until } = require('./daemon-flow.cjs');

test('an idea on the page becomes a waiting Release draft with one yes and one account, and nothing leaves the worktree', { timeout: 120_000 }, async t => {
  const { path, git, visit } = await openFlow(t, { settings: { 'xdevAi.sdlc.verifyCommands': ['node check.cjs'] }, files: { 'check.cjs': "require('node:fs').accessSync('NEW.md');\n" } });
  const { tab, say, state, yes, choose, refused, run } = await visit();
  const account = await until(() => state().accounts[0]?.id, 'the account');
  say({ type: 'assignAll', account });
  await until(() => state().seats.Implement?.account === account, 'the seats');
  assert.equal(state().teamChat.owner, undefined);
  say({ type: 'workspace', action: 'autoApprove', on: true });
  await choose(/^I approve the requirements$/);
  const asked = await yes(/^Turn on product owner mode\?$/);
  assert.match(asked.payload.detail, /new session of the same account/);
  const card = () => state().teamChat.owner, shown = new Set();
  const reach = (kind, ms = 30_000) => until(() => { assert.deepEqual(refused(), []); shown.add(card()?.state); return card()?.state === kind && !state().teamChat.busy && card(); }, `the card “${kind}”: ${JSON.stringify(state().teamChat.entries.slice(-3))}`, ms);
  await reach('idea');
  const head = git('rev-parse', 'HEAD');
  say({ type: 'workspace', action: 'start', brief: 'A page about new things' });
  await reach('requirements');
  const { workflow } = state().teamChat;
  assert.deepEqual([workflow.approved.length, /REQ-1/.test(workflow.draft)], [0, true]);
  say({ type: 'workspace', action: 'approve', id: workflow.id, step: 0, output: workflow.draft, answers: {} });
  const release = await reach('release', 90_000);
  assert.ok(shown.has('working') && !shown.has('needs'), [...shown].join(', '));
  assert.deepEqual(release.requirements.map(({ id }) => id), ['REQ-1']);
  assert.deepEqual([release.checks, release.reviews], [{ passed: 1, total: 1 }, { count: 2, sameAccount: 2 }]);
  assert.ok(run().steps.every(step => step.gate.sameAccount));
  assert.deepEqual(state().teamChat.workflow.decisions, [{ question: 'Which colour?', answer: 'blue', by: 'lead' }]);
  // The dialog of the switch is the only question, and main is as it was.
  assert.equal(tab.got.filter(({ channel, type, payload }) => channel === 'ui' && type === 'request' && payload?.modal).length, 1);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(path, 'NEW.md')), false);
  const { branch, merged, pushed } = run().trees[0];
  assert.deepEqual([merged, pushed], [undefined, undefined]);
  assert.equal(git('ls-tree', '--name-only', branch).includes('CHANGELOG.md'), false);
});
