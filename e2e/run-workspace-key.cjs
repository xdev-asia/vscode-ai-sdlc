// `node e2e/run.cjs workspace-key`: one real VS Code window per case, opened on a folder or a .code-workspace file
// by the path as written on the command line. The key the extension computes (suite-workspace-key.cjs) must equal
// the key of the daemon's helper (src/workspace-key.ts) for the same path, except for a symlink, which must differ
// from its target. Cases that need Windows are skipped elsewhere; a symlink the machine will not create is reported.
// Takes about 15 s per case once VS Code is downloaded. XDEV_E2E_CASES=a,b runs the cases whose name contains one of them.
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, sep } = require('node:path');
const { runTests } = require('@vscode/test-electron');

exports.main = async root => {
  const { daemonWorkspaceIdentity, daemonWorkspaceKey } = require(join(root, 'dist', 'workspace-key.js'));
  const windows = process.platform === 'win32';
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'xdev-e2e-key-')));
  const userData = join(work, 'user-data');
  for (const directory of [join(userData, 'User'), join(work, 'extensions')]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(userData, 'User', 'settings.json'), JSON.stringify({
    'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
    'extensions.autoUpdate': false, 'extensions.autoCheckUpdates': false, 'workbench.startupEditor': 'none'
  }));
  const folder = (...parts) => { const path = join(work, ...parts); mkdirSync(path, { recursive: true }); return path; };

  // Each case: the path given to VS Code (and to the helper), and what the keys must do.
  const cases = [];
  cases.push({ name: 'plain folder (control)', open: folder('project'), expect: 'equal' });
  if (windows) {
    const drive = folder('drive');
    cases.push({ name: 'drive letter upper case, opened as C:\\...', open: drive[0].toUpperCase() + drive.slice(1), expect: 'equal' });
    cases.push({ name: 'drive letter lower case, opened as c:\\...', open: drive[0].toLowerCase() + drive.slice(1), expect: 'equal' });
  }
  cases.push({ name: 'trailing separator', open: folder('trailing') + sep, expect: 'equal' });
  cases.push({ name: 'spaces and non-ASCII letters', open: folder('Dự án có dấu', 'thư mục é ü'), expect: 'equal' });
  const target = folder('target');
  const link = join(work, 'link');
  let linked = '';
  for (const type of windows ? ['dir', 'junction'] : ['dir']) {
    try { symlinkSync(target, link, type); linked = type === 'dir' ? 'symlink' : 'junction'; break; } catch (error) { linked = `none: ${error.code}`; }
  }
  if (linked.startsWith('none')) console.log(`SKIP  symlinked folder: the machine would not create a link (${linked}); on Windows, turn on Developer Mode.`);
  else cases.push({ name: `symlinked folder (${linked}), differs from its target`, open: link, expect: 'differ', target });
  const file = join(work, 'project.code-workspace');
  writeFileSync(file, JSON.stringify({ folders: [{ path: folder('ws-folder') }] }));
  cases.push({ name: '.code-workspace file', open: file, expect: 'equal' });

  const only = process.env.XDEV_E2E_CASES?.split(',');
  let failed = 0;
  for (const [index, item] of cases.entries()) {
    if (only && !only.some(name => item.name.includes(name))) continue;
    const out = join(work, `out-${index}.json`);
    try {
      await runTests({
        extensionDevelopmentPath: root, extensionTestsPath: join(__dirname, 'suite-workspace-key.cjs'),
        launchArgs: [item.open, `--user-data-dir=${userData}`, `--extensions-dir=${join(work, 'extensions')}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu'],
        extensionTestsEnv: { XDEV_E2E_ROOT: root, XDEV_E2E_OUT: out }
      });
      if (!existsSync(out)) throw new Error('the window reported nothing');
      const seen = JSON.parse(readFileSync(out, 'utf8'));
      const mine = daemonWorkspaceKey(item.open);
      const problems = [];
      if (seen.identity !== seen.portIdentity) problems.push(`workspaceIdentity ${seen.identity} differs from the host port ${seen.portIdentity}`);
      if (item.expect === 'equal' && seen.key !== mine) problems.push('the extension and the helper computed different keys');
      if (item.expect === 'differ') {
        if (seen.key !== mine) problems.push('the helper does not follow VS Code for the link path');
        if (seen.key === daemonWorkspaceKey(item.target)) problems.push('the link got the key of its target');
      }
      const verdict = item.expect === 'equal' ? (seen.key === mine ? 'equal' : 'DIFFERENT') : (seen.key === daemonWorkspaceKey(item.target) ? 'EQUAL to target' : 'differs from target');
      console.log(`${problems.length ? 'FAIL' : 'PASS'}  ${item.name}`);
      console.log(`      opened:    ${item.open}\n      extension: ${seen.identity}  key ${seen.key}\n      helper:    ${daemonWorkspaceIdentity(item.open)}  key ${mine}\n      folder:    ${seen.folderUri} (fsPath ${seen.folderFsPath}); workspaceFile ${seen.workspaceFile ?? '-'}\n      result:    ${verdict}`);
      for (const problem of problems) console.log(`      ! ${problem}`);
      if (problems.length) failed++;
    } catch (error) {
      failed++;
      console.log(`FAIL  ${item.name}\n      ${String(error?.message ?? error)}`);
    }
  }
  // VS Code's helper processes hold files for some seconds after a window closes.
  if (process.env.XDEV_E2E_KEEP) console.log(`Kept ${work}`);
  else for (let attempt = 1; attempt <= 30; attempt++) {
    try { rmSync(work, { recursive: true, force: true }); break; } catch { await new Promise(resolve => setTimeout(resolve, 1_000)); }
  }
  if (failed) throw new Error(`${failed} case(s) failed`);
};
