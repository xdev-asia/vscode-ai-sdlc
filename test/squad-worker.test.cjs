const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { existsSync, readFileSync } = require('node:fs');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');
const {
  describeTool, launch, limitReached, newestSession, nextModel, parseGateOutput, parsePlanOutput, parseWorkerOutput, raiseEffort, resumeArguments, retryRung, runClaude, streamActivities, terminalArguments,
  workerArguments, workerEnvironment, WorkerError, workerSummary, workerTools
} = require('../dist/squad-worker.js');

const settings = { budgetUsd: 1, allowedCommands: ['npm test', 'rm -rf /; echo', 'dotnet test'], timeoutMs: 60_000 };
const profile = { provider: 'claude', name: 'Work', configDir: '/profiles/claude/11111111-1111-1111-1111-111111111111' };

function result(extra) {
  return JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, session_id: 'session-1', total_cost_usd: 0.25, num_turns: 4,
    permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'curl https://example.com' } }],
    ...extra
  });
}

test('25: the arguments of no role, mode or settings name xdev_squad_approve_all in a rule or a tool', () => {
  for (const role of ['Lead', 'Implement', 'Review', 'Tests']) {
    for (const mode of role === 'Lead' ? ['plan', 'work'] : ['work', 'plan']) {
      for (const extra of [{}, { model: 'sonnet' }, { effort: 'high' }]) {
        let args;
        try {
          args = workerArguments({ role, mode, prompt: 'p', system: 's', settings: { ...settings, ...extra } }, { system: '/tmp/x/system.md' });
        } catch {
          continue;
        }
        assert.ok(!args.some(arg => /approve_all|pending_approvals|mcp__xdev_ai/.test(arg)), `${role} ${mode}`);
      }
    }
  }
  for (const role of ['Lead', 'Implement', 'Review', 'Tests']) {
    for (const mode of ['plan', 'work']) {
      for (const commands of [['npm test'], ['*']]) assert.ok(!JSON.stringify(workerTools(role, mode, commands, true, true)).includes('approve_all'), `${role} ${mode}`);
    }
  }
});

test('worker arguments restrict tools by role and cap spending', () => {
  const args = workerArguments({ role: 'Implement', mode: 'work', prompt: 'Do it', system: 'You are Implement', settings: { ...settings, model: 'sonnet' } }, { system: '/tmp/x/system.md' });
  const value = flag => args[args.indexOf(flag) + 1];
  assert.ok(args.includes('-p'));
  assert.ok(!args.includes('Do it'), 'the prompt goes to stdin, not the command line');
  assert.ok(!args.includes('You are Implement') && !args.includes('--append-system-prompt'), 'the system text goes in a file');
  assert.equal(value('--append-system-prompt-file'), '/tmp/x/system.md');
  assert.equal(value('--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'), 'print mode needs --verbose for stream-json');
  assert.doesNotMatch(value('--allowedTools'), /codegraph/, 'CodeGraph stays off unless enabled');
  const graph = workerTools('Implement', 'work', [], true);
  assert.ok(graph.allowed.includes('Bash(codegraph explore:*)'));
  assert.ok(workerTools('Review', 'gate', [], true).allowed.includes('Bash(codegraph node:*)'));
  assert.equal(value('--tools'), 'Read,Glob,Grep,Edit,Write,Bash');
  assert.match(value('--allowedTools'), /Bash\(npm test:\*\)/);
  assert.match(value('--allowedTools'), /Bash\(dotnet test:\*\)/);
  assert.doesNotMatch(value('--allowedTools'), /rm -rf/, 'unsafe command strings are dropped');
  assert.equal(value('--max-budget-usd'), '1');
  assert.equal(value('--model'), 'sonnet');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--bare'), 'bare mode would skip OAuth sign-in');
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.ok(!args.includes('--no-session-persistence'), 'work sessions stay resumable');
  assert.equal(JSON.parse(value('--json-schema')).required.includes('memory'), true);

  const any = workerTools('Implement', 'work', ['*']);
  assert.ok(any.allowed.includes('Bash'), '"*" allows every shell command');
  assert.ok(!workerTools('Review', 'work', ['*']).allowed.includes('Bash'), 'Review stays read-only');

  const review = workerTools('Review', 'work', ['npm test']);
  assert.deepEqual(review.tools, ['Read', 'Glob', 'Grep', 'Bash']);
  assert.ok(!review.allowed.some(tool => tool === 'Edit' || tool.includes('npm test')));
  const plan = workerArguments({ role: 'Lead', mode: 'plan', prompt: 'Plan', system: 'Lead', settings }, { system: '/tmp/x/system.md' });
  assert.equal(plan[plan.indexOf('--tools') + 1], 'Read,Glob,Grep,Bash', 'Lead reads the repository to plan or answer');
  assert.doesNotMatch(plan[plan.indexOf('--allowedTools') + 1], /Edit|Write|npm/);
  assert.ok(plan.includes('--no-session-persistence'));
});

test('the worker settings shown in the Squad view carry no MCP server, environment, or .env path', () => {
  const shown = workerSummary({
    model: 'sonnet', budgetUsd: 2, allowedCommands: ['npm test'], timeoutMs: 60_000, codegraph: true,
    mcp: {
      servers: {
        db: { type: 'stdio', command: 'pg-mcp', env: { PGPASSWORD: 'mcp-env-secret' } },
        docs: { type: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer mcp-header-secret' } }
      },
      allowed: ['mcp__db__query']
    },
    env: { API_TOKEN: 'dotenv-secret' },
    denyRead: ['/repo/private/.env']
  });
  assert.deepEqual(shown, { budgetUsd: 2, allowedCommands: ['npm test'] });
  assert.doesNotMatch(JSON.stringify(shown), /secret|pg-mcp|mcp\.example\.com|\.env/);
});

test('worker environment points at the profile and drops other credentials', () => {
  const env = workerEnvironment(profile, { PATH: '/bin', ANTHROPIC_API_KEY: 'secret', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: '/other' });
  assert.equal(env.CLAUDE_CONFIG_DIR, profile.configDir);
  assert.equal(env.PATH, '/bin');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDECODE, undefined);
});

test('a worker never gets a review token: its code does not ask the MCP control for one', t => {
  const { setMcpControl } = require('../dist/mcp-control.js');
  const calls = [];
  const never = name => () => { calls.push(name); throw new Error(`${name} must not be called by worker code`); };
  setMcpControl({ reviewEnvironment: never('reviewEnvironment'), dropReview: never('dropReview'), environment: never('environment') });
  t.after(() => setMcpControl(undefined));
  const env = workerEnvironment(profile, { PATH: '/bin' }, 'linux', '/run/shim');
  assert.equal(env.XDEV_AI_MCP_TOKEN, undefined);
  assert.equal(env.XDEV_AI_MCP_URL, undefined);
  assert.deepEqual(calls, []);
  const source = readFileSync(require.resolve('../dist/squad-worker.js'), 'utf8');
  assert.doesNotMatch(source, /reviewEnvironment|dropReview|mcp-control|mcpControl/);
});

test('a Review summary keeps 6,000 characters, other roles 2,000, and a gate reason 4,000', () => {
  const { summaryLimitFor } = require('../dist/squad-worker.js');
  const long = 'f'.repeat(5_000);
  const report = structured_output => result({ structured_output });
  assert.equal(parseWorkerOutput(report({ status: 'done', summary: long }), 'Review').summary.length, 5_000);
  assert.equal(parseWorkerOutput(report({ status: 'done', summary: long.repeat(2) }), 'Review').summary.length, 6_000);
  assert.equal(parseWorkerOutput(report({ status: 'done', summary: long }), 'Implement').summary.length, 2_000);
  assert.equal(parseWorkerOutput(report({ status: 'done', summary: long })).summary.length, 2_000);
  assert.deepEqual(['Review', 'Implement', 'Tests', 'Lead'].map(summaryLimitFor), [6_000, 2_000, 2_000, 2_000]);
  assert.equal(parseGateOutput(result({ structured_output: { verdict: 'changes', reason: 'r'.repeat(5_000) } })).reason.length, 4_000);
});

test('worker output is parsed from the structured result', () => {
  const parsed = parseWorkerOutput(result({
    structured_output: {
      status: 'done', summary: ' Added the endpoint ', files_changed: ['src/a.ts', 3], tests: 'npm test passed', memory: ['Use zod for input', ''],
      artifacts: [{ name: 'API design', content: '# Design' }, 'not an object', null]
    }
  }));
  assert.deepEqual(parsed, {
    status: 'done', summary: 'Added the endpoint', filesChanged: ['src/a.ts'], tests: 'npm test passed', memory: ['Use zod for input'],
    artifacts: [{ name: 'API design', content: '# Design' }],
    sessionId: 'session-1', costUsd: 0.25, tokens: 0, turns: 4, denied: ['Bash: curl https://example.com']
  });
  assert.throws(() => parseWorkerOutput(result({ subtype: 'error_max_budget_usd', is_error: true })), /budget limit/);
  assert.throws(() => parseWorkerOutput(result({ structured_output: { status: 'maybe', summary: 'x' } })), /structured report/);
  assert.throws(() => parseWorkerOutput('not json'), /JSON result/);
  assert.deepEqual(parsePlanOutput(result({ structured_output: { reply: 'Plan', tasks: [{ role: 'Implement', brief: 'Build' }] } })),
    { reply: 'Plan', tasks: [{ role: 'Implement', brief: 'Build' }], costUsd: 0.25, tokens: 0, sessionId: 'session-1' });

  // Claude Code reports the tokens of the run by kind: what was read, with the prompt cache, and what was written.
  const usage = { input_tokens: 12, cache_creation_input_tokens: 3_000, cache_read_input_tokens: 40_000, output_tokens: 900, server_tool_use: { web_search_requests: 2 }, service_tier: 'standard' };
  const done = { status: 'done', summary: 'Done' };
  assert.equal(parseWorkerOutput(result({ structured_output: done, usage })).usedTokens, 43_912);
  assert.equal(parsePlanOutput(result({ structured_output: { reply: 'Plan', tasks: [] }, usage })).usedTokens, 43_912);
  assert.equal(parseGateOutput(result({ structured_output: { verdict: 'pass', reason: 'Fine' }, usage })).usedTokens, 43_912);
  assert.equal(parseWorkerOutput(result({ structured_output: done, usage: { input_tokens: -5, output_tokens: 'many' } })).usedTokens, undefined, 'counts that are not counts are left out');
  assert.equal(parseWorkerOutput(result({ structured_output: done, usage: 'none' })).usedTokens, undefined);

  // The four counts come with the sum, from all three parsers; counts that are not counts leave `usage` out.
  const counts = { input: 12, cacheCreation: 3_000, cacheRead: 40_000, output: 900 };
  assert.deepEqual(parseWorkerOutput(result({ structured_output: done, usage })).usage, counts);
  assert.deepEqual(parsePlanOutput(result({ structured_output: { reply: 'Plan', tasks: [] }, usage })).usage, counts);
  assert.deepEqual(parseGateOutput(result({ structured_output: { verdict: 'pass', reason: 'Fine' }, usage })).usage, counts);
  const bad = parseWorkerOutput(result({ structured_output: done, usage: { input_tokens: -5, output_tokens: 'many' } }));
  assert.equal('usage' in bad, false);
  const negative = parseWorkerOutput(result({ structured_output: done, usage: { ...usage, cache_read_input_tokens: -1 } }));
  assert.equal('usage' in negative, false, 'one negative count leaves the whole split out');
  assert.equal(negative.usedTokens, 3_912, 'the sum keeps its old way of reading');
  assert.equal('usage' in parseWorkerOutput(result({ structured_output: done, usage: 'none' })), false);
  assert.equal('usage' in parseWorkerOutput(result({ structured_output: done })), false);
  // A usage with only some keys has 0 for the others; readCounts reads such a value the same way.
  const partial = parseWorkerOutput(result({ structured_output: done, usage: { output_tokens: 7 } }));
  assert.deepEqual([partial.usage, partial.usedTokens], [{ input: 0, cacheCreation: 0, cacheRead: 0, output: 7 }, 7]);
});

function fakeSpawn(behave) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = signal => { child.killed = signal; setImmediate(() => child.emit('close', null)); return true; };
    const at = args.indexOf('--append-system-prompt-file');
    const call = { command, args, options, child, input: '', systemFile: at >= 0 ? args[at + 1] : undefined };
    call.system = call.systemFile && readFileSync(call.systemFile, 'utf8');
    child.stdin.setEncoding('utf8').on('data', chunk => { call.input += chunk; });
    calls.push(call);
    setImmediate(() => behave(child));
    return child;
  };
  return { spawn, calls };
}

test('runClaude spawns the CLI in the worktree and can be stopped', async () => {
  const done = fakeSpawn(child => {
    child.stdout.end(result({ structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] } }));
    child.emit('close', 0);
  });
  const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Tests', mode: 'work', prompt: 'p', system: 's', settings };
  const stdout = await runClaude(request, done.spawn);
  assert.equal(parseWorkerOutput(stdout).summary, 'ok');
  assert.equal(done.calls[0].command, '/bin/claude');
  assert.equal(done.calls[0].options.cwd, '/repo/wt');
  assert.equal(done.calls[0].options.env.CLAUDE_CONFIG_DIR, profile.configDir);

  const hanging = fakeSpawn(() => {});
  const controller = new AbortController();
  const pending = runClaude({ ...request, signal: controller.signal }, hanging.spawn);
  await new Promise(resolve => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(pending);
  assert.equal(hanging.calls[0].child.killed, 'SIGTERM');

  // The stop is reported once the CLI has ended, so nothing still writes to the worktree when the caller goes on.
  let ready = false;
  const slow = fakeSpawn(child => { child.kill = signal => { child.killed = signal; return true; }; ready = true; });
  const stopper = new AbortController();
  let settled = false;
  const stopping = runClaude({ ...request, signal: stopper.signal }, slow.spawn).catch(error => { settled = true; return error; });
  // On a busy machine the CLI can start later than any fixed wait; stop only once this stand-in is in place.
  while (!ready) await new Promise(resolve => setImmediate(resolve));
  stopper.abort();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(slow.calls[0].child.killed, 'SIGTERM');
  assert.equal(settled, false, 'still waiting for the CLI to end');
  slow.calls[0].child.emit('close', null);
  assert.match((await stopping).message, /stopped|aborted/i);

  const failed = fakeSpawn(child => {
    child.stderr.end('Invalid API key · Please run /login\n');
    child.emit('close', 1);
  });
  await assert.rejects(runClaude(request, failed.spawn), /code 1: Invalid API key.*Sign in/);
  await assert.rejects(runClaude({ ...request, profile: { ...profile, provider: 'codex' } }, done.spawn), /Claude Code terminal account/);
});

test('stream events become activity, and the result line is returned', async () => {
  assert.deepEqual(describeTool('Read', { file_path: '/repo/wt/src/a.ts' }, '/repo/wt'), { kind: 'read', text: 'src/a.ts' });
  assert.deepEqual(describeTool('Edit', { file_path: '/elsewhere/b.ts' }, '/repo/wt'), { kind: 'edit', text: '/elsewhere/b.ts' });
  assert.deepEqual(describeTool('Bash', { command: 'npm   test\n -- a' }, '/repo/wt'), { kind: 'run', text: 'npm test -- a' });
  assert.deepEqual(describeTool('Grep', { pattern: 'buildNoiDung', path: '/repo/wt/src' }, '/repo/wt'), { kind: 'search', text: 'buildNoiDung in src' });
  assert.equal(describeTool('StructuredOutput', {}, '/repo/wt'), undefined);
  assert.deepEqual(streamActivities({ type: 'user', message: { content: [] } }, '/'), []);
  const calls = new Map();
  streamActivities({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'curl x' } }, { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }] } }, '/', calls);
  assert.deepEqual(streamActivities({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't1', is_error: true, content: "Claude requested permissions to use Bash, but you haven't granted it yet." },
    { type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'Exit code 1' },
    { type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'This Bash command contains multiple operations. The following part requires approval: ls -la /tmp' },
    { type: 'tool_result', tool_use_id: 't3', is_error: true, content: 'unknown call' }
  ] } }, '/', calls), [{ kind: 'denied', text: 'curl x' }, { kind: 'failed', text: 'npm test' }, { kind: 'denied', text: 'curl x' }]);

  const events = [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking' }, { type: 'tool_use', name: 'Read', input: { file_path: '/repo/wt/a.js' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: {} }] } }
  ];
  const streamed = fakeSpawn(child => {
    // Split a line across chunks to exercise buffering.
    const text = events.map(event => JSON.stringify(event)).join('\n') + '\n' + result({ structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] } });
    child.stdout.write(text.slice(0, 50));
    child.stdout.end(text.slice(50));
    setImmediate(() => child.emit('close', 0));
  });
  const seen = [];
  const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings, onActivity: item => seen.push(item) };
  const stdout = await runClaude(request, streamed.spawn);
  assert.deepEqual(seen, [{ kind: 'read', text: 'a.js' }]);
  assert.equal(parseWorkerOutput(stdout).summary, 'ok');

  const empty = fakeSpawn(child => { child.stdout.end(JSON.stringify(events[0]) + '\n'); setImmediate(() => child.emit('close', 0)); });
  await assert.rejects(runClaude(request, empty.spawn).then(parseWorkerOutput), /JSON result/);
});

test('the prompt and the system text reach Claude Code through stdin and a private file, never the command line', async () => {
  const done = fakeSpawn(child => {
    child.stdout.end(result({ structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] } }));
    child.emit('close', 0);
  });
  const prompt = 'Fix "it" & echo PWNED %PATH%\nsecond line';
  const system = 'You are Tests\n"quoted" & calc';
  await runClaude({ executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Tests', mode: 'work', prompt, system, settings }, done.spawn);
  await new Promise(resolve => setTimeout(resolve, 10));
  const [call] = done.calls;
  assert.ok(!call.args.some(arg => /PWNED|calc|second line|You are Tests/.test(arg)), 'no prompt or system text on the command line');
  assert.equal(call.options.stdio[0], 'pipe');
  assert.equal(call.input, prompt, 'the whole prompt arrives on stdin, newlines and quotes included');
  assert.equal(call.system, system, 'the system text is in the file when the CLI starts');
  assert.equal(existsSync(call.systemFile), false, 'the file is deleted after the run');
});

test('a .cmd install starts through cmd.exe only with arguments cmd.exe cannot reinterpret', () => {
  assert.deepEqual(launch('/bin/claude', ['-p', 'a & b'], 'linux'), { command: '/bin/claude', args: ['-p', 'a & b'] });
  assert.deepEqual(launch('C:/bin/claude.exe', ['-p', 'a & b'], 'win32', 'cmd.exe'), { command: 'C:/bin/claude.exe', args: ['-p', 'a & b'] });
  const script = 'C:/npm/claude.cmd';
  assert.deepEqual(launch(script, ['-p', '--model', 'sonnet'], 'win32', 'C:/Windows/cmd.exe'),
    { command: 'C:/Windows/cmd.exe', args: ['/d', '/s', '/c', 'call', script, '-p', '--model', 'sonnet'] });
  for (const bad of ['a & calc', '%PATH%', 'x | y', 'a > b', 'a < b', 'a ^ b', 'one\ntwo', 'one\rtwo']) {
    assert.throws(() => launch(script, ['--model', bad], 'win32', 'cmd.exe'), /\.cmd script.*claudeExecutable/s, bad);
  }
  assert.throws(() => launch('C:/R&D/claude.cmd', ['-p'], 'win32', 'cmd.exe'), /\.cmd script/);
  const mcp = { servers: { db: { type: 'stdio', command: 'pg-mcp' } }, allowed: ['mcp__db__query'] };
  for (const mode of ['work', 'plan', 'gate']) {
    const args = workerArguments(
      { role: 'Implement', mode, prompt: 'p & q', system: 's | t', settings: { ...settings, model: 'sonnet', mcp, denyRead: ['C:/repo/.env'] }, resume: 'session-1' },
      { system: 'C:/Temp/xdev-squad-1/system.md', mcp: 'C:/Temp/xdev-squad-1/mcp.json' });
    assert.doesNotThrow(() => launch(script, args, 'win32', 'cmd.exe'), `the extension's own ${mode} arguments are safe`);
  }
});

test('a terminal step keeps its task off a cmd.exe command line', () => {
  const step = { system: 'You are Tests', prompt: 'Task for Tests: add "x"\n& echo PWNED %PATH%' };
  assert.deepEqual(terminalArguments(step, '/tmp/x/system.md', false),
    { args: ['--append-system-prompt-file', '/tmp/x/system.md', step.prompt], system: step.system });
  const script = terminalArguments(step, 'C:/Temp/x/system.md', true);
  assert.deepEqual(script.args.slice(0, 2), ['--append-system-prompt-file', 'C:/Temp/x/system.md']);
  assert.equal(script.args.length, 3);
  assert.ok(!script.args[2].includes('PWNED'), 'the task is not an argument');
  assert.ok(script.system.startsWith(step.system) && script.system.includes(step.prompt), 'the task travels in the file');
  assert.doesNotThrow(() => launch('C:/npm/claude.cmd', script.args, 'win32', 'cmd.exe'));
});

test('a terminal step may read the folders it is given and change nothing there, with the rules of a headless worker', () => {
  const step = { system: 'You are Review', prompt: 'Task for Review: look', cwd: '/trees/run1', readDirs: ['/team/kb'] };
  // What a headless worker that edits in the same worktree is given for the same folder: its --add-dir, and the rules
  // its --disallowedTools has only because of that folder.
  const headless = readDirs => {
    const args = workerArguments({ role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings, readDirs, cwd: step.cwd }, { system: '/tmp/x/system.md' });
    return { dirs: args.filter((_, at) => args[at - 1] === '--add-dir'), denied: args[args.indexOf('--disallowedTools') + 1].split(',') };
  };
  const given = headless(step.readDirs), none = headless([]);
  const rules = given.denied.filter(rule => !none.denied.includes(rule));
  assert.deepEqual(given.dirs, ['/team/kb']);
  assert.ok(rules.length >= 2 && rules[0].startsWith('Edit('), 'the folder is closed to edits');
  // Git writes to no file, as for every headless worker.
  const git = none.denied.filter(rule => rule.startsWith('Bash(git '));
  assert.deepEqual(git, ['Bash(git *--output*)']);
  // A person approves commands in the terminal, and may have allowed some for good: no command may name the folder at
  // all, in each way the headless rules write it, so the session reads it with its read tools.
  const named = rules.filter(rule => rule.startsWith('Bash(cd *')).map(rule => rule.replace('Bash(cd *', 'Bash(*'));
  assert.ok(named.length >= 1);
  // The mode is fixed, whatever the person's settings choose: no mode approves commands or edits there without asking.
  // It takes one value; --add-dir and --disallowedTools take several, so the task comes after an option that takes one.
  const closed = ['--permission-mode', 'default', '--add-dir', '/team/kb', '--disallowedTools', [...rules, ...named, ...git].join(',')];
  assert.deepEqual(terminalArguments(step, '/tmp/x/system.md', false).args, [...closed, '--append-system-prompt-file', '/tmp/x/system.md', step.prompt]);
  const script = terminalArguments(step, 'C:/Temp/x/system.md', true);
  assert.deepEqual(script.args, [...closed, '--append-system-prompt-file', 'C:/Temp/x/system.md', 'Start the task described in your instructions.']);
  assert.doesNotThrow(() => launch('C:/npm/claude.cmd', script.args, 'win32', 'cmd.exe'));
  // The forms of a Windows path: either slash, either case of the drive letter, and the way Git Bash names a drive.
  if (process.platform === 'win32') {
    const windows = terminalArguments({ ...step, readDirs: ['C:\\Team\\kb'] }, 'C:/Temp/x/system.md', true).args;
    const denied = windows[windows.indexOf('--disallowedTools') + 1].split(',');
    for (const form of ['Bash(*C:/Team/kb*)', 'Bash(*c:/Team/kb*)', 'Bash(*C:\\Team\\kb*)', 'Bash(*c:\\Team\\kb*)', 'Bash(*/c/Team/kb*)']) assert.ok(denied.includes(form), form);
    assert.doesNotThrow(() => launch('C:/npm/claude.cmd', windows, 'win32', 'cmd.exe'));
  }
  // The rules leave the working directory open: a person can have any role edit there. A folder that holds it, which
  // no rule can close then, is not given at all; neither is one whose path no rule can express.
  for (const readDirs of [['/trees'], ['/trees/run1'], ['/team/kb (old)']]) {
    assert.deepEqual(terminalArguments({ ...step, readDirs }, '/tmp/x/system.md', false).args, ['--append-system-prompt-file', '/tmp/x/system.md', step.prompt], readDirs[0]);
  }
  // Without a folder the arguments are what they were.
  for (const readDirs of [undefined, []]) {
    assert.deepEqual(terminalArguments({ ...step, readDirs }, '/tmp/x/system.md', false).args, ['--append-system-prompt-file', '/tmp/x/system.md', step.prompt]);
  }

  // A worker's session resumed in a terminal gets the same, after the session it resumes, and no instructions: Claude
  // Code sends again the ones the session started with.
  const resumed = resumeArguments('impl-session', step.readDirs, step.cwd);
  assert.deepEqual(resumed, ['--resume', 'impl-session', ...closed]);
  // Through a .cmd install they are passed on as they are, after what has cmd.exe run the script.
  assert.deepEqual(launch('C:/npm/claude.cmd', resumed, 'win32', 'cmd.exe'), { command: 'cmd.exe', args: ['/d', '/s', '/c', 'call', 'C:/npm/claude.cmd', ...resumed] });
  for (const readDirs of [[], ['/trees/run1'], ['/team/kb (old)']]) assert.deepEqual(resumeArguments('impl-session', readDirs, step.cwd), ['--resume', 'impl-session'], readDirs[0]);
  // A session that is not given the folder, whose instructions still name it, keeps the mode and the rules without
  // --add-dir. A folder both given and closed is named once; one no rule can close is left out.
  assert.deepEqual(resumeArguments('impl-session', [], step.cwd, step.readDirs), ['--resume', 'impl-session', '--permission-mode', 'default', '--disallowedTools', closed.at(-1)]);
  assert.deepEqual(resumeArguments('impl-session', step.readDirs, step.cwd, step.readDirs), resumed);
  for (const closedDirs of [['/trees/run1'], ['/team/kb (old)']]) assert.deepEqual(resumeArguments('impl-session', [], step.cwd, closedDirs), ['--resume', 'impl-session'], closedDirs[0]);
});

test('the arguments of a resumed session reach a .cmd install unchanged', { skip: process.platform !== 'win32' }, t => {
  const { spawnSync } = require('node:child_process');
  const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const root = mkdtempSync(join(tmpdir(), 'xdev-cmd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'echo.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  writeFileSync(join(root, 'claude.cmd'), '@ECHO off\r\nnode "%~dp0\\echo.js" %*\r\n');
  const kb = ['C:\\Team\\kb'];
  for (const args of [resumeArguments('impl-session', kb, 'C:\\trees\\run1'), resumeArguments('impl-session', [], 'C:\\trees\\run1', kb)]) {
    assert.ok(args.includes('--disallowedTools'));
    const start = launch(join(root, 'claude.cmd'), args);
    const result = spawnSync(start.command, start.args, { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
  }
});

test('arguments reach a .cmd install unchanged, also from a folder with a space in its name', { skip: process.platform !== 'win32' }, t => {
  const { spawnSync } = require('node:child_process');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const root = mkdtempSync(join(tmpdir(), 'xdev-cmd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const args = [
    'exec', '-c', 'default_permissions="xdev"', '-c', 'permissions.xdev.filesystem={ "C:\\\\Users\\\\First Last\\\\.ssh" = "deny" }',
    '--json-schema', '{"type":"object","properties":{"a":{"type":"string"}}}', 'with space', 'trailing\\', 'quote"inside', '', '-'
  ];
  for (const folder of ['plain', 'First Last']) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, 'echo.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    writeFileSync(join(root, folder, 'tool.cmd'), '@ECHO off\r\nnode "%~dp0\\echo.js" %*\r\n');
    const start = launch(join(root, folder, 'tool.cmd'), args);
    const result = spawnSync(start.command, start.args, { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, `${folder}: ${result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), args, folder);
  }
});

test('a stop that comes right after the start is not missed', async () => {
  const hanging = fakeSpawn(() => {});
  const controller = new AbortController();
  const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Tests', mode: 'work', prompt: 'p', system: 's', settings, signal: controller.signal };
  const pending = runClaude(request, hanging.spawn);
  controller.abort();
  await assert.rejects(pending);
  assert.ok(!hanging.calls.length || hanging.calls[0].child.killed, 'the CLI was not started, or was ended at once');
});

test('B2 check 1: a budget stop with a session throws a WorkerError with cause budget, the same message, and no usage limit', () => {
  const stdout = result({ subtype: 'error_max_budget_usd', is_error: true, session_id: 's1', total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5 } });
  let thrown;
  try { parseWorkerOutput(stdout); } catch (error) { thrown = error; }
  assert.ok(thrown instanceof WorkerError);
  assert.equal(thrown.cause, 'budget');
  assert.equal(thrown.sessionId, 's1');
  assert.equal(thrown.message, 'The worker reached its budget limit. Raise xdevAi.squad.workerBudgetUsd or narrow the task.');
  assert.equal(thrown.costUsd, 0.5);
  assert.equal(thrown.usedTokens, 15);
  assert.deepEqual(thrown.usage, { input: 10, cacheCreation: 0, cacheRead: 0, output: 5 });
  assert.equal(limitReached(thrown), false);
  // The other causes keep their messages too.
  assert.throws(() => parseWorkerOutput(result({ subtype: 'error_max_turns', is_error: true })), error => error.cause === 'turns' && error.message === 'The worker reached its turn limit before finishing.');
  assert.throws(() => parseWorkerOutput(result({ subtype: 'error_during_execution', is_error: true, result: 'boom' })), error => error.cause === 'error' && error.message === 'Claude Code stopped: boom.');
  assert.throws(() => parseWorkerOutput(result({ is_error: true, result: 'You\'ve hit your session limit · resets 3pm' })), error => error.cause === 'limit' && limitReached(error));
  assert.throws(() => parsePlanOutput(result({ subtype: 'error_max_budget_usd', is_error: true })), error => error.cause === 'budget' && error.sessionId === 'session-1');
  assert.throws(() => parseGateOutput(result({ subtype: 'error_max_turns', is_error: true })), error => error.cause === 'turns');
});

test('B2 check 2: a run that times out after a stream event named its session rejects with cause timeout and that id; with none, no id', async t => {
  const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, timeoutMs: 30 } };
  const named = fakeSpawn(child => child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-stream' }) + '\n'));
  const error = await runClaude(request, named.spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.ok(error instanceof WorkerError);
  assert.deepEqual([error.cause, error.sessionId], ['timeout', 's-stream']);
  assert.equal(error.message, 'The worker did not finish within 0 minutes.');

  const silent = fakeSpawn(child => child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\n'));
  const none = await runClaude(request, silent.spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.deepEqual([none.cause, none.sessionId], ['timeout', undefined]);

  // A failing exit and a stop are typed as well; a stop keeps the session the stream named.
  const exited = fakeSpawn(child => { child.stderr.end('boom\n'); child.emit('close', 1); });
  const exit = await runClaude({ ...request, settings }, exited.spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.equal(exit.cause, 'exit');
  const controller = new AbortController();
  const stopping = fakeSpawn(child => { child.stdout.write(JSON.stringify({ type: 'system', session_id: 's-stop' }) + '\n'); setTimeout(() => controller.abort(), 10); });
  const stopped = await runClaude({ ...request, settings, signal: controller.signal }, stopping.spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.deepEqual([stopped.cause, stopped.sessionId], ['stopped', 's-stop']);
});

test('B2 fallback: without a named session the newest transcript of this worktree since the start is taken, never another worktree\'s', async t => {
  const { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { sessionFolder } = require('../dist/squad-storage.js');
  const configDir = mkdtempSync(join(tmpdir(), 'xdev-b2-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const mine = '/trees/run-a';
  const other = '/trees/run-b';
  for (const cwd of [mine, other]) mkdirSync(sessionFolder(configDir, cwd), { recursive: true });
  // From before the run: not this run's.
  const old = join(sessionFolder(configDir, mine), 'older.jsonl');
  writeFileSync(old, '{}\n');
  utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const request = { executable: '/bin/claude', profile: { ...profile, configDir }, cwd: mine, role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, timeoutMs: 80 } };
  const running = fakeSpawn(() => {
    writeFileSync(join(sessionFolder(configDir, mine), 'this-run.jsonl'), '{}\n');
    // Another run, in another worktree, writes later: it is newer, and still not taken.
    setTimeout(() => writeFileSync(join(sessionFolder(configDir, other), 'other-run.jsonl'), '{}\n'), 20);
  });
  const error = await runClaude(request, running.spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.deepEqual([error.cause, error.sessionId], ['timeout', 'this-run']);
  assert.equal(await newestSession(configDir, other, 0), 'other-run');
  assert.equal(await newestSession(configDir, mine, Date.now() + 60_000), undefined, 'nothing written since then');
  assert.equal(await newestSession(configDir, '/trees/none', 0), undefined);

  // File times can lag behind the clock: a transcript the run wrote counts even with a time from before the start,
  // and one that was there before and was not written again does not.
  const lagging = fakeSpawn(() => {
    const file = join(sessionFolder(configDir, mine), 'lagging-run.jsonl');
    writeFileSync(file, '{}\n');
    utimesSync(file, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));
  });
  const lagged = await runClaude(request, lagging.spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.equal(lagged.sessionId, 'lagging-run');
  const idle = await runClaude(request, fakeSpawn(() => {}).spawn).then(() => assert.fail('resolved'), failure => failure);
  assert.equal(idle.sessionId, undefined, 'no transcript was written by this run');
  // A resumed session's transcript was there before; written again, it is this run's.
  const resumed = fakeSpawn(() => writeFileSync(old, '{}\n{}\n'));
  assert.equal((await runClaude(request, resumed.spawn).then(() => assert.fail('resolved'), failure => failure)).sessionId, 'older');
});

test('newestSession with a time: a file up to 100 ms before it counts (file times lag the clock), one 200 ms before does not', async t => {
  const { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { sessionFolder } = require('../dist/squad-storage.js');
  const configDir = mkdtempSync(join(tmpdir(), 'xdev-lag-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const since = 1_800_000_000_000;
  const put = (cwd, name, ms) => {
    mkdirSync(sessionFolder(configDir, cwd), { recursive: true });
    const file = join(sessionFolder(configDir, cwd), `${name}.jsonl`);
    writeFileSync(file, '{}\n');
    utimesSync(file, new Date(ms), new Date(ms));
  };
  put('/trees/near', 'near', since - 50);
  put('/trees/far', 'far', since - 200);
  put('/trees/edge', 'edge', since);
  assert.equal(await newestSession(configDir, '/trees/near', since), 'near');
  assert.equal(await newestSession(configDir, '/trees/far', since), undefined);
  assert.equal(await newestSession(configDir, '/trees/edge', since), 'edge');
});

test('the budget of a step reaches --max-budget-usd unchanged, and 0 leaves the flag out', () => {
  const budget = budgetUsd => {
    const args = workerArguments({ role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, budgetUsd } }, { system: '/tmp/x/system.md' });
    return args.includes('--max-budget-usd') ? args[args.indexOf('--max-budget-usd') + 1] : undefined;
  };
  assert.equal(budget(2), '2');
  assert.equal(budget(0.25), '0.25');
  assert.equal(budget(0), undefined);
});

// A2 of docs/specs/2026-12-13-squad-ai-efficiency-design.md: escalate effort, then model, on a retry.
test('A2 check 1: raiseEffort goes one level up, stops at the cap, and gives nothing for an unknown level', () => {
  assert.equal(raiseEffort('medium', 'high'), 'high');
  assert.equal(raiseEffort('low', 'max'), 'medium');
  assert.equal(raiseEffort('high', 'high'), undefined);
  assert.equal(raiseEffort('max', 'max'), undefined);
  assert.equal(raiseEffort('max', 'high'), undefined, 'a level above the cap is not raised');
  assert.equal(raiseEffort('turbo', 'high'), undefined);
  assert.equal(raiseEffort(undefined, 'high'), undefined);
  assert.equal(raiseEffort('low', 'turbo'), undefined);
});

test('A2 check 2: nextModel is the entry after the current one, and nothing at the end or for a model not in the list', () => {
  assert.equal(nextModel('haiku', ['haiku', 'sonnet', 'opus']), 'sonnet');
  assert.equal(nextModel('sonnet', ['haiku', 'sonnet', 'opus']), 'opus');
  assert.equal(nextModel('opus', ['haiku', 'sonnet', 'opus']), undefined);
  assert.equal(nextModel('fable', ['haiku', 'sonnet', 'opus']), undefined);
  assert.equal(nextModel(undefined, ['haiku']), undefined);
  assert.equal(nextModel('haiku', []), undefined);
});

test('A2 retryRung: off does nothing; effort goes up to the cap; the model moves only at the cap with effort+model', () => {
  const base = { max: 'high', models: ['haiku', 'sonnet'], codex: false };
  assert.equal(retryRung({ ...base, mode: 'off', effort: 'low' }), undefined);
  assert.deepEqual(retryRung({ ...base, mode: 'effort', effort: 'low' }), { kind: 'effort', from: 'low', to: 'medium', effort: 'medium' });
  const ended = retryRung({ ...base, mode: 'effort', effort: 'high', model: 'haiku' });
  assert.equal(ended.model, undefined, 'effort mode never changes the model');
  assert.equal(ended.effort, undefined);
  assert.match(ended.skipped, /no higher effort/i);
  assert.equal(ended.ended, true);
  assert.deepEqual(retryRung({ ...base, mode: 'effort+model', effort: 'high', model: 'haiku' }), { kind: 'model', from: 'haiku', to: 'sonnet', model: 'sonnet' });
  assert.match(retryRung({ ...base, mode: 'effort+model', effort: 'high', model: 'sonnet' }).skipped, /no model after/i);
  assert.match(retryRung({ ...base, mode: 'effort+model', effort: 'high' }).skipped, /model.*not known/i);
  assert.match(retryRung({ ...base, mode: 'effort+model', effort: 'high', model: 'opus' }).skipped, /not in/i);
  const empty = retryRung({ ...base, mode: 'effort+model', models: [], effort: 'high', model: 'haiku' });
  assert.equal(empty.model, undefined, 'no list, no model change');
  assert.equal(empty.ended, true);
  assert.equal(retryRung({ ...base, mode: 'effort+model', effort: 'high', model: 'sonnet' }).ended, true);
});

test('A2 check 6 and 8: an unknown base goes to high; Codex stays within low, medium, high and keeps its model', () => {
  const unknown = retryRung({ mode: 'effort', max: 'xhigh', models: [], codex: false });
  assert.deepEqual(unknown, { kind: 'effort', from: 'unknown', to: 'high', effort: 'high', unknownBase: true });
  for (const max of ['low', 'medium']) {
    const skipped = retryRung({ mode: 'effort', max, models: [], codex: false });
    assert.equal(skipped.effort, undefined, `a cap of ${max} must not lower an unknown base`);
    assert.match(skipped.skipped, /not known.*not above high/i);
    assert.equal(skipped.unknownBase, true);
  }
  assert.equal(retryRung({ mode: 'effort', max: 'high', models: [], codex: false }).effort, 'high');
  assert.equal(retryRung({ mode: 'effort', max: 'max', models: [], codex: true, effort: 'medium' }).effort, 'high');
  assert.equal(retryRung({ mode: 'effort', max: 'max', models: [], codex: true, effort: 'high' }).effort, undefined, 'Codex has no level above high');
  assert.equal(retryRung({ mode: 'effort', max: 'max', models: [], codex: true, effort: 'high' }).ended, true);
  const noModel = retryRung({ mode: 'effort+model', max: 'max', models: ['a', 'b'], codex: true, effort: 'high', model: 'a' });
  assert.equal(noModel.model, undefined, 'Codex has no model rung');
  assert.equal(noModel.ended, true);
  assert.equal(retryRung({ mode: 'effort', max: 'max', models: [], codex: true }).effort, 'high');
});

// C1 of docs/specs/2026-12-13-squad-ai-efficiency-design.md: a system text that is the same for every worker of a role.
const stableProject = { artifacts: true };
const claudeProfile = { provider: 'claude', name: 'Work', configDir: '/profiles/claude/11111111-1111-1111-1111-111111111111' };
const codexProfile = { provider: 'codex', name: 'Codex', configDir: '/profiles/codex/22222222-2222-2222-2222-222222222222' };
const stableFlag = '--exclude-dynamic-system-prompt-sections';

test('C1 check 4: the stable system text of Implement, Review and Tests of one provider differs only in the role part', () => {
  const { stableSystem, workerInstructions, headlessFor, dataNote, artifactNote } = require('../dist/squad-prompts.js');
  for (const who of [claudeProfile, codexProfile]) {
    const [implement, review, tests] = ['Implement', 'Review', 'Tests'].map(role => stableSystem(who, role, stableProject));
    const without = (text, role) => text.replace(` You are ${role}. ${workerInstructions[role]}`, '');
    assert.notEqual(implement, review);
    assert.equal(without(implement, 'Implement'), without(review, 'Review'));
    assert.equal(without(implement, 'Implement'), without(tests, 'Tests'));
    assert.equal(without(implement, 'Implement'), `${headlessFor(who)}${dataNote}${artifactNote} Reply in the user's language.`);
  }
  assert.notEqual(stableSystem(claudeProfile, 'Implement', stableProject), stableSystem(codexProfile, 'Implement', stableProject), 'the provider is still part of it');
  assert.ok(!stableSystem(claudeProfile, 'Implement', { artifacts: false }).includes('"artifacts" lists documents'));
  assert.equal(stableSystem(claudeProfile, 'Implement', stableProject), stableSystem(claudeProfile, 'Implement', stableProject));
});

test('C1: the context text says what the old system text said about the step, once', () => {
  const { stepContext, stepNotes, readOnlyGitNote, specDigestNote, testRunnerNote } = require('../dist/squad-prompts.js');
  assert.equal(stepContext({}), '', 'a step with nothing to say has no context');
  const parts = { target: 'api', others: true, services: ['API_DB_URL', 'API_CACHE_URL'], graph: '/graph/api', testRunner: true, digest: true };
  const notes = stepNotes(parts);
  assert.equal(notes.testRunner, testRunnerNote);
  assert.equal(notes.digest, specDigestNote);
  const text = stepContext(parts);
  const table = [
    'Your working directory is the root of the repository "api"; read a leading "api/" in a path as this directory.',
    'Other steps of this run work in the other repositories; change only this one, and read "previous" for what they did.',
    'the environment variables API_DB_URL, API_CACHE_URL are already set for your commands and point to it. Do not start or stop it yourself.',
    'A CodeGraph index of the workspace is at /graph/api: run `codegraph explore -p /graph/api "<symbols or question>"` to locate code before searching files.',
    testRunnerNote.trim(), specDigestNote.trim()
  ];
  for (const sentence of table) assert.equal(text.split(sentence).length - 1, 1, sentence);
  assert.ok(!text.startsWith(' ') && !text.endsWith(' '));
  assert.ok(stepContext({ target: 'api' }).startsWith('Your working directory'));
  const blind = ' In this read-only sandbox "git status" and "git diff" fail';
  const withChanges = stepContext({ blind, measured: { files: 2, truncated: true } });
  assert.ok(withChanges.startsWith('In this read-only sandbox'));
  assert.match(withChanges, /"changes" holds the uncommitted changes of this worktree as measured with git; it is cut short, so read the changed files themselves as well\.$/);
  assert.doesNotMatch(stepContext({ blind, measured: { files: 0 } }), /"changes" holds/);
  assert.equal(readOnlyGitNote(claudeProfile), '');
});

test('C1 check 3: the prompt keys are in the order of the design, with the step-specific ones last', () => {
  const { inStableOrder, stableKeys } = require('../dist/squad-prompts.js');
  const design = ['request', 'repository', 'other_repositories', 'context', 'allowed_commands', 'test_runner', 'commit_convention', 'environment_variables', 'memory', 'artifacts',
    'spec_digest', 'previous', 'changed_files', 'changes', 'task', 'taken_over', 'checks_failed', 'note', 'your_question', 'answer', 'merge'];
  assert.deepEqual([...stableKeys], design);
  const shuffled = Object.fromEntries([...design].reverse().map(key => [key, key === 'memory' ? ['m'] : `value of ${key}`]));
  assert.deepEqual(Object.keys(inStableOrder(shuffled)), design);
  assert.equal(inStableOrder(shuffled).memory[0], 'm');
  // A key that is absent stays absent, and an unknown one is kept, after the known ones.
  const partial = inStableOrder({ task: 't', extra: 'e', request: 'r', context: undefined });
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(partial))), ['request', 'task', 'extra']);
});

test('C1 check 5: supportsFlag is true only when the help lists the flag, asks once per executable, and is false when the help fails', async () => {
  const { supportsFlag } = require('../dist/squad-worker.js');
  const asked = [];
  const help = text => async executable => { asked.push(executable); if (text instanceof Error) throw text; return text; };
  const listed = `Options:\n  -p, --print  Print\n      ${stableFlag}  Move dynamic sections\n  --verbose  Verbose\n`;
  assert.equal(await supportsFlag('/bin/claude-listed', stableFlag, help(listed)), true);
  assert.equal(await supportsFlag('/bin/claude-listed', stableFlag, help('never asked again')), true, 'the answer is kept');
  assert.equal(await supportsFlag('/bin/claude-listed', '--verbose', help('never asked again')), true, 'one ask per executable, for every flag');
  assert.deepEqual(asked, ['/bin/claude-listed']);
  assert.equal(await supportsFlag('/bin/claude-plain', stableFlag, help('Options:\n  -p, --print  Print\n')), false);
  assert.equal(await supportsFlag('/bin/claude-prefix', stableFlag, help(`  ${stableFlag}-more  Another flag\n  --not${stableFlag}\n`)), false, 'a longer name is another flag');
  assert.equal(await supportsFlag('/bin/claude-fails', stableFlag, help(new Error('spawn ENOENT'))), false);
  assert.equal(await supportsFlag('/bin/claude-empty', stableFlag, help('')), false);
  // The real ask: `<executable> --help`, with a short timeout, and false for a program that is not there.
  assert.equal(await supportsFlag(process.execPath, '--check'), true);
  assert.equal(await supportsFlag(process.execPath, '--exclude-dynamic-system-prompt-sections-nope'), false);
  assert.equal(await supportsFlag(require('node:path').join(__dirname, 'no-such-claude-executable'), stableFlag), false);
});

test('C1 check 5: workerArguments adds the flag only for prompt+flag and a true answer', () => {
  const base = { role: 'Implement', mode: 'work', prompt: 'p', system: 's', settings: { ...settings, effort: 'high' } };
  const files = { system: '/tmp/x/system.md' };
  const has = (request, supported) => workerArguments(request, files, supported).includes(stableFlag);
  assert.equal(has({ ...base, stablePrompt: 'prompt+flag' }, [stableFlag]), true);
  assert.equal(has({ ...base, stablePrompt: 'prompt+flag' }, []), false, 'no true answer, no flag');
  assert.equal(has({ ...base, stablePrompt: 'prompt+flag' }), false, 'no answer asked, no flag');
  assert.equal(has({ ...base, stablePrompt: 'prompt' }, [stableFlag]), false);
  assert.equal(has({ ...base, stablePrompt: 'off' }, [stableFlag]), false);
  assert.equal(has(base, [stableFlag]), false);
  const args = workerArguments({ ...base, stablePrompt: 'prompt+flag' }, files, [stableFlag]);
  assert.equal(args.filter(arg => arg === stableFlag).length, 1);
  assert.deepEqual(workerArguments({ ...base, stablePrompt: 'prompt' }, files, [stableFlag]), workerArguments(base, files), 'every other argument is as before');
  assert.deepEqual(args.filter(arg => arg !== stableFlag), workerArguments(base, files));
});

test('C1: runClaude asks the CLI about the flag once per run and adds it only when the answer is true', async () => {
  const run = async (stablePrompt, answer) => {
    const asked = [];
    const finished = fakeSpawn(child => {
      child.stdout.end(result({ structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] } }));
      child.emit('close', 0);
    });
    const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Tests', mode: 'work', prompt: 'p', system: 's', settings, stablePrompt };
    await runClaude(request, finished.spawn, undefined, async (executable, flag) => { asked.push([executable, flag]); return answer; });
    return { args: finished.calls[0].args, asked };
  };
  const on = await run('prompt+flag', true);
  assert.ok(on.args.includes(stableFlag));
  assert.deepEqual(on.asked, [['/bin/claude', stableFlag]]);
  assert.ok(!(await run('prompt+flag', false)).args.includes(stableFlag));
  const prompt = await run('prompt', true);
  assert.ok(!prompt.args.includes(stableFlag));
  assert.deepEqual(prompt.asked, [], 'nothing is asked below prompt+flag');
  assert.deepEqual((await run(undefined, true)).asked, []);
});

test('C1 review 1: supportsFlag answers false within its bound when the help never ends, and ends the help', async () => {
  const { supportsFlag, flagAnswer } = require('../dist/squad-worker.js');
  let signal;
  const hanging = (executable, given) => { signal = given; return new Promise(() => {}); };
  const started = Date.now();
  assert.equal(await supportsFlag('/bin/claude-hangs', stableFlag, hanging, { timeoutMs: 50 }), false);
  assert.ok(Date.now() - started < 2_000, 'the bound is kept, whatever the pipes do');
  assert.equal(signal.aborted, true, 'the help is asked to end');
  assert.equal(await flagAnswer('/bin/claude-hangs-2', stableFlag, hanging, { timeoutMs: 20 }), undefined, 'a timeout is "could not tell", not "no"');
});

test('C1 review 2: only an answer is kept; a failure is retried at most once a minute', async () => {
  const { supportsFlag, flagAnswer } = require('../dist/squad-worker.js');
  const listed = `  ${stableFlag}  Move\n`;
  let time = 1_000_000, mode = 'fail';
  const asked = [];
  const help = async executable => { asked.push(executable); if (mode === 'fail') throw new Error('boom'); return mode === 'listed' ? listed : 'Options:\n  --verbose\n'; };
  const limits = () => ({ now: () => time });
  assert.equal(await flagAnswer('/bin/claude-retry', stableFlag, help, limits()), undefined);
  mode = 'listed';
  time += 59_000;
  assert.equal(await flagAnswer('/bin/claude-retry', stableFlag, help, limits()), undefined, 'not asked again within the minute');
  assert.equal(asked.length, 1);
  time += 2_000;
  assert.equal(await flagAnswer('/bin/claude-retry', stableFlag, help, limits()), true, 'asked again after the minute');
  assert.equal(asked.length, 2);
  mode = 'fail';
  time += 10 * 60_000;
  assert.equal(await supportsFlag('/bin/claude-retry', stableFlag, help, limits()), true, 'a success is kept');
  assert.equal(asked.length, 2);
  // A help that lists no such flag is an answer too: false, and kept.
  mode = 'plain';
  assert.equal(await flagAnswer('/bin/claude-plain-kept', stableFlag, help, limits()), false);
  mode = 'fail';
  time += 10 * 60_000;
  assert.equal(await flagAnswer('/bin/claude-plain-kept', stableFlag, help, limits()), false);
});

test('C1 review 2: a prompt+flag run whose check could not tell says so once through onNotice, and adds no flag', async () => {
  const run = async (stablePrompt, answer) => {
    const notes = [];
    const finished = fakeSpawn(child => {
      child.stdout.end(result({ structured_output: { status: 'done', summary: 'ok', files_changed: [], tests: '', memory: [] } }));
      child.emit('close', 0);
    });
    const request = { executable: '/bin/claude', profile, cwd: '/repo/wt', role: 'Tests', mode: 'work', prompt: 'p', system: 's', settings, stablePrompt, onNotice: text => notes.push(text) };
    await runClaude(request, finished.spawn, undefined, async () => answer);
    return { args: finished.calls[0].args, notes };
  };
  const unknown = await run('prompt+flag', undefined);
  assert.ok(!unknown.args.includes(stableFlag));
  assert.equal(unknown.notes.length, 1);
  assert.match(unknown.notes[0], /--exclude-dynamic-system-prompt-sections/);
  assert.deepEqual((await run('prompt+flag', false)).notes, [], 'a CLI without the flag is not a failure');
  assert.deepEqual((await run('prompt+flag', true)).notes, []);
  assert.deepEqual((await run('prompt', undefined)).notes, []);
});
