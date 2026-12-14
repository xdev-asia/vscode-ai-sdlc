const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { exploreCode, exploreQuery, findRepositories, labelRoots, resolveRepository, suggestRepository, workspaceRepositories } = require('../dist/squad-codegraph.js');

test('explore queries keep plain words only', () => {
  assert.equal(exploreQuery('--path /etc; rm -rf $(x) thêm màn monthly giống daily'), '--path /etc rm -rf x thêm màn monthly giống daily');
  assert.equal(exploreQuery('`$`'), '');
});

test('CodeGraph context is optional, bounded, and never blocks planning', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-cg-'));
  try {
    const calls = [];
    const run = async (file, args, options) => { calls.push({ file, args, options }); return '\u001b[1mdailyRules.ts\u001b[0m\n' + 'x'.repeat(7000); };
    assert.equal(await exploreCode(folder, 'daily', { run }), undefined, 'no index, no call');
    assert.equal(calls.length, 0);
    await mkdir(join(folder, '.codegraph'));
    const text = await exploreCode(folder, 'giống daily', { run });
    assert.match(text, /^dailyRules\.ts\n/);
    assert.match(text, /\[Truncated\]$/);
    assert.deepEqual(calls[0].args, ['explore', '--max-files', '6', '-p', folder, '--', 'giống daily']);
    assert.equal(calls[0].options.timeoutMs, 20000);
    assert.equal(await exploreCode(folder, 'x', { run: async () => { throw new Error('timeout'); } }), undefined);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(exploreCode(folder, 'x', { signal: controller.signal, run: async () => { throw new Error('aborted'); } }));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('nested repositories are found and the plan suggests one', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'xdev-repos-'));
  try {
    for (const path of ['apps/web-portal/.git', 'services/billing-api/.git', 'clinic/.git', 'clinic/clinic-web/.git', 'web/node_modules/pkg/.git']) {
      await mkdir(join(folder, path), { recursive: true });
    }
    const repos = await findRepositories(folder, async () => false);
    assert.deepEqual(repos, ['apps/web-portal', 'clinic', 'clinic/clinic-web', 'services/billing-api']);
    assert.deepEqual(await findRepositories(folder, async path => path === folder), ['.']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const repos = ['clinic', 'clinic/clinic-web', 'services/billing-api', 'apps/web-portal'];
  assert.equal(suggestRepository(repos, ['Implement in apps/web-portal: add src/pages/invoices/monthly']), 'apps/web-portal');
  assert.equal(suggestRepository(repos, ['Sửa clinic-web để hiển thị', 'clinic-web']), 'clinic/clinic-web');
  assert.equal(suggestRepository(repos, ['No repository here']), undefined);
  assert.equal(suggestRepository(['.'], ['anything']), '.');
});

test('a workspace with several folders lists the repositories of each one', async () => {
  const base = await mkdtemp(join(tmpdir(), 'xdev-roots-'));
  try {
    const first = join(base, 'studio');
    const second = join(base, 'tools');
    const third = join(base, 'other', 'tools');
    for (const path of ['studio/.git', 'studio/docs', 'tools/.git', 'other/tools/api/.git', 'other/tools/web/.git']) {
      await mkdir(join(base, path), { recursive: true });
    }
    const isRepository = async path => path === first || path === second;

    // One folder: the names of today.
    const single = labelRoots([{ name: 'studio', path: first }]);
    assert.deepEqual(await workspaceRepositories(single, isRepository), ['.']);
    assert.equal(resolveRepository(single, '.'), first);
    assert.equal(resolveRepository(single, 'services/api'), join(first, 'services', 'api'));

    // Several folders: the first keeps its names, the others are named after their folder.
    const roots = labelRoots([{ name: 'studio', path: first }, { name: 'tools', path: second }, { name: 'tools', path: third }]);
    assert.deepEqual(roots.map(root => root.label), ['', 'tools', 'tools~2']);
    assert.deepEqual(await workspaceRepositories(roots, isRepository), ['.', 'tools', 'tools~2/api', 'tools~2/web']);
    assert.equal(resolveRepository(roots, '.'), first);
    assert.equal(resolveRepository(roots, 'tools'), second);
    assert.equal(resolveRepository(roots, 'tools~2/api'), join(third, 'api'));
    assert.equal(resolveRepository(roots, 'docs'), join(first, 'docs'), 'a plain path stays in the first folder');

    // A folder named like an entry of the first folder gets another label, so no name means two places.
    const clash = labelRoots([{ name: 'studio', path: first }, { name: 'docs', path: second }], name => name === 'docs');
    assert.deepEqual(clash.map(root => root.label), ['', 'docs~2']);
    assert.equal(resolveRepository(clash, 'docs'), join(first, 'docs'));
    assert.equal(resolveRepository(clash, 'docs~2'), second);

    // Folder names from a .code-workspace file are free text.
    const odd = labelRoots([{ name: 'a', path: first }, { name: ' api/back end ', path: second }, { name: '..', path: third }]);
    assert.deepEqual(odd.map(root => root.label), ['', 'api-back end', 'folder']);

    // A name never leaves its folder.
    assert.equal(resolveRepository(roots, '../outside'), undefined);
    assert.equal(resolveRepository(roots, 'tools/../../outside'), undefined);
    assert.equal(resolveRepository(roots, join(base, 'studio')), undefined, 'absolute paths are refused');
    assert.equal(resolveRepository([], '.'), undefined);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  assert.equal(suggestRepository(['.', 'tools', 'tools~2/api'], ['Change tools~2/api/src/a.ts']), 'tools~2/api');
});

// D2: the index is built and refreshed by xDev. A stand-in for the `codegraph` program records every call.
const { execFileSync } = require('node:child_process');
const { access, readFile, writeFile } = require('node:fs/promises');
const { basename } = require('node:path');
const {
  CodegraphIndexes, CodegraphPauses, buildIndex, ensureExcluded, indexFolders, indexState, keepIndexes, missingIndex, refreshIndex
} = require('../dist/squad-codegraph.js');

/** A stand-in `codegraph`: records calls; init and index create `.codegraph`. `gate` holds a build until it is released. */
function standIn({ gate, fail } = {}) {
  const calls = [];
  let active = 0;
  let most = 0;
  const run = async (file, args, options) => {
    calls.push({ file, args: [...args], options });
    if (args[0] === '--version') return '1.6.2\n';
    active++;
    most = Math.max(most, active);
    try {
      if (gate) await gate;
      if (fail) throw fail;
      if (args[0] === 'init' || args[0] === 'index') await mkdir(join(options.cwd, '.codegraph'), { recursive: true });
      return 'done\n';
    } finally {
      active--;
    }
  };
  return { run, calls, most: () => most, work: () => calls.filter(call => call.args[0] !== '--version') };
}
const clock = (start = 0) => { let time = start; const now = () => time; now.add = ms => { time += ms; }; return now; };
const scratch = async prefix => mkdtemp(join(tmpdir(), prefix));
const noGit = async () => '';

test('D2 check 1: a missing index with a working program is a note; an off switch, no program, or no trust is none', async () => {
  const folder = await scratch('xdev-d2-note-');
  try {
    const roots = labelRoots([{ name: 'app', path: folder }]);
    const ok = standIn();
    assert.equal(await indexState(folder, { run: ok.run }), 'missing');
    assert.equal(await missingIndex(roots, '.', { enabled: true, trusted: true, mode: 'ask', run: ok.run }), folder, 'the full path, so two folders with one name stay apart');
    assert.equal(await missingIndex(roots, '.', { enabled: true, trusted: true, mode: 'auto', run: ok.run }), folder);
    assert.deepEqual([...new Set(ok.calls.map(call => call.args.join(' ')))], ['--version'], 'ask and auto detect with --version and run nothing else');
    for (const off of [{ enabled: false }, { trusted: false }, { mode: 'off' }]) {
      const quiet = standIn();
      assert.equal(await missingIndex(roots, '.', { enabled: true, trusted: true, mode: 'ask', ...off, run: quiet.run }), undefined, JSON.stringify(off));
      assert.equal(quiet.calls.length, 0, `${JSON.stringify(off)} starts nothing`);
    }
    const broken = async () => { throw new Error('spawn codegraph ENOENT'); };
    assert.equal(await indexState(folder, { run: broken }), 'no-cli');
    assert.equal(await missingIndex(roots, '.', { enabled: true, trusted: true, mode: 'ask', run: broken }), undefined);
    await mkdir(join(folder, '.codegraph'));
    const present = standIn();
    assert.equal(await indexState(folder, { run: present.run }), 'present');
    assert.equal(await missingIndex(roots, '.', { enabled: true, trusted: true, mode: 'ask', run: present.run }), undefined);
    assert.equal(present.calls.length, 0, 'an index that is there needs no program to be run');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 check 2: with ask nothing starts by itself; with auto one build starts and the caller is not held', async () => {
  const folder = await scratch('xdev-d2-auto-');
  try {
    const roots = labelRoots([{ name: 'app', path: folder }]);
    const indexes = new CodegraphIndexes();
    const asking = standIn();
    await keepIndexes(roots, ['.'], { mode: 'ask', indexes, minutes: 30, run: asking.run, trusted: true, git: noGit });
    assert.equal(asking.calls.length, 0, 'ask: no process starts');

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const auto = standIn({ gate });
    const options = { mode: 'auto', indexes, minutes: 30, run: auto.run, trusted: true, head: async () => 'abc', git: noGit };
    const work = keepIndexes(roots, ['.'], options);
    let returned = false;
    void work.then(() => { returned = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(returned, false, 'the build is still running: a caller that does not await it is not held');
    assert.deepEqual(auto.work().map(call => call.args), [['init', '-y', folder]]);
    // A second plan while it builds starts nothing.
    await keepIndexes(roots, ['.'], options);
    assert.equal(auto.work().length, 1);
    release();
    await work;
    assert.equal(indexes.running(folder), false);

    const untrusted = standIn();
    await keepIndexes(roots, ['.'], { mode: 'auto', indexes: new CodegraphIndexes(), minutes: 30, run: untrusted.run, trusted: false });
    assert.equal(untrusted.calls.length, 0, 'an untrusted workspace never runs it');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 check 3: a refresh waits for a new commit and for the minutes, and only one runs per folder', async () => {
  const folder = await scratch('xdev-d2-refresh-');
  try {
    await mkdir(join(folder, '.codegraph'));
    const indexes = new CodegraphIndexes();
    const now = clock(1_000_000);
    const stand = standIn();
    let commit = 'abc';
    const base = { run: stand.run, now, head: async () => commit, git: noGit, minutes: 30 };
    const first = await buildIndex(folder, indexes, { ...base, kind: 'rebuild' });
    assert.equal(first.status, 'built');
    assert.deepEqual(stand.work().map(call => call.args), [['index', folder]]);

    commit = 'def';
    now.add(5 * 60_000);
    assert.equal((await refreshIndex(folder, indexes, base)).status, 'recent', 'within the minutes of the last attempt');
    now.add(30 * 60_000);
    commit = 'abc';
    assert.equal((await refreshIndex(folder, indexes, base)).status, 'unchanged', 'HEAD is the recorded commit');
    assert.equal(stand.work().length, 1);

    commit = 'def';
    assert.equal((await refreshIndex(folder, indexes, base)).status, 'refreshed');
    assert.deepEqual(stand.work().at(-1).args, ['sync', '-q', folder]);
    assert.equal(stand.work().at(-1).options.cwd, folder);
    assert.equal(indexes.last(folder).commit, 'def');

    // An attempt that fails still counts as the last attempt.
    now.add(31 * 60_000);
    commit = 'ghi';
    const failing = standIn({ fail: new Error('boom') });
    assert.equal((await refreshIndex(folder, indexes, { ...base, run: failing.run })).status, 'failed');
    assert.equal((await refreshIndex(folder, indexes, { ...base, run: failing.run })).status, 'recent');
    assert.equal(failing.work().length, 1);

    // One at a time per folder.
    now.add(31 * 60_000);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const slow = standIn({ gate });
    const one = refreshIndex(folder, indexes, { ...base, run: slow.run });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(indexes.running(folder), true);
    assert.equal((await refreshIndex(folder, indexes, { ...base, run: slow.run, force: true })).status, 'busy');
    assert.equal((await buildIndex(folder, indexes, { ...base, run: slow.run, kind: 'rebuild' })).status, 'busy');
    release();
    assert.equal((await one).status, 'refreshed');
    assert.equal(slow.work().length, 1);
    assert.equal(indexes.running(folder), false);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 check 4: a build that times out, is cancelled, or fails keeps the last state, clears running, and says so', async () => {
  const folder = await scratch('xdev-d2-stop-');
  try {
    const indexes = new CodegraphIndexes();
    const pauses = new CodegraphPauses();
    const now = clock(10_000);
    const good = standIn();
    const base = { now, head: async () => 'abc', git: noGit, size: async () => 1234, pauses };
    assert.equal((await buildIndex(folder, indexes, { ...base, run: good.run })).status, 'built');
    const before = { ...indexes.last(folder) };
    assert.equal(good.work()[0].options.timeoutMs, 20 * 60_000, 'a build has a limit of 20 minutes');

    const timedOut = Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' });
    const slow = await buildIndex(folder, indexes, { ...base, run: standIn({ fail: timedOut }).run, kind: 'rebuild' });
    assert.equal(slow.status, 'timeout');
    assert.match(slow.problem, /time limit/i);
    assert.equal(indexes.running(folder), false);
    assert.deepEqual(indexes.last(folder), before, 'the last state is as it was');
    assert.equal(pauses.paused(folder, now()), true, 'a slow folder pauses like a slow query');

    const controller = new AbortController();
    const cancelling = buildIndex(folder, indexes, {
      ...base, kind: 'rebuild', signal: controller.signal,
      run: async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }); }
    });
    controller.abort();
    const cancelled = await cancelling;
    assert.equal(cancelled.status, 'cancelled');
    assert.match(cancelled.problem, /cancel/i);
    assert.equal(indexes.running(folder), false);
    assert.deepEqual(indexes.last(folder), before);

    const failed = await buildIndex(folder, indexes, { ...base, run: standIn({ fail: new Error('no space left') }).run, kind: 'rebuild' });
    assert.equal(failed.status, 'failed');
    assert.match(failed.problem, /no space left/);
    assert.deepEqual(indexes.last(folder), before);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 check 5 and (c): folders are the repositories\' own, one at a time, never a worktree', async () => {
  const base = await scratch('xdev-d2-folders-');
  try {
    const first = join(base, 'studio');
    const second = join(base, 'tools');
    const worktree = join(base, 'wt');
    for (const path of ['studio/api', 'tools/x', 'wt']) await mkdir(join(base, path), { recursive: true });
    await writeFile(join(worktree, '.git'), 'gitdir: /somewhere/.git/worktrees/wt\n');
    const roots = labelRoots([{ name: 'studio', path: first }, { name: 'tools', path: second }]);

    assert.deepEqual(await indexFolders(roots, ['.', 'api', 'tools', 'tools/x', '../outside']), [first, join(first, 'api'), second, join(second, 'x')]);
    // A repository inside the first folder that has no index of its own uses the first folder's, once.
    await mkdir(join(first, '.codegraph'));
    assert.deepEqual(await indexFolders(roots, ['.', 'api', 'tools']), [first, second]);

    const indexes = new CodegraphIndexes();
    const stand = standIn();
    const options = { indexes, minutes: 30, run: stand.run, trusted: true, head: async () => 'abc', git: noGit };
    await keepIndexes(roots, ['.', 'tools'], { ...options, mode: 'auto' });
    assert.equal(stand.most(), 1, 'one at a time');
    assert.deepEqual(stand.work().map(call => call.args[0]), ['sync', 'init'], 'the first folder has an index: refreshed; the second has none: built');
    assert.deepEqual(stand.work().map(call => call.options.cwd), [first, second]);

    const refused = await buildIndex(worktree, indexes, { run: stand.run, git: noGit });
    assert.equal(refused.status, 'worktree');
    assert.equal(stand.work().length, 2, 'no process started in a worktree');
    assert.deepEqual(await indexFolders(labelRoots([{ name: 'wt', path: worktree }]), ['.']), [], 'a worktree is not a folder to index');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('D2 check 6: .codegraph/ goes once into .git/info/exclude when git would show it, and no tracked file changes', async () => {
  const folder = await scratch('xdev-d2-exclude-');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' });
    git('init', '-q');
    await writeFile(join(folder, '.gitignore'), 'dist/\n');
    await writeFile(join(folder, 'a.txt'), 'a\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one');
    const tracked = git('ls-files');
    const ignoreBefore = await readFile(join(folder, '.gitignore'), 'utf8');
    // CodeGraph writes its own ignore file, which is all that git then sees.
    await mkdir(join(folder, '.codegraph'));
    await writeFile(join(folder, '.codegraph', '.gitignore'), '*\n!.gitignore\n');
    await writeFile(join(folder, '.codegraph', 'index.db'), 'x');
    assert.match(git('status', '--porcelain'), /\.codegraph/);

    assert.equal(await ensureExcluded(folder), true);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(await ensureExcluded(folder), false, 'the second time it adds nothing');
    const exclude = await readFile(join(folder, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(exclude.split('\n').filter(line => line.trim() === '.codegraph/').length, 1);
    assert.equal(git('ls-files'), tracked);
    assert.equal(await readFile(join(folder, '.gitignore'), 'utf8'), ignoreBefore, '.gitignore is never touched');

    // When the project already ignores it, nothing is added; a folder that is no repository is left alone.
    const other = await scratch('xdev-d2-ignored-');
    try {
      execFileSync('git', ['init', '-q'], { cwd: other });
      await writeFile(join(other, '.gitignore'), '.codegraph/\n');
      await mkdir(join(other, '.codegraph'));
      await writeFile(join(other, '.codegraph', 'index.db'), 'x');
      assert.equal(await ensureExcluded(other), false);
      assert.doesNotMatch(await readFile(join(other, '.git', 'info', 'exclude'), 'utf8'), /\.codegraph/);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
    const plain = await scratch('xdev-d2-plain-');
    try {
      assert.equal(await ensureExcluded(plain), false);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 check 7: a failed build or an unknown program never throws into a plan', async () => {
  const folder = await scratch('xdev-d2-safe-');
  try {
    const roots = labelRoots([{ name: 'app', path: folder }]);
    const missing = async () => { throw new Error('spawn codegraph ENOENT'); };
    await assert.doesNotReject(keepIndexes(roots, ['.'], { mode: 'auto', indexes: new CodegraphIndexes(), minutes: 30, run: missing, trusted: true }));
    const failing = standIn({ fail: new Error('boom') });
    const indexes = new CodegraphIndexes();
    const noHead = async () => { throw new Error('no git'); };
    await assert.doesNotReject(keepIndexes(roots, ['.'], { mode: 'auto', indexes, minutes: 30, run: failing.run, trusted: true, head: noHead, git: noHead }));
    assert.equal(indexes.running(folder), false);
    assert.equal((await buildIndex(folder, indexes, { run: failing.run, git: noGit })).status, 'failed');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 (g): the last build records its duration and the size of the index for the Project tab', async () => {
  const folder = await scratch('xdev-d2-cost-');
  try {
    const indexes = new CodegraphIndexes();
    let time = 5_000;
    const now = () => { const value = time; time += 33_000; return value; };
    const stand = standIn();
    const result = await buildIndex(folder, indexes, { run: stand.run, now, head: async () => 'abc', git: noGit, size: async () => 34_000_000 });
    assert.equal(result.status, 'built');
    assert.equal(result.durationMs, 33_000);
    const record = indexes.last(folder);
    assert.equal(record.buildMs, 33_000);
    assert.equal(record.bytes, 34_000_000);
    assert.equal(record.commit, 'abc');
    // A refresh after it does not overwrite the cost of the build.
    time += 10 * 60 * 60_000;
    await refreshIndex(folder, indexes, { run: stand.run, now, head: async () => 'def', git: noGit, size: async () => 35_000_000, minutes: 30 });
    assert.equal(indexes.last(folder).buildMs, 33_000);
    assert.equal(indexes.last(folder).bytes, 35_000_000);
    assert.equal(indexes.last(folder).commit, 'def');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 settings and command are declared: ask by default, application scope, a window-scope minute count in range', () => {
  const { contributes } = require('../package.json');
  const mode = contributes.configuration.properties['xdevAi.squad.codegraphIndex'];
  assert.deepEqual([mode.enum, mode.default, mode.scope], [['off', 'ask', 'auto'], 'ask', 'application']);
  const minutes = contributes.configuration.properties['xdevAi.squad.codegraphRefreshMinutes'];
  assert.deepEqual([minutes.type, minutes.default, minutes.minimum, minutes.maximum, minutes.scope], ['integer', 30, 5, 1440, undefined]);
  assert.equal(contributes.commands.filter(command => command.command === 'xdevAi.buildCodegraphIndex' && command.title === 'Build CodeGraph Index').length, 1);
  // A client of the MCP server cannot switch on a program that runs by itself.
  const { lockedSetting } = require('../dist/mcp-settings.js');
  assert.equal(lockedSetting('xdevAi.squad.codegraphIndex'), true);
  assert.equal(lockedSetting('xdevAi.squad.codegraphRefreshMinutes'), false);
});

test('D2 review 1: after a failed or timed-out auto build the next plan starts none until the minutes pass; the command builds at any time', async () => {
  const folder = await scratch('xdev-d2-backoff-');
  try {
    const roots = labelRoots([{ name: 'app', path: folder }]);
    const indexes = new CodegraphIndexes();
    const pauses = new CodegraphPauses();
    const now = clock(1_000_000);
    const failing = standIn({ fail: new Error('boom') });
    const options = { mode: 'auto', indexes, minutes: 30, trusted: true, now, pauses, head: async () => 'abc', git: noGit };
    await keepIndexes(roots, ['.'], { ...options, run: failing.run });
    assert.equal(failing.work().length, 1);
    now.add(5 * 60_000);
    await keepIndexes(roots, ['.'], { ...options, run: failing.run });
    assert.equal(failing.work().length, 1, 'no second build within the minutes');
    assert.equal((await buildIndex(folder, indexes, { ...options, run: failing.run })).status, 'failed', 'the command builds at any time');
    assert.equal(failing.work().length, 2);
    now.add(31 * 60_000);
    const good = standIn();
    await keepIndexes(roots, ['.'], { ...options, run: good.run });
    assert.deepEqual(good.work().map(call => call.args[0]), ['init']);

    // A timeout pauses the folder, and a paused folder is not built.
    const other = await scratch('xdev-d2-pause-');
    try {
      const timeout = standIn({ fail: Object.assign(new Error('x'), { killed: true }) });
      const second = labelRoots([{ name: 'o', path: other }]);
      const state = { ...options, indexes: new CodegraphIndexes() };
      await keepIndexes(second, ['.'], { ...state, run: timeout.run });
      now.add(31 * 60_000);
      assert.equal(pauses.paused(other, now()), false, 'the pause of 10 minutes is over');
      pauses.pause(other, 60 * 60_000, now());
      await keepIndexes(second, ['.'], { ...state, run: timeout.run });
      assert.equal(timeout.work().length, 1, 'paused: no build even after the minutes');
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 review 2: a first build that does not finish removes the .codegraph it made; an existing index stays', async () => {
  const partial = error => async (file, args, options) => {
    if (args[0] === '--version') return '1.6.2';
    await mkdir(join(options.cwd, '.codegraph'), { recursive: true });
    await writeFile(join(options.cwd, '.codegraph', 'index.db'), 'half');
    throw error;
  };
  const cases = [
    ['failed', new Error('boom')],
    ['timeout', Object.assign(new Error('x'), { killed: true })],
    ['cancelled', Object.assign(new Error('x'), { name: 'AbortError' })]
  ];
  for (const [status, error] of cases) {
    const folder = await scratch('xdev-d2-partial-');
    try {
      const indexes = new CodegraphIndexes();
      const result = await buildIndex(folder, indexes, { run: partial(error), git: noGit });
      assert.equal(result.status, status);
      assert.equal(await access(join(folder, '.codegraph')).then(() => true, () => false), false, `${status}: the partial index is removed`);
      assert.doesNotMatch(result.problem, /last index is kept/);
      assert.equal(indexes.last(folder), undefined);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
  const folder = await scratch('xdev-d2-kept-');
  try {
    await mkdir(join(folder, '.codegraph'));
    await writeFile(join(folder, '.codegraph', 'index.db'), 'old');
    const result = await buildIndex(folder, new CodegraphIndexes(), { run: partial(new Error('boom')), kind: 'rebuild', git: noGit });
    assert.equal(result.status, 'failed');
    assert.equal(await readFile(join(folder, '.codegraph', 'index.db'), 'utf8'), 'half', 'an index that was there is left as the program left it, not removed');
    assert.match(result.problem, /last index is kept/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 review 3: a plan makes no codegraph call for a folder while its index is being written', async () => {
  const folder = await scratch('xdev-d2-busy-');
  try {
    await mkdir(join(folder, '.codegraph'));
    const roots = labelRoots([{ name: 'app', path: folder }]);
    const calls = [];
    const explore = async path => { calls.push(path); return 'text'; };
    const busy = new CodegraphIndexes();
    busy.begin(folder);
    const { exploreRepositories } = require('../dist/squad-codegraph.js');
    const during = await exploreRepositories(roots, ['.'], 'req', { explore, totalMs: 1000, pauses: new CodegraphPauses(), busy: path => busy.running(path) });
    assert.equal(during.text, undefined);
    assert.equal(calls.length, 0);
    busy.end(folder);
    assert.equal((await exploreRepositories(roots, ['.'], 'req', { explore, totalMs: 1000, pauses: new CodegraphPauses(), busy: path => busy.running(path) })).text, 'text');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('D2 review 8: a background build gets the signal that stops it', async () => {
  const folder = await scratch('xdev-d2-signal-');
  try {
    const roots = labelRoots([{ name: 'app', path: folder }]);
    const controller = new AbortController();
    const stand = standIn();
    await keepIndexes(roots, ['.'], { mode: 'auto', indexes: new CodegraphIndexes(), minutes: 30, trusted: true, run: stand.run, signal: controller.signal, head: async () => 'a', git: noGit });
    assert.equal(stand.work()[0].options.signal, controller.signal);
    controller.abort();
    const again = standIn();
    await keepIndexes(roots, ['.'], { mode: 'auto', indexes: new CodegraphIndexes(), minutes: 30, trusted: true, run: again.run, signal: controller.signal, git: noGit });
    assert.equal(again.work().length, 0, 'nothing starts after the signal');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
