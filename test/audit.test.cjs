// What a VS Code window writes to the audit log of the computer, and what of it may be sent for its project.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { AuditLog, windowAudit } = require('../dist/audit.js');

const uri = (fsPath, scheme = 'file') => ({ scheme, fsPath });

test('a window names its project in what it writes, and only that may be sent for it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xdev-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new AuditLog(join(dir, 'audit.jsonl'));
  const shop = windowAudit(log, { workspaceFolders: [{ uri: uri('/srv/shop') }, { uri: uri('/srv/lib') }] });
  const bank = windowAudit(log, { workspaceFile: uri('/srv/bank.code-workspace'), workspaceFolders: [{ uri: uri('/srv/shop') }] });
  // A workspace that is not saved yet is a file of VS Code: the window is its first folder.
  const draft = windowAudit(log, { workspaceFile: uri('/tmp/1', 'untitled'), workspaceFolders: [{ uri: uri('/srv/draft') }] });
  const empty = windowAudit(log, {});

  await log.record('user', 'before_projects', true);
  await shop.audit.record('user', 'in_shop', true);
  await shop.sent.record('team', 'sent_by_shop', true);
  await bank.audit.record('mcp', 'in_bank', false, undefined, new Error('Branch bank/merger is taken'));
  await draft.audit.record('user', 'in_draft', true);
  await empty.audit.record('user', 'in_no_project', true);

  assert.deepEqual((await log.read(20)).map(({ action, project }) => [action, project]), [
    ['before_projects', undefined], ['in_shop', '/srv/shop'], ['sent_by_shop', '/srv/shop'], ['in_bank', '/srv/bank.code-workspace'], ['in_draft', '/srv/draft'], ['in_no_project', undefined]
  ]);
  const sent = async one => (await one.sent.read(20)).map(({ action }) => action);
  assert.deepEqual([await sent(shop), await sent(bank), await sent(draft), await sent(empty)], [['in_shop', 'sent_by_shop'], ['in_bank'], ['in_draft'], []]);
});
