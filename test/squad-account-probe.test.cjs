const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { probeAccount, probeEnvironment } = require('../dist/account-usage.js');
const { preflight } = require('../dist/squad-preflight.js');

const secret = 's3cr3t-value';
const windows = process.platform === 'win32';

test('probeEnvironment copies only the account\'s own variable, PATH, HOME, USERPROFILE and, on Windows, the system ones', () => {
  const profile = { provider: 'claude', name: 'Work', configDir: '/profiles/claude/a' };
  const base = {
    PATH: '/bin', HOME: '/home/me', USERPROFILE: 'C:\\Users\\me', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\cmd.exe', PATHEXT: '.EXE;.CMD', TEMP: 'C:\\t', TMP: 'C:\\t',
    API_SECRET: secret, ANTHROPIC_API_KEY: 'sk-ant-x', ANTHROPIC_BASE_URL: 'https://x', UNRELATED: 'x', CLAUDE_CONFIG_DIR: '/other'
  };
  const env = probeEnvironment(profile, base, 'linux');
  assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CONFIG_DIR', 'HOME', 'PATH', 'USERPROFILE']);
  assert.equal(env.CLAUDE_CONFIG_DIR, '/profiles/claude/a', 'the account\'s own value wins over the base');
  const onWindows = probeEnvironment(profile, base, 'win32');
  assert.deepEqual(Object.keys(onWindows).sort(), ['CLAUDE_CONFIG_DIR', 'ComSpec', 'HOME', 'PATH', 'PATHEXT', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']);
  // A variable the base lacks is not made up; Windows names are matched without regard to case.
  assert.deepEqual(Object.keys(probeEnvironment(profile, { Path: 'C:\\bin', systemroot: 'C:\\Windows' }, 'win32')).sort(), ['CLAUDE_CONFIG_DIR', 'PATH', 'SystemRoot']);
  assert.deepEqual(Object.keys(probeEnvironment(profile, {}, 'linux')), ['CLAUDE_CONFIG_DIR']);
  // No settings.env, project .env value or service variable can be passed in: the function takes the account and the base only.
  assert.equal(probeEnvironment.length <= 3, true);
});

/** A stand-in CLI that records its environment, working folder and arguments, then prints what `behavior.json` says. */
async function standIn(t) {
  const root = await mkdtemp(join(tmpdir(), 'xdev probe '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const configDir = join(root, 'claude', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
  await mkdir(configDir, { recursive: true });
  const script = join(root, 'server.cjs');
  await writeFile(script, `${windows ? '' : `#!${process.execPath}\n`}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.CLAUDE_CONFIG_DIR;
const seen = path.join(dir, 'seen.json');
let list = [];
try { list = JSON.parse(fs.readFileSync(seen, 'utf8')); } catch {}
list.push({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() });
fs.writeFileSync(seen, JSON.stringify(list));
const behavior = JSON.parse(fs.readFileSync(path.join(dir, 'behavior.json'), 'utf8'));
const out = behavior[process.argv.includes('auth') ? 'status' : 'call'] ?? {};
if (out.stdout !== undefined) process.stdout.write(out.stdout);
if (out.stderr !== undefined) process.stderr.write(out.stderr);
process.exitCode = out.code ?? 0;
`, { mode: 0o700 });
  const executable = join(root, windows ? 'test-claude.cmd' : 'test-claude');
  // The test's own node by its path: the probe's PATH may not hold it.
  if (windows) await writeFile(executable, `@echo off\r\n"${process.execPath}" "%~dp0server.cjs" %*\r\n`);
  else await writeFile(executable, await readFile(script), { mode: 0o700 });
  const profile = { provider: 'claude', name: 'Work', configDir };
  return {
    profile, executable,
    behave: behavior => writeFile(join(configDir, 'behavior.json'), JSON.stringify(behavior)),
    seen: async () => JSON.parse(await readFile(join(configDir, 'seen.json'), 'utf8'))
  };
}

// Each stand-in run starts node; under the load of the whole suite that can take longer than the 8 s and 20 s a person's computer gets.
const probe = (made, options) => probeAccount(made.profile, made.executable, new AbortController().signal, { statusMs: 120_000, callMs: 120_000, ...options });

test('stage 1 reads claude auth status: signed out, logged in, and a failure it cannot read', async t => {
  const made = await standIn(t);
  await made.behave({ status: { stdout: JSON.stringify({ loggedIn: false }) } });
  assert.deepEqual(await probe(made), { state: 'signed-out' });
  await made.behave({ status: { stdout: JSON.stringify({ loggedIn: true, subscriptionType: 'team' }) } });
  assert.deepEqual(await probe(made), { state: 'ok' });
  await made.behave({ status: { stderr: 'Something nobody has seen before', code: 1 } });
  assert.deepEqual(await probe(made), { state: 'unknown' });
  await made.behave({ status: { stderr: 'Your organization has disabled Claude subscription access for Claude Code', code: 1 } });
  assert.deepEqual(await probe(made), { state: 'org-disabled' });
  assert.ok((await made.seen()).every(call => call.args.join(' ') === 'auth status'), 'the status call is only `auth status`');
});

test('stage 2 is a small headless call in an empty folder, and only with call: true', async t => {
  const made = await standIn(t);
  await made.behave({ status: { stdout: JSON.stringify({ loggedIn: true }) }, call: { stdout: JSON.stringify({ is_error: false, result: 'ok' }) } });
  assert.deepEqual(await probe(made), { state: 'ok' });
  assert.equal((await made.seen()).length, 1, 'no call without call: true');
  assert.deepEqual(await probe(made, { call: true }), { state: 'ok' });
  const [, , second] = await made.seen();
  assert.deepEqual(second.args.slice(0, 2), ['-p', '--output-format']);
  for (const flag of ['json', '--model', 'haiku', '--max-budget-usd', '0.02', '--no-session-persistence', '--tools']) assert.ok(second.args.includes(flag), flag);
  assert.notEqual(second.cwd.toLowerCase(), made.profile.configDir.toLowerCase());
  await made.behave({ status: { stdout: JSON.stringify({ loggedIn: true }) }, call: { stdout: JSON.stringify({ is_error: true, result: 'Your organization has disabled Claude subscription access for Claude Code' }), code: 1 } });
  assert.deepEqual(await probe(made, { call: true }), { state: 'org-disabled' });
  await made.behave({ status: { stdout: JSON.stringify({ loggedIn: true }) }, call: { stdout: JSON.stringify({ is_error: true, result: "You've hit your usage limit" }), code: 1 } });
  assert.deepEqual(await probe(made, { call: true }), { state: 'ok' }, 'a usage limit does not stop a plan');
  await made.behave({ status: { stdout: JSON.stringify({ loggedIn: true }) }, call: { stderr: 'boom', code: 1 } });
  assert.deepEqual(await probe(made, { call: true }), { state: 'unknown' });
});

test('secrets: the probe gets a minimal environment, and nothing the CLI prints reaches a fact, a finding or a log', async t => {
  process.env.XDEV_TEST_UNRELATED = 'unrelated-value';
  process.env.API_SECRET = secret;
  t.after(() => { delete process.env.XDEV_TEST_UNRELATED; delete process.env.API_SECRET; });
  const logged = [];
  for (const method of ['log', 'error', 'warn', 'info', 'debug']) t.mock.method(console, method, (...args) => { logged.push(args.join(' ')); });
  const made = await standIn(t);
  const echo = `${JSON.stringify(process.env)} ${secret} ARGS`;
  // (iv) the secret sits in the first characters of what the CLI prints; (ii) the CLI's text also echoes its own environment.
  const cases = [
    ['org-disabled', `${secret} Your organization has disabled Claude subscription access for Claude Code ${echo}`],
    ['signed-out', `${secret} Not logged in · Please run /login ${echo}`],
    ['unknown', `${secret} ${echo}`]
  ];
  for (const [state, text] of cases) {
    await made.behave({ status: { stderr: text, code: 1 }, call: { stderr: text, code: 1 } });
    const fact = await probe(made, { call: true });
    assert.deepEqual(fact, { state });
    const found = preflight({ tasks: [{ role: 'Implement', account: 'a', accountName: 'Work', task: 1 }], repos: {}, accounts: { a: fact } });
    const everything = JSON.stringify([fact, found]);
    assert.equal(everything.includes(secret), false, state);
    assert.equal(everything.includes('ARGS'), false, state);
    if (state === 'unknown') assert.deepEqual(found, []);
    else assert.equal(found[0].text, state === 'org-disabled'
      ? 'The organization of account Work has turned off Claude Code for it, so a task on Work cannot start. Give the task another account, or disable Work.'
      : 'Account Work is signed out. Sign in again, or give the task another account.');
  }
  // (i) the stand-in received the account's config directory, PATH and the home variables, and none of the other keys.
  const received = await made.seen();
  assert.equal(received.length, 4, 'one call each for the two recognised states, two for the unrecognised one');
  const allowed = new Set(['CLAUDE_CONFIG_DIR', 'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'XDEV_AI_QUOTA_CLI']
    .map(name => name.toLowerCase()));
  for (const { env } of received) {
    assert.equal(env.CLAUDE_CONFIG_DIR, made.profile.configDir);
    assert.ok(env.PATH ?? env.Path, 'PATH');
    assert.equal(env.API_SECRET, undefined);
    assert.equal(env.XDEV_TEST_UNRELATED, undefined);
    assert.equal(JSON.stringify(env).includes(secret), false);
    // Windows' own shell adds a few names of its own when it starts a .cmd; no other name is there.
    for (const key of Object.keys(env)) assert.ok(allowed.has(key.toLowerCase()) || (windows && /^(?:=|ProgramData|ALLUSERSPROFILE|PSModulePath|PATHEXT|OS|NUMBER_OF_PROCESSORS|PROCESSOR_|PROMPT|COMPUTERNAME|USERNAME|USERDOMAIN|windir|SystemDrive|LOGONSERVER|CommonProgramFiles|ProgramFiles|ProgramW6432|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PUBLIC|DriverData|__)/i.test(key)), `unexpected key ${key}`);
  }
  assert.equal(logged.some(line => line.includes(secret) || line.includes('ARGS')), false, 'nothing is logged');
});
