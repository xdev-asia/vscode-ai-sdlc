// Whole flows in the daemon, with no VS Code: check 2.1 of the phase 2 plan, and check 7 of docs/specs/2026-12-22-standalone-server-design.md.
const assert = require('node:assert/strict');
const { existsSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { openFlow, until } = require('./daemon-flow.cjs');

test('a request is planned, approved, built, reviewed and merged from the page', { timeout: 120_000 }, async t => {
  const { path, git, visit, planned } = await openFlow(t);
  const page = await visit();
  const { say, run, start, yes, settled } = page;
  const plan = await planned(page);
  assert.deepEqual(plan.jobs.map(({ role }) => role), ['Implement', 'Review']);
  assert.equal(existsSync(join(path, 'NEW.md')), false);
  for (const index of [0, 1]) {
    await start(index);
    await until(() => run().steps[index].status === 'done', `step ${index}`, 60_000);
  }
  await until(() => run().status === 'done' && run().trees[0].commit, 'the end of the run', 30_000);
  assert.equal(existsSync(join(path, 'NEW.md')), false, 'the work is in the worktree of the run');
  say({ type: 'squadChat', action: 'runMerge', id: run().id });
  // Nothing was run to check the work, so the guard of the merge says so in the dialog of the page too.
  const asked = await yes(/^This run is not checked\. Merge xdev\/squad\/\w+ into main\?$/);
  assert.deepEqual(asked.project, { path, name: 'shop' });
  await settled('runMerge');
  assert.equal(readFileSync(join(path, 'NEW.md'), 'utf8').trim(), 'new');
  await until(() => run().trees[0].merged, 'the merge in the run');
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  // The record of who said yes names the page, not VS Code.
  assert.deepEqual(run().gates.map(({ kind, from, by }) => ({ kind, from, by })), [{ kind: 'plan', from: 'page', by: 'Test' }, { kind: 'merge', from: 'page', by: 'Test' }]);
});

test('a step goes on with every page closed, and a page opened later shows its result', { timeout: 120_000 }, async t => {
  const go = join(tmpdir(), `xdev-go-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(go, { force: true }));
  const { daemon, path, visit, planned } = await openFlow(t, { tasks: [{ role: 'Implement', brief: `Write NEW.md. Wait for ${go}` }] });
  const page = await visit();
  await planned(page);
  await page.start(0);
  await until(() => page.run().steps[0].status === 'running', 'the worker', 30_000);
  await page.tab.close();
  const { controller, surface } = await daemon.cores.open(path);
  await until(() => !surface.squadVisible() && !surface.boardOpen(), 'the closed page');
  const step = () => controller.teamChat.snapshot().runs[0].steps[0];
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(step().status, 'running', 'it works on');
  writeFileSync(go, '');
  await until(() => step().status === 'done', 'the end of the step', 30_000);

  const later = await visit();
  await until(() => later.run()?.steps[0].status === 'done', 'the result on the new page');
  assert.equal(later.run().steps[0].summary, 'Wrote NEW.md.');
  await until(() => later.run().trees[0].commit, 'its commit', 30_000);
  // It is on the disk, not only in the daemon that ran it.
  const saved = JSON.parse(readFileSync(controller.stateFile, 'utf8'));
  assert.equal(saved['squadChat.v1'].runs[0].steps[0].status, 'done');
});
