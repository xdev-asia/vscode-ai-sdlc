// Runs inside the extension host of one VS Code window (`node e2e/run.cjs workspace-key` starts one window per case).
// It writes what the extension computes for the folder or .code-workspace file the window was opened on, through
// the extension's own code: `workspaceIdentity` (squad-settings.ts, which squad-view.ts hashes with `workspaceKey`)
// and the HostWorkspace port of host-vscode.ts. The runner compares the result with the daemon's key.
const vscode = require('vscode');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('./steps.cjs');

exports.run = async () => {
  const root = process.env.XDEV_E2E_ROOT;
  const { workspaceIdentity } = require(join(root, 'dist', 'squad-settings.js'));
  const { workspaceKey } = require(join(root, 'dist', 'squad-state.js'));
  const { createVscodeHost } = require(join(root, 'dist', 'host-vscode.js'));
  await until(() => vscode.workspace.workspaceFolders?.length, 30_000, 'The window opening its folder');
  const identity = workspaceIdentity();
  const portIdentity = createVscodeHost({}).workspace.identity();
  writeFileSync(process.env.XDEV_E2E_OUT, JSON.stringify({
    identity, portIdentity, key: identity ? workspaceKey(identity) : undefined,
    workspaceFile: vscode.workspace.workspaceFile?.toString(),
    folderFsPath: vscode.workspace.workspaceFolders[0].uri.fsPath,
    folderUri: vscode.workspace.workspaceFolders[0].uri.toString()
  }, null, 2));
};
