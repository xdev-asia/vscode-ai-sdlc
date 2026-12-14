// The pre-check of the quota status line (docs/specs/2026-12-12-ai-terminal-hang-design.md, fix a): the command in
// media/claude-quota-settings.json, run by Git Bash, and the one in media/claude-quota-settings-powershell.json, run by
// PowerShell, start node only when the stamp is not a recent, valid time; and the hook writes its files in a fixed order.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { delimiter, join } = require('node:path');
const { test } = require('node:test');

const media = join(__dirname, '..', 'media');
const windows = process.platform === 'win32';
const gitBashCommand = JSON.parse(readFileSync(join(media, 'claude-quota-settings.json'), 'utf8')).statusLine.command;

function findBash() {
  if (windows) return [process.env.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].find(path => path && existsSync(path));
  return ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'].find(path => existsSync(path));
}
const bash = findBash();
// `printf -v n '%(%s)T'` needs bash 4.2; an older bash fails that step and the command starts the hook, which is safe but never skips.
const bashSkips = bash && spawnSync(bash, ['-c', 'printf -v n "%(%s)T" -1 && echo ok'], { encoding: 'utf8' }).stdout.trim() === 'ok';

/** A folder for CLAUDE_CONFIG_DIR and a `node` that records its start and prints HOOK, first on the PATH. */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-precheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const bin = join(dir, 'bin');
  const config = join(dir, 'config');
  mkdirSync(bin);
  mkdirSync(config);
  const starts = join(dir, 'starts');
  const slash = value => value.replace(/\\/g, '/');
  writeFileSync(join(bin, 'node'), `#!/bin/sh\necho start >> "${slash(starts)}"\ncat > /dev/null\nprintf HOOK\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'node.cmd'), `@echo off\r\necho start>> "${starts}"\r\necho HOOK\r\n`);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, PATH: `${bin}${delimiter}${process.env.PATH}`, XDEV_AI_QUOTA_HOOK: 'unused' };
  const started = () => existsSync(starts) ? readFileSync(starts, 'utf8').split('\n').filter(Boolean).length : 0;
  return { dir, config, env, started };
}

// The commands read the clock when their shell has started, which a loaded machine can delay by seconds (a stamp of now - 27 s then
// falls outside the 30 s window). They take the time from XDEV_AI_QUOTA_NOW when it is set, and the cases give it, so the stamps and
// the clock of the command are one fixed moment whatever the speed of the machine.
const frozen = Math.floor(Date.now() / 1000);
const seconds = () => frozen;
const text = '5h 10%\n';
// [name, stamp file content (null = no file), text file content (null = no file), does the command skip node?]
const cases = [
  ['fresh (now - 5 s)', () => `${seconds() - 5}\n`, text, true],
  ['fresh (now)', () => `${seconds()}\n`, text, true],
  ['fresh (now - 27 s, inside 30 s even after a slow start)', () => `${seconds() - 27}\n`, text, true],
  ['now - 33 s', () => `${seconds() - 33}\n`, text, false],
  ['exactly 30 s', () => `${seconds() - 30}\n`, text, false],
  ['now - 100 s', () => `${seconds() - 100}\n`, text, false],
  ['future (now + 1000 s)', () => `${seconds() + 1000}\n`, text, false],
  ['overflow (23 digits)', () => '99999999999999999999999\n', text, false],
  ['12abc', () => '12abc\n', text, false],
  ['1 2', () => '1 2\n', text, false],
  ['abc', () => 'abc\n', text, false],
  ['an empty line', () => '\n', text, false],
  ['an empty file', () => '', text, false],
  ['-5', () => '-5\n', text, false],
  ['+5', () => '+5\n', text, false],
  ['0x10', () => '0x10\n', text, false],
  ['11 digits (a leading 0)', () => `0${seconds()}\n`, text, false],
  ['a fresh stamp with a CRLF line end', () => `${seconds()}\r\n`, text, false],
  ['a fresh stamp without a line end', () => `${seconds()}`, text, false],
  ['no stamp file', () => null, text, false],
  ['a fresh stamp and no text file', () => `${seconds()}\n`, null, false],
  ['a fresh stamp and a text file with only a newline', () => `${seconds()}\n`, '\n', false],
  ['a fresh stamp and an empty text file', () => `${seconds()}\n`, '', false]
];

function prepare(sandboxed, stamp, body) {
  if (stamp !== null) writeFileSync(join(sandboxed.config, '.xdev-quota.stamp'), stamp);
  if (body !== null) writeFileSync(join(sandboxed.config, '.xdev-quota.txt'), body);
}

for (const [name, stamp, body, skips] of cases) {
  test(`Git Bash pre-check: ${name} ${skips ? 'prints the text and does not start node' : 'starts node'}`, { skip: bash ? false : 'no bash' }, t => {
    const box = sandbox(t);
    prepare(box, stamp(), body);
    const result = spawnSync(bash, ['-c', gitBashCommand], { input: '{"rate_limits":{}}', env: { ...box.env, XDEV_AI_QUOTA_NOW: String(frozen) }, encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '', 'nothing on standard error');
    if (skips && bashSkips) {
      assert.equal(result.stdout, '5h 10%');
      assert.equal(box.started(), 0);
    } else {
      assert.equal(result.stdout, 'HOOK');
      assert.equal(box.started(), 1);
    }
  });
}

test('Git Bash pre-check: a stamp that holds a command substitution runs nothing', { skip: bash ? false : 'no bash' }, t => {
  const box = sandbox(t);
  const marker = join(box.dir, 'INJECTED');
  prepare(box, `a[$(echo x > "${marker.replace(/\\/g, '/')}")]\n`, text);
  const result = spawnSync(bash, ['-c', gitBashCommand], { input: '{}', env: box.env, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'HOOK');
  assert.equal(existsSync(marker), false, 'the stamp was not evaluated');
});

const powershellCommand = JSON.parse(readFileSync(join(media, 'claude-quota-settings-powershell.json'), 'utf8')).statusLine.command;
const powershell = windows ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : undefined;
for (const [name, stamp, body, skips] of cases.filter(([name]) => !/CRLF|without a line end/.test(name))) {
  test(`PowerShell pre-check: ${name} ${skips ? 'prints the text and does not start node' : 'starts node'}`, { skip: powershell && existsSync(powershell) ? false : 'Windows PowerShell only' }, t => {
    const box = sandbox(t);
    prepare(box, stamp(), body);
    const result = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(powershellCommand, 'utf16le').toString('base64')],
      { input: '{"rate_limits":{}}', env: { ...box.env, XDEV_AI_QUOTA_NOW: String(frozen) }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (skips) {
      assert.equal(result.stdout, '5h 10%', 'no line end, like printf %s');
      assert.equal(box.started(), 0);
    } else {
      assert.equal(result.stdout.trim(), 'HOOK');
      assert.equal(box.started(), 1);
    }
  });
}

// Without the override the command reads the real clock (25 s of room for a fresh stamp), and a bad override is ignored.
for (const [shell, run] of [
  ['Git Bash', (box, extra) => spawnSync(bash, ['-c', gitBashCommand], { input: '{}', env: { ...box.env, ...extra }, encoding: 'utf8' })],
  ['PowerShell', (box, extra) => spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(powershellCommand, 'utf16le').toString('base64')], { input: '{}', env: { ...box.env, ...extra }, encoding: 'utf8' })]
]) {
  const skip = shell === 'Git Bash' ? (bash && bashSkips ? false : 'no bash 4.2') : (powershell && existsSync(powershell) ? false : 'Windows PowerShell only');
  test(`${shell} pre-check: with no override, or one that is not a time, the real clock decides`, { skip }, t => {
    for (const extra of [{}, { XDEV_AI_QUOTA_NOW: 'abc' }, { XDEV_AI_QUOTA_NOW: 'a[$(echo x)]' }]) {
      const fresh = sandbox(t);
      prepare(fresh, `${Math.floor(Date.now() / 1000) - 5}\n`, text);
      assert.equal(run(fresh, extra).stdout.trim(), '5h 10%', JSON.stringify(extra));
      assert.equal(fresh.started(), 0);
      const old = sandbox(t);
      prepare(old, `${Math.floor(Date.now() / 1000) - 100}\n`, text);
      assert.equal(run(old, extra).stdout.trim(), 'HOOK', JSON.stringify(extra));
    }
  });
}

test('both settings files parse, and the Git Bash command as parsed is the one the tests above run', () => {
  const gitBash = JSON.parse(readFileSync(join(media, 'claude-quota-settings.json'), 'utf8'));
  const power = JSON.parse(readFileSync(join(media, 'claude-quota-settings-powershell.json'), 'utf8'));
  for (const settings of [gitBash, power]) {
    assert.equal(settings.statusLine.type, 'command');
    assert.match(settings.statusLine.command, /node -e "require\(process\.env\.XDEV_AI_QUOTA_HOOK\)"/);
    assert.match(settings.statusLine.command, /\.xdev-quota\.stamp/);
    assert.match(settings.statusLine.command, /\.xdev-quota\.txt/);
  }
  assert.equal(Object.keys(gitBash).length, 1);
  assert.equal(Object.keys(power).length, 1);
  // Every double quote of the command is escaped in the file.
  assert.match(readFileSync(join(media, 'claude-quota-settings.json'), 'utf8'), /\\"\$CLAUDE_CONFIG_DIR\\"/);
});

test('the hook renames the stamp first, then .xdev-quota.json, then the text file, and prints the text', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const log = join(dir, 'renames');
  const preload = join(dir, 'preload.cjs');
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    "const { basename } = require('node:path');",
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => { fs.appendFileSync(process.env.XDEV_TEST_RENAMES, `${basename(to)}\\n`); return rename(from, to); };'
  ].join('\n'));
  const config = join(dir, 'config');
  mkdirSync(config);
  const reset = Math.floor(Date.now() / 1000) + 900;
  const before = Date.now();
  const result = spawnSync(process.execPath, ['--require', preload, join(media, 'claude-quota.cjs')], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, XDEV_TEST_RENAMES: log },
    input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: reset }, seven_day: { used_percentage: 20.4 } }, transcript_path: 'private' }),
    encoding: 'utf8', timeout: 10_000
  });
  assert.equal(result.status, 0);
  assert.deepEqual(readFileSync(log, 'utf8').split('\n').filter(Boolean), ['.xdev-quota.stamp', '.xdev-quota.json', '.xdev-quota.txt']);
  assert.equal(result.stdout, '5h 10% · 7d 20%');
  assert.equal(readFileSync(join(config, '.xdev-quota.txt'), 'utf8'), '5h 10% · 7d 20%\n');
  const observedAt = JSON.parse(readFileSync(join(config, '.xdev-quota.json'), 'utf8')).observedAt;
  assert.ok(observedAt >= before);
  const stamp = Number(readFileSync(join(config, '.xdev-quota.stamp'), 'utf8'));
  assert.ok(stamp >= Math.floor(before / 1000) && stamp <= Math.floor(observedAt / 1000), 'the stamp is the time the run started');
  if (!windows) for (const file of ['.xdev-quota.json', '.xdev-quota.txt', '.xdev-quota.stamp']) assert.equal(statSync(join(config, file)).mode & 0o777, 0o600, file);
  assert.deepEqual(require('node:fs').readdirSync(config).sort(), ['.xdev-quota.json', '.xdev-quota.stamp', '.xdev-quota.txt'], 'no temporary file is left');
});

test('the hook claims the stamp, and writes no reading, when no window has a usable reading', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const result = spawnSync(process.execPath, [join(media, 'claude-quota.cjs')], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, input: JSON.stringify({ rate_limits: { five_hour: { used_percentage: 'private' } } }), encoding: 'utf8', timeout: 10_000
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.deepEqual(require('node:fs').readdirSync(dir), ['.xdev-quota.stamp'], 'only the stamp: the old text, if any, is kept');
});

// On Windows a rename onto a file that another process has open (the status line command reads the stamp and the text) fails with EPERM.
test('the hook tries a rename again when it is refused, and claims the stamp first, and the reading after it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const preload = join(dir, 'preload.cjs');
  // Every target is refused twice with EPERM; with XDEV_TEST_ALWAYS the text file is always refused.
  writeFileSync(preload, [
    "const fs = require('node:fs');",
    "const { basename } = require('node:path');",
    'const rename = fs.renameSync;',
    'const refused = {};',
    'fs.renameSync = (from, to) => {',
    '  const name = basename(to);',
    "  if (process.env.XDEV_TEST_STAMP && name === '.xdev-quota.stamp') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });",
    "  if (process.env.XDEV_TEST_ALWAYS ? name === '.xdev-quota.txt' : (refused[name] = (refused[name] ?? 0) + 1) <= 2) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });",
    '  return rename(from, to);',
    '};'
  ].join('\n'));
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 10, resets_at: Math.floor(Date.now() / 1000) + 900 } } });
  const run = extra => {
    const config = mkdtempSync(join(dir, 'config-'));
    const result = spawnSync(process.execPath, ['--require', preload, join(media, 'claude-quota.cjs')], { env: { ...process.env, CLAUDE_CONFIG_DIR: config, ...extra }, input, encoding: 'utf8', timeout: 10_000 });
    return { config, result, files: require('node:fs').readdirSync(config).sort() };
  };
  const refusedTwice = run({});
  assert.equal(refusedTwice.result.stdout, '5h 10%');
  assert.deepEqual(refusedTwice.files, ['.xdev-quota.json', '.xdev-quota.stamp', '.xdev-quota.txt']);
  const alwaysRefused = run({ XDEV_TEST_ALWAYS: '1' });
  assert.equal(alwaysRefused.result.stdout, '', 'a reading that could not be saved is not shown as saved');
  assert.deepEqual(alwaysRefused.files, ['.xdev-quota.json', '.xdev-quota.stamp'], 'the stamp was claimed first, and the text that could not be written is not shown; no temporary file is left');
  const stampRefused = run({ XDEV_TEST_STAMP: '1' });
  assert.equal(stampRefused.result.stdout, '5h 10%', 'a stamp that cannot be claimed does not stop the reading');
  assert.deepEqual(stampRefused.files, ['.xdev-quota.json', '.xdev-quota.txt'], 'no stamp, so the next run starts the hook again; no temporary file is left');
});

test('a run cancelled before it read its input has claimed the stamp, kept the old text, and left nothing else', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  writeFileSync(join(dir, '.xdev-quota.txt'), '5h 3%\n');
  const child = require('node:child_process').spawn(process.execPath, [join(media, 'claude-quota.cjs')], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
  const stamp = join(dir, '.xdev-quota.stamp');
  t.after(() => child.kill());
  const until = Date.now() + 10_000;
  while (!existsSync(stamp) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(existsSync(stamp), 'the stamp is written before the hook reads its input, which never arrives');
  child.kill();
  await new Promise(resolve => child.once('close', resolve));
  assert.ok(Math.abs(Number(readFileSync(stamp, 'utf8')) - Date.now() / 1000) < 30);
  assert.deepEqual(require('node:fs').readdirSync(dir).sort(), ['.xdev-quota.stamp', '.xdev-quota.txt'], 'no json, no temporary file; the text of the earlier run is kept');
});
