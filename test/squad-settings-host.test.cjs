// squad-settings.ts and squad-host.ts over a Host, with no VS Code: what the daemon runs them on.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { squadSettings } = require('../dist/squad-settings.js');
const { squadHost } = require('../dist/squad-host.js');
const { stubHost } = require('./stub-host.cjs');

const memoryKey = 'xdevAi.memory.folder';

test('a setting is read from the host again at each call, and two hosts do not share one', async () => {
  const one = stubHost({ settings: { 'xdevAi.squad.cleanupAfterDays': 30 } }), two = stubHost();
  const [first, second] = [squadSettings(one), squadSettings(two)];
  assert.deepEqual([first.cleanupDays(), second.cleanupDays()], [30, 7]);
  assert.equal(first.squadSetting('nothing', 'fallback'), 'fallback');
  await one.settings.update('xdevAi.squad.cleanupAfterDays', 3, 'user');
  assert.deepEqual([first.cleanupDays(), second.cleanupDays()], [3, 7]);
});

test('approval() leaves every decision to the person unless the settings say otherwise', () => {
  assert.deepEqual(squadSettings(stubHost()).approval(), { planApproval: 'manual', approver: 'human' });
  assert.deepEqual(squadSettings(stubHost({ settings: { 'xdevAi.squad.planApproval': 'auto', 'xdevAi.squad.approver': 'ai' } })).approval(), { planApproval: 'auto', approver: 'ai' });
  assert.deepEqual(squadSettings(stubHost({ settings: { 'xdevAi.squad.planApproval': 'yes', 'xdevAi.squad.approver': 'robot' } })).approval(), { planApproval: 'manual', approver: 'human' });
});

test('the memory folder is saved in the folder that has it in a workspace with several, else in the workspace, and never in the user settings', async () => {
  const folders = [{ name: 'a', path: '/work/a' }, { name: 'b', path: '/work/b' }];
  const saved = async options => {
    const host = stubHost(options);
    await squadSettings(host).saveMemoryFolder('docs/new');
    return host.asked('update');
  };
  const own = { [memoryKey]: { folders: { 'file:///work/a': 'docs/a' } } };
  assert.deepEqual(await saved({ folders, workspaceFile: 'file:///work/x.code-workspace', levels: own }), [[memoryKey, 'docs/new', 'folder', 'file:///work/a']]);
  assert.deepEqual(await saved({ folders, workspaceFile: 'file:///work/x.code-workspace' }), [[memoryKey, 'docs/new', 'workspace']]);
  assert.deepEqual(await saved({ folders: folders.slice(0, 1), levels: own }), [[memoryKey, 'docs/new', 'workspace']]);
  await assert.rejects(saved({}), /Open a folder first/);
});

test('an untrusted project gives no command, no variable, no MCP server and no answer to an issue', async t => {
  const path = mkdtempSync(join(tmpdir(), 'xdev-settings-host-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  writeFileSync(join(path, '.env'), 'TOKEN=abc\n');
  const options = { folders: [{ name: 'app', path }], settings: { 'xdevAi.squad.workerEnvFiles': { '.': ['.env'] }, 'xdevAi.sdlc.verifyCommands': ['npm test'] } };
  const trusted = squadSettings(stubHost(options)), untrusted = squadSettings(stubHost({ ...options, trusted: false }));
  assert.deepEqual(trusted.workerEnv('Tests', '.').env, { TOKEN: 'abc' });
  assert.deepEqual(untrusted.workerEnv('Tests', '.'), {});
  assert.deepEqual([trusted.verifyCommandsFor('.'), untrusted.verifyCommandsFor('.')], [['npm test'], []]);
  assert.deepEqual(untrusted.mcpGrants(), []);
  await assert.rejects(untrusted.issueExec('github')('gh', ['--version']), /Trust this workspace/);
  assert.deepEqual(Object.keys((await untrusted.preflightFacts(['.'])).repos), ['.']);
});

test('a folder that is not on this computer is no workspace folder', () => {
  const far = squadSettings(stubHost({ folders: [{ name: 'far', path: '/a/b', uri: 'vscode-vfs://github/a/b' }] }));
  assert.equal(far.workspaceFolder(), undefined);
  assert.deepEqual(far.workspaceRoots(), []);
});

test('the worker host runs over a Host: an untrusted project runs no check, and a slow CodeGraph is told through it', async () => {
  const build = options => {
    const host = stubHost(options);
    return { host, workers: squadHost({}, { host, settings: squadSettings(host), profiles: { list: async () => [] }, worktrees: {}, worktreeRoot: tmpdir() }) };
  };
  const { workers } = build({ folders: [{ name: 'app', path: tmpdir() }], trusted: false });
  await assert.rejects(workers.check(tmpdir(), 'npm test', new AbortController().signal), /Trust this workspace to run checks\./);
  assert.deepEqual(await workers.setupList('.'), { commands: [] });
  assert.equal(await workers.knowledge(), undefined);
  assert.equal((await workers.services()).trusted, false);
  assert.deepEqual(workers.issueSettings(), { comments: true, closeOnMerge: true });
  assert.deepEqual(build({ settings: { 'xdevAi.sdlc.issueComments': false } }).workers.issueSettings(), { comments: false, closeOnMerge: true });
});
