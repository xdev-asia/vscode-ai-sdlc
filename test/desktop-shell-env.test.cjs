const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test, describe } = require('node:test');
const { pathFromShellOutput, markerCommand, startMarker, endMarker, loginShellInvocation, shellTimeoutMs } = require('../dist/desktop/shell-env.js');

// The PATH of the terminals when the app starts the daemon (desktop spec section 4, PATH; check D21).

const ok = stdout => ({ stdout, exitCode: 0, timedOut: false });
const envText = lines => [startMarker, ...lines, endMarker, ''].join('\n');

describe('pathFromShellOutput (D21)', () => {
  test('takes PATH from the line right after the start marker', () => {
    assert.equal(pathFromShellOutput(ok(envText(['PATH=/opt/homebrew/bin:/usr/bin:/bin']))), '/opt/homebrew/bin:/usr/bin:/bin');
  });

  test('ignores noise before and after the markers, even noise that looks like PATH', () => {
    const noisy = [
      'Welcome to my shell!', 'PATH=/banner/before', 'Last login: today',
      envText(['PATH=/real/bin:/usr/bin']),
      'PATH=/banner/after', 'Goodbye',
    ].join('\n');
    assert.equal(pathFromShellOutput(ok(noisy)), '/real/bin:/usr/bin');
  });

  test('takes nothing unless the three lines are exactly the marker command\'s format', () => {
    // A PATH whose value holds a line break: the continuation line starts with PATH= and must not be taken.
    assert.equal(pathFromShellOutput(ok(envText(['PATH=/a', 'PATH=/evil/bin']))), undefined);
    assert.equal(pathFromShellOutput(ok(envText(['PATH=/a:/b', 'more']))), undefined);
    // An env-style dump (the earlier form): PATH is not right after the start marker.
    assert.equal(pathFromShellOutput(ok(envText(['HOME=/h', 'PATH=/a:/b']))), undefined);
    assert.equal(pathFromShellOutput(ok(envText(['A=1', 'PATH=/a:/b']))), undefined);
    // printenv found no PATH: `PATH=` and the end marker share one line.
    assert.equal(pathFromShellOutput(ok(`${startMarker}\nPATH=${endMarker}\n`)), undefined);
  });

  test('handles CRLF line ends', () => {
    assert.equal(pathFromShellOutput(ok(envText(['PATH=/a:/b']).replace(/\n/g, '\r\n'))), '/a:/b');
  });

  test('a timeout, a non-zero exit, or a killed shell gives nothing, even with good output', () => {
    const good = envText(['PATH=/a:/b']);
    assert.equal(pathFromShellOutput({ stdout: good, exitCode: 0, timedOut: true }), undefined);
    assert.equal(pathFromShellOutput({ stdout: good, exitCode: 1, timedOut: false }), undefined);
    assert.equal(pathFromShellOutput({ stdout: good, exitCode: null, timedOut: false }), undefined);
  });

  test('missing markers, one marker, markers in the wrong order, or no PATH between them give nothing', () => {
    assert.equal(pathFromShellOutput(ok('')), undefined);
    assert.equal(pathFromShellOutput(ok('PATH=/a:/b\n')), undefined);
    assert.equal(pathFromShellOutput(ok(`${startMarker}\nPATH=/a:/b\n`)), undefined);
    assert.equal(pathFromShellOutput(ok(`PATH=/a:/b\n${endMarker}\n`)), undefined);
    assert.equal(pathFromShellOutput(ok(`${endMarker}\nPATH=/a:/b\n${startMarker}\n`)), undefined);
    assert.equal(pathFromShellOutput(ok(envText(['HOME=/h', 'SHELL=/bin/zsh']))), undefined);
    assert.equal(pathFromShellOutput(ok(envText(['PATH=']))), undefined);
    assert.equal(pathFromShellOutput(ok(envText(['MYPATH=/x']))), undefined, 'only a line that starts with PATH=');
    assert.equal(pathFromShellOutput(ok(envText([' PATH=/y']))), undefined, 'only a line that starts with PATH=');
  });

  test('returns a string with PATH only: no other variable, ever', () => {
    const secret = 'ANTHROPIC_API_KEY=sk-secret-value';
    assert.equal(pathFromShellOutput(ok(envText(['TOKEN=abc', secret, 'PATH=/a:/b', 'GITHUB_TOKEN=ghp_x']))), undefined);
    const result = pathFromShellOutput(ok([secret, envText(['PATH=/a:/b']), 'GITHUB_TOKEN=ghp_x'].join('\n')));
    assert.equal(typeof result, 'string');
    assert.equal(result, '/a:/b');
    assert.ok(!result.includes('secret') && !result.includes('ghp_') && !result.includes('TOKEN'));
  });
});

describe('the marker command', () => {
  test('is a login, interactive shell run with -c, and holds both markers', () => {
    assert.deepEqual(loginShellInvocation('/bin/zsh'), { command: '/bin/zsh', args: ['-l', '-i', '-c', markerCommand] });
    for (const shell of ['/bin/bash', '/usr/local/bin/fish', 'zsh', '/opt/homebrew/bin/bash']) assert.deepEqual(loginShellInvocation(shell)?.args, ['-l', '-i', '-c', markerCommand], shell);
    assert.ok(markerCommand.includes(startMarker) && markerCommand.includes(endMarker));
    assert.doesNotMatch(markerCommand, /\benv\b;/, 'prints PATH only, not the whole environment');
    assert.equal(shellTimeoutMs, 5000);
  });

  test('csh and tcsh get no invocation: the app keeps its own PATH', () => {
    for (const shell of ['/bin/csh', '/bin/tcsh', '/usr/local/bin/tcsh', 'csh', 'tcsh']) assert.equal(loginShellInvocation(shell), undefined, shell);
    for (const shell of ['/bin/cshx', '/bin/tcsh-wrapper', '/home/u/csh/bin/zsh']) assert.ok(loginShellInvocation(shell), shell);
  });

  test('run in a POSIX shell, its output gives this shell\'s PATH', { skip: process.platform === 'win32' ? 'no POSIX shell on Windows' : false }, () => {
    const run = spawnSync('/bin/sh', ['-c', markerCommand], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/test/bin', HOME: '/nonexistent' }, timeout: 5000 });
    assert.equal(pathFromShellOutput({ stdout: run.stdout, exitCode: run.status, timedOut: false }), run.stdout.match(/^PATH=(.*)$/m)[1]);
    assert.match(run.stdout, /\/test\/bin/);
  });
});
