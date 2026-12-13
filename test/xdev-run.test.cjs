// Feature 2 of docs/specs/2026-12-12-squad-token-savings-design.md: filtered test output for workers (xdev-run).
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const {
  argumentProblem, commandTable, filterOutput, parseNodeTest, parsePytest, parseVitest, programPath, testRunnerPrompt
} = require('../dist/xdev-run.js');
const { launch, runClaude, workerArguments, workerBash, workerEnvironment, workerTools, writeTestRunner } = require('../dist/squad-worker.js');

const fixture = name => readFileSync(join(__dirname, 'fixtures', name), 'utf8');
const failing = fixture('node-test-3-failures.log');
const passing = fixture('node-test-all-pass.log');
const lineCount = text => text.replace(/\n$/, '').split('\n').length;
const run = (output, exitCode, extra = {}) => filterOutput({ command: 'npm test', output, exitCode, durationMs: 4_200, logPath: '/tmp/run/logs/xdev-run-1.log', ...extra });

test('check 1: a captured node --test run with 3 failures of 893 prints the 3 failure blocks, the counts and the log path, in under 5% of its lines', () => {
  const summary = parseNodeTest(failing.split('\n'));
  assert.deepEqual([summary.total, summary.passed, summary.failed, summary.skipped, summary.failures.length], [893, 890, 3, 0, 3]);
  const out = run(failing, 1);
  const lines = out.split('\n');
  assert.equal(lines[0], 'xdev-run: npm test exit 1 in 4.2 s');
  assert.ok(lines.includes('node --test: failed 3 of 893'), out);
  for (const name of ['chat renders reply 40', 'merge keeps the branch 7', 'worker reports tokens 120']) {
    assert.ok(lines.some(line => line.startsWith('✖ ') && line.includes(name)), `the block of ${name}`);
  }
  assert.ok(out.includes('branch xdev/x was deleted') && out.includes('4 !== 5') && out.includes('/work/test/chat.test.cjs:122:10'), 'the error and the frame in the test');
  assert.ok(!/node:internal/.test(out), 'node\'s own stack frames are left out');
  assert.ok(!lines.some(line => line.startsWith('✔ ')), 'no passing test is printed');
  assert.equal(lines.at(-1), `Full log: /tmp/run/logs/xdev-run-1.log (${lineCount(failing)} lines)`);
  assert.ok(lineCount(failing) >= 890);
  assert.ok(lines.length < lineCount(failing) * 0.05, `${lines.length} of ${lineCount(failing)} lines`);
});

test('check 2: an all-pass run prints one summary and no test line; unparsable output prints the tail; a failing exit never says passed', () => {
  const out = run(passing, 0);
  assert.deepEqual(out.split('\n'), [
    'xdev-run: npm test exit 0 in 4.2 s', 'node --test: passed 893 of 893', `Full log: /tmp/run/logs/xdev-run-1.log (${lineCount(passing)} lines)`
  ]);

  const noise = Array.from({ length: 200 }, (_, index) => `building part ${index + 1}`).join('\n');
  const failed = run(noise, 2).split('\n');
  assert.equal(failed[0], 'xdev-run: npm test exit 2 in 4.2 s');
  assert.deepEqual(failed.slice(2, -1), Array.from({ length: 80 }, (_, index) => `building part ${index + 121}`), 'the last 80 lines');
  const quiet = run(noise, 0).split('\n');
  assert.deepEqual(quiet.slice(2, -1), Array.from({ length: 60 }, (_, index) => `building part ${index + 141}`), 'the last 60 lines of a passing run');
  assert.deepEqual(run('compiled 3 files\ndone', 0).split('\n').slice(1, 3), ['compiled 3 files', 'done'], 'a short passing output as it is');

  // The tests all passed but the command failed afterwards: the counts say failed 0 and the tail follows.
  const crashed = run(passing, 1);
  const lines = crashed.split('\n');
  assert.equal(lines[1], 'node --test: failed 0 of 893, yet the command ended with exit 1');
  assert.equal(lines.length, 1 + 1 + 1 + 80 + 1);
  const saysPassed = line => /\bpassed\b/i.test(line) || /^ok\b/i.test(line);
  for (const [output, code] of [[failing, 1], [passing, 1], [noise, 2], [passing, null]]) {
    assert.ok(!run(output, code, { signal: 'SIGTERM' }).split('\n').some(saysPassed), `no line says passed or ok for exit ${code}`);
  }
  // A command that prints "ok" itself: its own lines are shown under the note, and no line of the wrapper says so.
  const own = run('ok\nall good', 1).split('\n');
  assert.deepEqual(own.slice(2, -1), ['ok', 'all good']);
  assert.ok(![own[0], own[1], own.at(-1)].some(saysPassed));
  assert.match(run(passing, null, { signal: 'SIGTERM' }).split('\n')[0], /stopped by SIGTERM/);
  assert.match(run('x', 1, { cutBytes: 3 * 1024 * 1024 }), /first 3\.0 MB were cut, only the last 20\.0 MB are kept/);
});

test('check 2: vitest and pytest summaries and failures are read; other output gets the fallback', () => {
  const vitest = [
    ' ✓ src/a.test.ts (3 tests) 4ms', ' ❯ src/b.test.ts (2 tests | 1 failed) 6ms', '   × adds numbers 3ms',
    '', '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯', '', ' FAIL  src/b.test.ts > math > adds numbers', 'AssertionError: expected 3 to be 4',
    ' ❯ src/b.test.ts:5:17', '', '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯', '', ' Test Files  1 failed | 1 passed (2)',
    '      Tests  1 failed | 4 passed | 1 skipped (6)', '   Start at  10:00:00', '   Duration  1.20s'
  ];
  const read = parseVitest(vitest);
  assert.deepEqual([read.total, read.passed, read.failed, read.skipped], [6, 4, 1, 1]);
  assert.deepEqual(read.failures, [[' FAIL  src/b.test.ts > math > adds numbers', 'AssertionError: expected 3 to be 4', ' ❯ src/b.test.ts:5:17']]);
  const pytest = [
    '============================= test session starts ==============================', 'collected 4 items', '',
    'tests/test_a.py .F.s                                                      [100%]', '',
    '=================================== FAILURES ===================================',
    '___________________________________ test_add ___________________________________', '', '    def test_add():',
    '>       assert 1 + 1 == 3', 'E       assert 2 == 3', '', 'tests/test_a.py:4: AssertionError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_a.py::test_add - assert 2 == 3', '==================== 1 failed, 2 passed, 1 skipped in 0.12s ===================='
  ];
  const py = parsePytest(pytest);
  assert.deepEqual([py.total, py.passed, py.failed, py.skipped], [4, 2, 1, 1]);
  assert.equal(py.failures.length, 1);
  assert.match(py.failures[0][0], /^_+ test_add _+$/);
  assert.ok(py.failures[0].includes('E       assert 2 == 3'));
  assert.match(run(pytest.join('\n'), 1), /pytest: failed 1 of 4, skipped 1/);
  assert.equal(parseNodeTest(['hello']), undefined);
  assert.equal(parseVitest(['hello']), undefined);
  assert.equal(parsePytest(['hello']), undefined);
});

test('check 3: the command table gives one id per entry, folder entries split, and none with "*"; arguments are plain words', () => {
  assert.deepEqual(commandTable(['npm test', { cwd: 'api', command: 'uv run pytest' }]), [
    { id: 't1', text: 'npm test', command: 'npm test', program: 'npm', args: ['test'] },
    { id: 't2', text: 'cd api && uv run pytest', cwd: 'api', command: 'uv run pytest', program: 'uv', args: ['run', 'pytest'] }
  ]);
  assert.deepEqual(commandTable(['cd api && uv run pytest']).map(entry => [entry.id, entry.cwd, entry.command]), [['t1', 'api', 'uv run pytest']]);
  assert.deepEqual(commandTable(['npm test', '*']), []);
  assert.deepEqual(commandTable(['npm test; rm -rf x', 'cd ../x && npm test', 'npm run build']).map(entry => [entry.id, entry.text]), [['t1', 'npm run build']], 'only plain entries get ids');
  assert.deepEqual(testRunnerPrompt(commandTable(['npm test'])).ids, { t1: 'npm test' });
  assert.equal(testRunnerPrompt([]), undefined);

  for (const plain of ['--grep', 'a/b.test.cjs', 'x=1:2', '@scope/pkg', 'v1.2.3+build']) assert.equal(argumentProblem(plain), undefined, plain);
  const names = {
    ';': '";"', '&': '"&"', '|': '"|"', '$': '"$"', '(': '"("', '`': 'a backtick', '<': '"<"', '>': '">"', '"': 'a quote (")', '\'': 'a quote (\')',
    '\\': 'a backslash', ' ': 'a space', '\n': 'a line break', '%': '"%"'
  };
  for (const [character, name] of Object.entries(names)) {
    const problem = argumentProblem(`a${character}b`);
    assert.ok(problem && problem.includes(name), `${JSON.stringify(character)}: ${problem}`);
  }
  assert.match(argumentProblem(''), /empty/);
});

/** A stand-in for an allowed program: it records that it started, with its arguments, in started.json. */
const recordSource = [
  "const { appendFileSync } = require('node:fs');",
  "appendFileSync(require('node:path').join(process.cwd(), 'started.json'), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');",
  "console.log('ℹ tests 1'); console.log('ℹ pass 1'); console.log('ℹ fail 0');"
].join('\n');

function project() {
  const root = mkdtempSync(join(tmpdir(), 'xdev-run-root-'));
  writeFileSync(join(root, 'record.cjs'), recordSource);
  return root;
}

const shellBash = process.platform === 'win32' ? workerBash(process.env) : 'bash';
const quote = text => `'${text.replace(/'/g, '\'\\\'\'')}'`;

/** The real shim, run by bash -c with the run folder first on PATH, as a worker's command would run. `bin` comes next on PATH. */
function shim(commands, bin) {
  const root = project();
  const folder = mkdtempSync(join(tmpdir(), 'xdev-squad-run-'));
  writeTestRunner(folder, root, commandTable(commands));
  const base = { ...process.env };
  const key = Object.keys(base).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
  if (bin) base[key] = `${bin}${process.platform === 'win32' ? ';' : ':'}${base[key] ?? ''}`;
  const env = workerEnvironment({ provider: 'claude', name: 'W' }, base, process.platform, folder);
  const exec = line => {
    const done = spawnSync(shellBash, ['-c', line], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    const started = existsSync(join(root, 'started.json')) ? readFileSync(join(root, 'started.json'), 'utf8').trim().split('\n').map(text => JSON.parse(text)) : [];
    rmSync(join(root, 'started.json'), { force: true });
    return { code: done.status, out: `${done.stdout}${done.stderr}`, started, injected: existsSync(join(root, 'INJECTED')) };
  };
  const clean = () => { rmSync(root, { recursive: true, force: true }); rmSync(folder, { recursive: true, force: true }); };
  return { root, folder, exec, clean };
}

test('check 4: the real shim starts nothing for an unknown id, a command, or an argument the shell would read', { skip: !shellBash && 'no bash on this machine', timeout: 300_000 }, t => {
  const { exec, clean, folder } = shim(['node record.cjs', '*-not-plain']);
  t.after(clean);
  const good = exec('xdev-run t1 foo-bar=1:2/3.txt');
  assert.equal(good.code, 0, good.out);
  assert.deepEqual(good.started.map(start => start.args), [['foo-bar=1:2/3.txt']], 'a plain argument is passed as it is');
  assert.match(good.out, /^xdev-run: node record\.cjs foo-bar=1:2\/3\.txt exit 0/m);
  assert.equal(readdirSync(join(folder, 'logs')).length, 1, 'the run wrote its log');

  for (const line of ['xdev-run t9', 'xdev-run \'npm test\'', 'xdev-run npm test', 'xdev-run rm', 'xdev-run']) {
    const refused = exec(line);
    assert.equal(refused.code, 126, `${line}: ${refused.out}`);
    assert.deepEqual(refused.started, [], `${line} starts nothing`);
    assert.match(refused.out, /workerAllowedCommands/, 'the advice of a denial');
  }
  const injections = [';', '; touch INJECTED', '&&', '&& touch INJECTED', '|', '| tee INJECTED', '$(touch INJECTED)', '`touch INJECTED`', '>INJECTED', '"', '\'', '\\', ' ', '\n'];
  for (const argument of injections) {
    const refused = exec(`xdev-run t1 ${quote(argument)}`);
    assert.equal(refused.code, 2, `${JSON.stringify(argument)}: ${refused.out}`);
    assert.deepEqual(refused.started, [], `${JSON.stringify(argument)} starts nothing`);
    assert.equal(refused.injected, false, `${JSON.stringify(argument)} creates no INJECTED file`);
  }
  // Unquoted, the worker's own shell expands $(…) before xdev-run starts: that is the shell's work, not the wrapper's.
  const expanded = exec('xdev-run t1 $(echo ok)');
  assert.deepEqual(expanded.started.map(start => start.args), [['ok']]);

  const star = shim(['*']);
  t.after(star.clean);
  const none = star.exec('xdev-run t1');
  assert.equal(none.code, 126, none.out);
  assert.deepEqual(none.started, []);
});

test('check 4: a folder entry starts in its folder of the repository', { skip: !shellBash && 'no bash on this machine', timeout: 120_000 }, t => {
  const { root, exec, clean } = shim([{ cwd: 'api', command: 'node ../record.cjs' }]);
  t.after(clean);
  mkdirSync(join(root, 'api'));
  const done = exec('xdev-run t1');
  assert.equal(done.code, 0, done.out);
  assert.equal(readFileSync(join(root, 'api', 'started.json'), 'utf8').includes('"args":[]'), true);
});

test('check 5: workerTools adds Bash(xdev-run:*) only with the setting on, for roles that edit; Review never', () => {
  assert.ok(!workerTools('Implement', 'work', ['npm test']).allowed.includes('Bash(xdev-run:*)'));
  assert.ok(workerTools('Implement', 'work', ['npm test'], false, true).allowed.includes('Bash(xdev-run:*)'));
  assert.ok(workerTools('Tests', 'work', ['npm test'], false, true).allowed.includes('Bash(xdev-run:*)'));
  assert.ok(!workerTools('Review', 'work', ['npm test'], false, true).allowed.includes('Bash(xdev-run:*)'));
  assert.ok(!workerTools('Implement', 'ask', ['npm test'], false, true).allowed.includes('Bash(xdev-run:*)'));
  assert.ok(!workerTools('Implement', 'work', ['*'], false, true).allowed.includes('Bash(xdev-run:*)'), 'no ids with "*"');
});

const settings = { budgetUsd: 1, allowedCommands: ['npm test'], timeoutMs: 60_000 };
const profile = { provider: 'claude', name: 'W', configDir: '/profiles/claude/1' };
const answer = JSON.stringify({ type: 'result', subtype: 'success', structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] } });

test('check 6: workerArguments adds the log folder read-only after the readDirs, and nothing without it', () => {
  const request = { role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings, readDirs: ['/main'], cwd: '/repo' };
  const args = workerArguments(request, { system: '/tmp/r/system.md', logs: '/tmp/r/logs' });
  const added = args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : []);
  assert.deepEqual(added, ['/main', '/tmp/r/logs']);
  const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
  const edit = folder => denied.findIndex(rule => rule.startsWith('Edit(') && rule.endsWith(`${folder}/**)`));
  assert.ok(edit('/main') >= 0 && edit('/tmp/r/logs') > edit('/main'), denied.join('\n'));
  assert.ok(denied.some(rule => rule.startsWith('Bash(cd *') && rule.includes('/tmp/r/logs')));
  const without = workerArguments(request, { system: '/tmp/r/system.md' });
  assert.ok(!without.join(' ').includes('/tmp/r/logs'));
});

function recordingSpawn(onCall) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => true;
    const call = { command, args, options };
    calls.push(call);
    onCall(call);
    return child;
  };
  return { spawn, calls };
}

test('check 6: runClaude makes logs/, writes the rules file and both shims, and only then builds the arguments', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-run-wt-'));
  let seen;
  const cli = recordingSpawn(call => {
    const logs = call.args[call.args.lastIndexOf('--add-dir') + 1];
    const folder = join(logs, '..');
    const shimFile = join(folder, 'xdev-run');
    seen = {
      logs, folder, logsExist: existsSync(logs) && statSync(logs).isDirectory(),
      rules: existsSync(join(folder, 'xdev-run.json')) ? JSON.parse(readFileSync(join(folder, 'xdev-run.json'), 'utf8')) : undefined,
      rulesMode: existsSync(join(folder, 'xdev-run.json')) ? statSync(join(folder, 'xdev-run.json')).mode & 0o777 : undefined,
      shim: existsSync(shimFile) ? readFileSync(shimFile, 'utf8') : undefined, cmd: existsSync(`${shimFile}.cmd`),
      path: Object.entries(call.options.env).find(([key]) => key.toUpperCase() === 'PATH')[1], allowed: call.args[call.args.indexOf('--allowedTools') + 1]
    };
  });
  const spawn = (command, args, options) => {
    const child = cli.spawn(command, args, options);
    setImmediate(() => { child.stdout.end(answer); child.emit('close', 0); });
    return child;
  };
  await runClaude({ role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, filterOutput: true }, executable: '/bin/claude', profile, cwd: root }, spawn);
  assert.equal(seen.logsExist, true, 'logs/ exists when the CLI starts');
  assert.equal(seen.rules.root, root);
  assert.equal(seen.rules.logs, seen.logs);
  assert.deepEqual(seen.rules.commands.map(entry => [entry.id, entry.text]), [['t1', 'npm test']]);
  assert.ok(seen.shim.startsWith('#!/bin/sh\n'), 'the extensionless shim starts with #!/bin/sh');
  assert.ok(!seen.shim.includes('\r'), 'and has LF line ends');
  assert.equal(seen.cmd, true, 'the .cmd shim is written');
  assert.ok(seen.path.startsWith(seen.folder), 'the run folder is first on PATH');
  assert.ok(seen.allowed.split(',').includes('Bash(xdev-run:*)'));
  // Read while the CLI runs: the run folder is removed when the run ends.
  if (process.platform !== 'win32') assert.equal(seen.rulesMode, 0o600);
  assert.equal(existsSync(seen.folder), false, 'removed after the run');

  let off;
  await runClaude({ role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings, executable: '/bin/claude', profile, cwd: root }, (command, args, options) => {
    off = args;
    const child = cli.spawn(command, args, options);
    setImmediate(() => { child.stdout.end(answer); child.emit('close', 0); });
    return child;
  });
  assert.ok(!off.includes('--add-dir') && !off.join(' ').includes('xdev-run'), 'with the setting off nothing is added');
  rmSync(root, { recursive: true, force: true });
});

test('check 9: the run folder, the shim and the log are removed after a run, also when it fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-run-wt-'));
  let folder;
  const spawn = (command, args) => {
    const logs = args[args.lastIndexOf('--add-dir') + 1];
    folder = join(logs, '..');
    writeFileSync(join(logs, 'xdev-run-1.log'), 'output');
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => true;
    setImmediate(() => { child.stderr.end('boom'); child.stdout.end(); child.emit('close', 1); });
    return child;
  };
  const failed = await runClaude({ role: 'Tests', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, filterOutput: true }, executable: '/bin/claude', profile, cwd: root }, spawn)
    .then(() => undefined, error => error);
  assert.ok(failed instanceof Error);
  assert.ok(folder);
  assert.equal(existsSync(folder), false);
  rmSync(root, { recursive: true, force: true });
});

test('check 8: on Windows npm resolves to a .cmd that goes through launch(), which refuses %', { skip: process.platform !== 'win32' && 'Windows only' }, t => {
  const bin = mkdtempSync(join(tmpdir(), 'xdev-run-bin-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'fakenpm.cmd'), '@echo off\r\n');
  const env = { PATH: `${bin};C:\\Windows\\System32`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const found = programPath('fakenpm', bin, env, 'win32', file => existsSync(file));
  assert.match(found, /fakenpm\.CMD$/i);
  const start = launch(found, ['test'], 'win32', 'C:\\Windows\\System32\\cmd.exe', { name: 'fakenpm', setting: 'xdevAi.squad.workerAllowedCommands' });
  assert.deepEqual(start, { command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', 'call', found, 'test'] });
  assert.throws(() => launch(found, ['50%PATH%'], 'win32', 'cmd.exe'), /\.cmd script/);
  assert.match(argumentProblem('50%PATH%'), /"%"/, 'argumentProblem refuses % first');
  assert.equal(programPath('nothing-here', bin, env, 'win32', file => existsSync(file)), undefined);
  assert.equal(programPath('npm', '/repo', {}, 'linux', () => false), 'npm', 'elsewhere spawn looks it up');
});

test('check 8: on Windows a .cmd program runs through cmd.exe from the real shim, and a % argument starts nothing', { skip: (process.platform !== 'win32' || !shellBash) && 'Windows with Git Bash only', timeout: 120_000 }, t => {
  const bin = mkdtempSync(join(tmpdir(), 'xdev-run-bin-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'record.cjs'), recordSource);
  writeFileSync(join(bin, 'fakerun.cmd'), `@"${process.execPath}" "${join(bin, 'record.cjs')}" %*\r\n`);
  const { exec, clean } = shim(['fakerun test'], bin);
  t.after(clean);
  const done = exec('xdev-run t1 a/b');
  assert.equal(done.code, 0, done.out);
  assert.deepEqual(done.started.map(start => start.args), [['test', 'a/b']]);
  const refused = exec('xdev-run t1 \'50%PATH%\'');
  assert.equal(refused.code, 2, refused.out);
  assert.deepEqual(refused.started, []);
});

// --- Review findings ---

test('review 3: a program that does not exist gives exit 127 and "could not start", on every platform', t => {
  const folder = mkdtempSync(join(tmpdir(), 'xdev-squad-run-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeTestRunner(folder, folder, commandTable(['definitely-not-a-program-xyz --flag']));
  const done = spawnSync(process.execPath, [join(__dirname, '..', 'media', 'xdev-run.cjs'), join(folder, 'xdev-run.json'), 't1'], { cwd: folder, encoding: 'utf8', timeout: 60_000 });
  assert.equal(done.status, 127, `${done.stdout}${done.stderr}`);
  // Windows finds no file on PATH first ("was not found"); elsewhere spawn fails with ENOENT ("could not start").
  assert.match(done.stdout, /xdev-run: definitely-not-a-program-xyz.*(?:could not start|was not found|did not run)/);
  assert.doesNotMatch(done.stdout, /exit -2/);
});

test('review 4: launch() sends a .bat through cmd.exe as a .cmd, refuses % in it, and the error names both kinds', () => {
  const start = launch('C:\\tools\\gradlew.bat', ['test'], 'win32', 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(start, { command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', 'call', 'C:\\tools\\gradlew.bat', 'test'] });
  assert.throws(() => launch('C:\\tools\\gradlew.bat', ['50%PATH%'], 'win32', 'cmd.exe'), /\.cmd script or a \.bat script/);
  assert.throws(() => launch('C:\\tools\\claude.cmd', ['50%PATH%'], 'win32', 'cmd.exe'), /\.cmd script or a \.bat script/);
  assert.deepEqual(launch('/usr/bin/tool.bat', ['a'], 'linux'), { command: '/usr/bin/tool.bat', args: ['a'] }, 'elsewhere a .bat is just a program');
});

test('review 4: on Windows a real .bat runs through launch() with its arguments, and % starts nothing', { skip: process.platform !== 'win32' && 'Windows only', timeout: 60_000 }, t => {
  const bin = mkdtempSync(join(tmpdir(), 'xdev-run-bat-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const bat = join(bin, 'say.bat');
  writeFileSync(bat, '@echo off\r\necho got %1 %2\r\n');
  const start = launch(bat, ['a', 'b'], 'win32', process.env.ComSpec);
  const done = spawnSync(start.command, start.args, { encoding: 'utf8', windowsHide: true });
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /got a b/);
  assert.throws(() => launch(bat, ['50%PATH%'], 'win32', process.env.ComSpec), /\.bat script/);
});

test('review 5a: a Review step with filterOutput gets no xdev-run folder on PATH, no logs folder and no --add-dir', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xdev-run-wt-'));
  let seen;
  const cli = recordingSpawn(call => {
    const system = call.args[call.args.indexOf('--append-system-prompt-file') + 1];
    seen = {
      args: call.args, logs: existsSync(join(system, '..', 'logs')), shim: existsSync(join(system, '..', 'xdev-run')),
      path: Object.entries(call.options.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '', allowed: call.args[call.args.indexOf('--allowedTools') + 1] ?? ''
    };
  });
  const spawn = (command, args, options) => {
    const child = cli.spawn(command, args, options);
    setImmediate(() => { child.stdout.end(answer); child.emit('close', 0); });
    return child;
  };
  await runClaude({ role: 'Review', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, filterOutput: true }, executable: '/bin/claude', profile, cwd: root }, spawn);
  rmSync(root, { recursive: true, force: true });
  assert.equal(seen.logs, false, 'no logs/ folder');
  assert.equal(seen.shim, false, 'no shim');
  assert.ok(!seen.path.includes('xdev-squad-run'), 'the run folder is not on PATH');
  assert.ok(!seen.args.includes('--add-dir') && !seen.args.join(' ').includes('xdev-run'));
  assert.ok(!seen.allowed.includes('xdev-run'));
});

test('review 5b: filterTestOutput is declared (boolean, default false, window) and workerSettings reads it into filterOutput', t => {
  const property = require('../package.json').contributes.configuration.properties['xdevAi.squad.filterTestOutput'];
  assert.deepEqual([property.type, property.default, property.scope], ['boolean', false, 'window']);
  const Module = require('node:module');
  const original = Module._load;
  const config = {};
  t.mock.method(Module, '_load', function (name, ...args) {
    return name === 'vscode'
      ? { workspace: { getConfiguration: () => ({ get: key => config[key] }), isTrusted: false, workspaceFolders: undefined, onDidChangeConfiguration: () => ({ dispose() {} }) }, window: {}, env: {} }
      : original.call(this, name, ...args);
  });
  const { workerSettings } = require('../dist/squad-settings.js');
  assert.equal(workerSettings('Implement').filterOutput, undefined, 'unset: off');
  config.filterTestOutput = false;
  assert.equal(workerSettings('Implement').filterOutput, undefined);
  config.filterTestOutput = 'yes';
  assert.equal(workerSettings('Implement').filterOutput, undefined, 'only true turns it on');
  config.filterTestOutput = true;
  assert.equal(workerSettings('Implement').filterOutput, true);
  assert.equal(workerSettings('Tests').filterOutput, true);
});

test('review 5c: the command rules of xdev-run.ts and squad-worker.ts agree on a table of inputs', () => {
  const { commandProblem } = require('../dist/squad-worker.js');
  const entries = [
    'npm test', 'npm run lint', 'node --test', 'uv run pytest', 'a', 'x'.repeat(161), '', '  ', 'npm  test', 'npm test; rm x', 'npm test | tee x', 'npm test && x',
    'npm "test"', "npm 'test'", 'npm `x`', 'npm $(x)', 'C:\\x\\npm test', 'python -m pytest tests/a_b.py::t', 'make @all', 'cd api && uv run pytest', 'cd api/web && npm test',
    'cd api && cd web && npm test', 'cd .. && npm test', 'cd ./api && npm test', 'cd api/../x && npm test', 'cd api/ && npm test', 'cd /abs && npm test', 'cd a b && npm test', 'cd api &&',
    'cd api && ', 'cd api && npm; x', 'cd', 'cd api', 'cd api && *', '*', { cwd: 'api', command: 'uv run pytest' }, { cwd: 'api/', command: 'uv run pytest' }, { cwd: '.', command: 'npm test' },
    { cwd: '../x', command: 'npm test' }, { command: 'npm test' }, { command: 5 }, { cwd: 5, command: 'npm test' }, { command: 'npm test', other: 1 }, 5, null, ['npm test'], 'a-b.c/d@e:f+g=h'
  ];
  for (const entry of entries) {
    const usable = commandProblem(entry) === undefined && entry !== '*';
    assert.equal(commandTable([entry]).length === 1, usable, `${JSON.stringify(entry)}: commandProblem says ${commandProblem(entry) ?? 'fine'}`);
  }
  // The folder and command parts agree too.
  const { splitCommand } = require('../dist/squad-worker.js');
  for (const text of ['cd api && uv run pytest', 'cd api/web && npm test', 'npm test']) {
    const [entry] = commandTable([text]);
    assert.deepEqual([entry.cwd, entry.command], [splitCommand(text).cwd, splitCommand(text).command], text);
  }
});
