// A Squad of a git project in a daemon, driven from a page as a person does, with a stand-in for Claude Code: for the tests of whole flows.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { chmodSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { open, until } = require('./daemon-page.cjs');

/**
 * Answers with the shape the run asks for: Lead's plan (`tasks`), a verdict that passes, or a worker's report. A brief with "Write FILE" writes
 * that file; one with "Wait for PATH" ends once that path exists. A stage of a workflow gets a document of one requirement, with a
 * question when it is asked for questions (product owner mode); with "Design waits for PATH" in the brief of the workflow, the design
 * comes once that path exists. In `asks`, 'design' and 'plan' are what Lead has a question about the first time. Each request is a line of
 * requests.jsonl beside the script.
 */
const standIn = (tasks, asks) => `
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const asksNow = what => { const once = join(__dirname, what + '-asked'); if (!${JSON.stringify(asks)}.includes(what) || existsSync(once)) return false; writeFileSync(once, ''); return true; };
if (process.argv.includes('--help')) { console.log('Usage: claude'); process.exit(0); }
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', async () => {
  const schema = process.argv[process.argv.indexOf('--json-schema') + 1] ?? '';
  const request = JSON.parse(input), task = String(request.task ?? '');
  appendFileSync(join(__dirname, 'requests.jsonl'), JSON.stringify(request) + '\\n');
  let output;
  if (schema.includes('"tasks"')) output = asksNow('plan') ? { reply: 'Which port?', tasks: [] } : { reply: 'The tasks.', tasks: ${JSON.stringify(tasks)} };
  else if (schema.includes('"verdict"')) output = { verdict: 'pass', reason: 'It is what was asked.' };
  else {
    const wait = /Wait for (\\S+)/.exec(task)?.[1] ?? (/technical design/.test(request.instruction) ? /Design waits for (\\S+)/.exec(request.brief)?.[1] : undefined);
    const questions = /At most five questions/.test(request.instruction) ? '\\n\\nQ-1: Which colour?\\nRecommended: blue' : '';
    while (wait && !existsSync(wait)) await new Promise(resolve => setTimeout(resolve, 20));
    const file = /Write (\\S+\\.md)/.exec(task)?.[1];
    if (file) writeFileSync(file, 'new\\n');
    const blocked = /technical design/.test(request.instruction) && asksNow('design');
    output = { ...(blocked ? { question: 'Which table?' } : {}), status: blocked ? 'blocked' : 'done', summary: file ? 'Wrote ' + file + '.' : 'It is fine.', files_changed: file ? [file] : [], tests: '', memory: [],
      ...(request.instruction ? { artifacts: [{ name: 'Draft', kind: 'markdown', content: '# Draft\\n- REQ-1: NEW.md is there' + questions }] } : {}) };
  }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, num_turns: 1, session_id: 's-' + process.pid, structured_output: output }));
});
`;

function writeCli(folder, tasks, asks = []) {
  const script = join(folder, 'claude-stand-in.cjs');
  writeFileSync(script, standIn(tasks, asks));
  const windows = process.platform === 'win32';
  const file = join(folder, windows ? 'claude.cmd' : 'claude');
  writeFileSync(file, windows ? `@"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  if (!windows) chmodSync(file, 0o755);
  return file;
}

/** The project `shop` with one commit on main, an account in every seat's reach, and `visit()` for a page that shows its Squad. */
async function openFlow(t, { tasks = [{ role: 'Implement', brief: 'Write NEW.md' }, { role: 'Review', brief: 'Look at the change' }], files = {}, settings = {}, asks = [] } = {}) {
  const daemon = await open(t);
  const { api, page, project, folder } = daemon;
  const path = await project('shop');
  const git = (...args) => execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet', '--initial-branch=main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false']]) git('config', key, value);
  for (const [name, text] of Object.entries({ 'README.md': '# Shop\n', ...files })) writeFileSync(join(path, name), text);
  git('add', '.'); git('commit', '--quiet', '-m', 'start');
  const bin = folder('bin');
  /** What Claude Code was asked, in order. */
  const requests = () => readFileSync(join(bin, 'requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const values = { 'xdevAi.claudeExecutable': writeCli(bin, tasks, asks), 'xdevAi.squad.codegraph': false, 'xdevAi.squad.baseBranch': 'main', ...settings };
  for (const [key, value] of Object.entries(values)) await api('/api/settings/set', { key, value, level: 'user' });
  await api('/api/accounts/add', { provider: 'claude', name: 'One' });

  const visit = async () => {
    const tab = await page();
    const say = message => tab.send({ channel: 'view:squad', type: 'message', project: path, message });
    /** What the frame was told last. */
    const state = () => tab.got.findLast(({ channel, message }) => channel === 'view:squad' && message?.type === 'state')?.message;
    /** The errors the frame was given; none is expected, so a wait ends at once with the reason. */
    const refused = () => tab.got.filter(({ message }) => message?.error).map(({ message }) => message.error).slice(expected);
    let expected = 0;
    /** The one refusal a test does expect. */
    const refusal = async pattern => {
      assert.match(await until(() => refused()[0], String(pattern), 30_000), pattern);
      expected++;
    };
    const settled = action => until(() => { assert.deepEqual(refused(), []); return tab.got.findLast(({ message }) => message?.type === 'chatSettled' && message.action === action)?.message; }, `the answer to ${action}`, 30_000);
    /** Answers the dialog whose title fits with its first button. */
    const yes = async title => {
      const request = await until(() => { assert.deepEqual(refused(), []); return tab.got.find(({ channel, type, payload }) => channel === 'ui' && type === 'request' && payload?.modal && title.test(payload.text)); }, String(title), 30_000);
      tab.send({ channel: 'ui', type: 'answer', id: request.id, value: request.payload.buttons[0] });
      return request;
    };
    /** Picks the item of the open list whose label fits. */
    const choose = async label => {
      const request = await until(() => { assert.deepEqual(refused(), []); return tab.got.find(({ channel, type, kind, payload }) => channel === 'ui' && type === 'request' && kind === 'pick' && payload.items.some(item => label.test(item.label))); }, String(label), 30_000);
      tab.send({ channel: 'ui', type: 'answer', id: request.id, value: request.payload.items.findIndex(item => label.test(item.label)) });
      return request;
    };
    const run = () => state()?.teamChat.runs[0];
    /** Starts the step `index` of the run once nothing else works. */
    const start = async index => {
      await until(() => run().steps[index].status === 'pending' && !state().teamChat.busyRuns.length && !state().teamChat.busy, `step ${index} to wait`, 30_000);
      say({ type: 'squadChat', action: 'stepRun', id: run().id });
    };
    tab.send({ channel: 'view:squad', type: 'visible', project: path, visible: true });
    say({ type: 'ready' });
    await until(state, 'the state');
    return { tab, say, state, refused, refusal, settled, yes, choose, run, start };
  };
  /** Gives every role the account and sends a request: the plan Lead makes of it. */
  const requested = async ({ say, state }) => {
    const account = await until(() => state().accounts[0]?.id, 'the account');
    say({ type: 'assignAll', account });
    await until(() => state().seats.Implement?.account === account, 'the seats');
    say({ type: 'squadChat', action: 'send', text: 'Add a page about new things' });
    return until(() => state().teamChat.plan, 'the plan of Lead', 30_000);
  };
  const approved = async ({ say, yes, run, refused }, plan) => {
    say({ type: 'squadChat', action: 'approve', id: plan.id, approver: 'human' });
    await yes(/^Approve this plan of \d+ tasks?\?$/);
    await until(() => { assert.deepEqual(refused(), []); return run(); }, 'the run', 30_000);
    return plan;
  };
  const planned = async page => approved(page, await requested(page));
  return { ...daemon, path, git, requests, visit, requested, approved, planned };
}

module.exports = { openFlow, until, writeCli };
