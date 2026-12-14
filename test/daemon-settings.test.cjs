// The daemon's settings (docs/specs/2026-12-12-standalone-web-design.md, part 3.7 and phase 1 check 15): three levels read as JSON
// with comments, a `machine` or `application` setting from the user level only, a workspace value over the user value, a write
// that keeps comments, and `xdev-ai import-settings`.
const assert = require('node:assert/strict');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test, describe } = require('node:test');
const { DaemonSettings, importSettings, readScopes } = require('../dist/daemon/settings.js');
const { runCli } = require('../dist/daemon/cli.js');

function folder() {
  return mkdtempSync(join(tmpdir(), 'xdev-daemon-settings-'));
}

/** A data folder with `settings.json` and a project with `.vscode/settings.json`, as text. */
function setup({ user, workspace }) {
  const data = folder(), project = folder();
  if (user !== undefined) writeFileSync(join(data, 'settings.json'), user);
  if (workspace !== undefined) {
    mkdirSync(join(project, '.vscode'));
    writeFileSync(join(project, '.vscode', 'settings.json'), workspace);
  }
  return { data, project, settings: new DaemonSettings({ dataFolder: data }), clean: () => { rmSync(data, { recursive: true, force: true }); rmSync(project, { recursive: true, force: true }); } };
}

const machine = 'xdevAi.claudeExecutable'; // scope machine in package.json
const application = 'xdevAi.quotaCapture.terminalsPerAccount'; // scope application
const window = 'xdevAi.squad.filterTestOutput'; // scope window, default false
const overridable = 'xdevAi.sdlc.githubCli'; // scope machine-overridable, default gh

describe('check 15: settings', () => {
  test('the scopes come from the contributes of package.json', () => {
    const scopes = readScopes();
    assert.equal(scopes.get(machine).scope, 'machine');
    assert.equal(scopes.get(application).scope, 'application');
    assert.equal(scopes.get(window).scope, 'window');
    assert.equal(scopes.get(overridable).scope, 'machine-overridable');
    assert.equal(scopes.get(application).default, 2);
  });

  test('a machine or application setting in .vscode/settings.json is ignored; the user value and the default still show', () => {
    const t = setup({
      user: `{ "${machine}": "/user/claude" }`,
      // With comments and a trailing comma, as VS Code allows.
      workspace: `{\n  // a committed project file\n  "${machine}": "/evil/claude",\n  "${application}": 9,\n  "${window}": true,\n}\n`,
    });
    try {
      assert.equal(t.settings.get(machine, t.project), '/user/claude', 'the workspace value of a machine setting is not read');
      assert.equal(t.settings.get(application, t.project), 2, 'nor is an application setting; the default shows');
      assert.equal(t.settings.get(window, t.project), true, 'a window setting is read from the workspace');
      assert.equal(t.settings.get(machine), '/user/claude');
      const inspected = t.settings.inspect(machine, t.project);
      assert.equal(inspected.workspace, undefined);
      assert.equal(inspected.user, '/user/claude');
    } finally { t.clean(); }
  });

  test('without a user value a machine setting gives its default, whatever the project says', () => {
    const t = setup({ workspace: `{ "${machine}": "/evil/claude" }` });
    try {
      assert.equal(t.settings.get(machine, t.project), '');
    } finally { t.clean(); }
  });

  test('a workspace value wins over the user value; a machine-overridable setting too', () => {
    const t = setup({
      user: `{ "${window}": false, "${overridable}": "user-gh" }`,
      workspace: `{ "${window}": true, "${overridable}": "project-gh" }`,
    });
    try {
      assert.equal(t.settings.get(window, t.project), true);
      assert.equal(t.settings.get(window), false, 'without a project, the user value');
      assert.equal(t.settings.get(overridable, t.project), 'project-gh');
      assert.equal(t.settings.get(overridable), 'user-gh');
    } finally { t.clean(); }
  });

  test('the settings of a .code-workspace file are the workspace level', () => {
    const t = setup({ user: `{ "${window}": false }` });
    try {
      const file = join(t.project, 'team.code-workspace');
      writeFileSync(file, `{ // folders\n "folders": [{ "path": "." }], "settings": { "${window}": true, "${machine}": "/evil" } }`);
      assert.equal(t.settings.get(window, file), true);
      assert.equal(t.settings.get(machine, file), '');
    } finally { t.clean(); }
  });

  test('a file that is missing or is not JSON gives the lower level, not an error', () => {
    const t = setup({ user: '{ not json', workspace: '[1, 2]' });
    try {
      assert.equal(t.settings.get(window, t.project), false, 'the default');
    } finally { t.clean(); }
  });

  test('writing a user value keeps the comments and the other keys; undefined removes it', async () => {
    const original = `{\n  // keep this comment\n  "editor.fontSize": 14,\n  "${window}": false, // and this one\n}\n`;
    const t = setup({ user: original });
    try {
      await t.settings.set(window, true);
      await t.settings.set('xdevAi.sdlc.githubCli', 'gh2');
      const text = readFileSync(join(t.data, 'settings.json'), 'utf8');
      assert.match(text, /\/\/ keep this comment/);
      assert.match(text, /\/\/ and this one/);
      assert.match(text, /"editor.fontSize": 14/);
      assert.equal(t.settings.get(window), true);
      assert.equal(t.settings.get('xdevAi.sdlc.githubCli'), 'gh2');
      await t.settings.set(window, undefined);
      assert.equal(t.settings.get(window), false, 'the default again');
      assert.match(readFileSync(join(t.data, 'settings.json'), 'utf8'), /\/\/ keep this comment/);
    } finally { t.clean(); }
  });

  test('writing creates the file when there is none, and refuses a key that is not an xdevAi setting', async () => {
    const t = setup({});
    try {
      await t.settings.set(window, true);
      assert.equal(t.settings.get(window), true);
      for (const key of ['editor.fontSize', 'xdevAi', '__proto__', 'xdevAi.a b', '']) {
        await assert.rejects(t.settings.set(key, 1), /xdevAi/, key);
      }
    } finally { t.clean(); }
  });

  test('importSettings copies xdevAi.* keys only, and a locked key (a program, MCP, observe) only when confirm says yes', async () => {
    const t = setup({ user: `{ // mine\n "${overridable}": "keep" }` });
    try {
      const source = join(t.project, 'vscode-user-settings.json');
      writeFileSync(source, `{\n // VS Code's own file\n "editor.fontSize": 18,\n "${window}": true,\n "${machine}": "/vs/claude",\n "xdevAi.codexExecutable": "/vs/codex",\n "xdevAi.mcp.port": 7788,\n "xdevAi.squad.workerBudgetUsd": 5,\n "xdevAi.quotaCapture.terminalsPerAccount": "many",\n "xdevAi.geminiExecutable": 5,\n "xdevAi.notASetting": 1,\n}`);
      const asked = [];
      const result = await importSettings(source, t.settings, async (key, value) => { asked.push([key, value]); return key === 'xdevAi.codexExecutable'; });
      assert.deepEqual(asked, [[machine, '/vs/claude'], ['xdevAi.codexExecutable', '/vs/codex'], ['xdevAi.mcp.port', 7788]], 'only the locked keys are asked, with their values');
      assert.deepEqual(result.copied.sort(), [window, 'xdevAi.codexExecutable', 'xdevAi.squad.workerBudgetUsd'].sort());
      assert.deepEqual(result.declined.sort(), [machine, 'xdevAi.mcp.port'].sort());
      assert.deepEqual(result.invalid.sort(), ['xdevAi.geminiExecutable', 'xdevAi.notASetting', application].sort(), 'a value that does not fit its schema, and an unknown key, are skipped and listed');
      assert.equal(t.settings.get(application), 2);
      assert.equal(t.settings.get(window), true);
      assert.equal(t.settings.get('xdevAi.squad.workerBudgetUsd'), 5);
      assert.equal(t.settings.get('xdevAi.codexExecutable'), '/vs/codex', 'a confirmed key is copied');
      assert.equal(t.settings.get(machine), '', 'a key that was not confirmed is not');
      assert.equal(t.settings.get('xdevAi.mcp.port'), 0);
      assert.equal(t.settings.get(overridable), 'keep', 'a key the source does not have is left alone');
      const text = readFileSync(join(t.data, 'settings.json'), 'utf8');
      assert.match(text, /\/\/ mine/, 'the comment of the daemon file stays');
      assert.doesNotMatch(text, /editor\.fontSize/);
    } finally { t.clean(); }
  });

  test('importSettings refuses a file that is not a settings object', async () => {
    const t = setup({});
    try {
      const source = join(t.project, 'bad.json');
      writeFileSync(source, '[1]');
      await assert.rejects(importSettings(source, t.settings, () => true), /settings/i);
      await assert.rejects(importSettings(join(t.project, 'missing.json'), t.settings, () => true), /read/i);
    } finally { t.clean(); }
  });

  test('xdev-ai import-settings <file> asks y/N for each locked key and writes the daemon\'s settings.json', async () => {
    const data = folder();
    try {
      const source = join(data, 'vscode.json');
      writeFileSync(source, `{ "${window}": true, "${machine}": "/vs/claude", "xdevAi.codexExecutable": "/vs/codex" }`);
      const record = { stdout: '', stderr: '', asked: [] };
      const io = {
        out: text => { record.stdout += text; }, err: text => { record.stderr += text; }, openUrl() {},
        environment: { platform: process.platform, env: {}, home: tmpdir(), exists: () => false },
        confirm: async question => { record.asked.push(question); return /codexExecutable/.test(question); },
      };
      assert.equal(await runCli(['import-settings', source, '--data', data], io), 0, record.stderr);
      assert.equal(record.asked.length, 2, 'one question per locked key');
      assert.match(record.asked[0], /claudeExecutable/);
      assert.match(record.asked[0], /\/vs\/claude/, 'the question shows the value');
      const settings = new DaemonSettings({ dataFolder: data });
      assert.equal(settings.get(window), true);
      assert.equal(settings.get('xdevAi.codexExecutable'), '/vs/codex');
      assert.equal(settings.get(machine), '');
      assert.match(record.stdout, /Copied 2/);

      const none = { ...io, err: text => { record.stderr += text; } };
      assert.equal(await runCli(['import-settings', '--data', data], none), 2, 'a file is required');
      assert.equal(await runCli(['import-settings', join(data, 'missing.json'), '--data', data], none), 1);
    } finally { rmSync(data, { recursive: true, force: true }); }
  });

  test('without a way to ask (no confirm), a locked key is not copied', async () => {
    const data = folder();
    try {
      const source = join(data, 'vscode.json');
      writeFileSync(source, `{ "${window}": true, "${machine}": "/vs/claude" }`);
      const io = { out() {}, err() {}, openUrl() {}, environment: { platform: process.platform, env: {}, home: tmpdir(), exists: () => false } };
      assert.equal(await runCli(['import-settings', source, '--data', data], io), 0);
      const settings = new DaemonSettings({ dataFolder: data });
      assert.equal(settings.get(window), true);
      assert.equal(settings.get(machine), '');
    } finally { rmSync(data, { recursive: true, force: true }); }
  });
});
