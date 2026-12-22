# Standalone daemon, phase 2 (Squad and MCP): the code plan

Status: approved by the reviewer on 2026-12-22, with the recommended answer to each open question, as step W1 of `docs/specs/2026-12-22-standalone-server-design.md`. Built on branch `feat/w1-squad-in-daemon`; what differs from this text is in part 13.

Source of truth: `docs/specs/2026-12-12-standalone-web-design.md` (called **the design** below): parts 2.2, 3.2, 3.3, 3.4, 3.7, 3.8, 3.9, 3.10, and part 5, "Phase 2: Squad and MCP". This plan says how to build that phase: first 0b (the ports of the Squad and MCP files), then 2A (the daemon's per-project core), 2B (the views in frames), and 2C (checks 2.1 to 2.9).

Read from: branch `xdev/squad/8e64d687` at b66ba84 (main plus two spec commits). Line numbers are of that tree. A claim marked **[Unverified]** was not read, run, or measured here. One marked **[Inference]** follows from what was read but was not tried. Everything else was read in the file and line cited.

## 0. What changed since the design was written

The design's table 2.2 was measured on 98a3562. The files have grown since. The plan uses the numbers counted on this branch:

| File | Design 2.2 | Now | How counted |
| --- | --- | --- | --- |
| `src/squad-view.ts` | 1,931 lines | 2,244 lines | line count |
| `src/squad-messages.ts` | 420 lines, 85 `case` labels | 475 lines, 88 `case` labels | line count; `case '` count |
| `src/squad-settings.ts` | 362 lines, 33 exported functions | 543 lines, 49 exported functions and 1 exported interface (`DeployTarget`, `:276`) | line count; `^export (async )?function` count |
| `src/mcp.ts` | 605 lines | 643 lines | line count |
| `src/squad-host.ts` | 136 lines | 157 lines | line count |
| `src/mcp-shared.ts` | not in 2.2 | 390 lines | line count |

Three facts the design does not state, and that shape this plan:

1. **Phase-3 files load `vscode` under phase-2 files.** `squad-settings.ts:23` imports `commandStates` from `command-agreement-command.ts`; `squad-host.ts:15-16` imports `folderFingerprint`, `workspaceKnowledge` from `knowledge-command.ts` and `commandList`, `serviceCommands` from `command-agreement-command.ts`; `squad-view.ts:38` imports `knowledgeLine` from `knowledge-command.ts`. Both files are on the allowlist for phase 3 (`test/vscode-allowlist.test.cjs:27-28`) and import `vscode` at the top. Check 0a.3 (`test/vscode-allowlist.test.cjs:67-93`) loads every module that is not on the list with `require('vscode')` made to throw, so `squad-settings.ts` and `squad-host.ts` cannot leave the list while they import those two files. The read parts must move out first (0b-2).
2. **Module-level singletons.** `mcp-control.ts:68` keeps one `current` McpControl for the process (`mcpControl()`, `setMcpControl()`, `onMcpChanged()`); `command-agreement-command.ts:32-34` keeps `state`, `secrets`, `keyLoad`; `knowledge-command.ts:46-48` keeps `state`, `cached`, `behind`. In a VS Code window there is one workspace, so one of each is right. The daemon serves several projects in one process (design 3.8), so each must become per project. `squad-messages.ts:57` and `squad-view.ts:1664` read the global `mcpControl()`.
3. **The MCP tool groups get `vscode` through the context.** `mcp-shared.ts:193-196` takes `vscode: typeof import('vscode')` and passes it on; `mcp-workflow.ts:15`, `:112` (a modal `showWarningMessage`) and `mcp-squad-approve.ts:31`, `:34`, `:54`, `:66` (`getConfiguration('xdevAi.squad').get('approveAllKinds')`) use it. These two files are not on the allowlist because they never import `vscode`; they still need the change.

Tests that drive these files with a stub `vscode` module: 24 files reference `registerXdevMcp`, `registerSquad`, `dist/mcp`, or `dist/squad-view` (among them `test/mcp.test.cjs`, `test/mcp-squad.test.cjs`, `test/mcp-squad-approve.test.cjs`, `test/mcp-settings-scope.test.cjs`, `test/mcp-setup-folders.test.cjs`, `test/squad-view.test.cjs`, `test/squad-preflight-view.test.cjs`, `test/memory-folder*.test.cjs`, and 14 `test/squad-*.test.cjs`). They must stay green after every step (part 8).

## 1. Decision: the `executeCommand` calls

### 1.1 Rule

- A call that moves the person to another part of the host (settings, audit log, accounts, a folder) or into another xDev feature (open a terminal, check usage, knowledge) becomes a method of a **new port `HostCommands`** with typed methods. No method takes a VS Code command id, so the core never names one.
- A call that only the Squad view itself can answer (focus its own view, its own MCP menu) becomes a method of the **view** (`MessageView` or the new `SquadSurface`, part 5).
- A call into the module that registered the command becomes a direct call.
- A call that means nothing outside VS Code is **dropped in the daemon**: the daemon adapter refuses it with a reason, and the page hides the button.

### 1.2 The new port

In `src/host.ts`:

```ts
/** Moves the person to another part of the host, or into another xDev feature. Each host answers in its own way. */
export interface HostCommands {
  /** VS Code: `workbench.action.openSettings` with the query; `file: 'workspace'` opens `workbench.action.openWorkspaceSettingsFile`.
   *  Daemon: the shell opens the Settings page, filtered by `query`, or the project's settings file read-only. */
  openSettings(target: { query: string } | { file: 'workspace' }): PromiseLike<void>;
  /** VS Code: `xdevAi.showAuditLog`. Daemon: the Audit page (phase 3); until then refused with its reason. */
  showAuditLog(): PromiseLike<void>;
  /** VS Code: `vscode.openFolder` with `forceNewWindow`. Daemon: runs `xdevAi.web.editorCommand` with the path; refused when unset. */
  openFolder(path: string): PromiseLike<void>;
  /** VS Code: `xdevAi.addAiAccount`. Daemon: the shell opens the Accounts page. */
  addAccount(): PromiseLike<void>;
  /** VS Code: `xdevAi.openTerminal` (with the profile id when given). Daemon: `DaemonAccounts.open` (src/daemon/accounts.ts:123). */
  openTerminal(profileId?: string): PromiseLike<void>;
  /** VS Code: `xdevAi.checkUsage`. Daemon: the quota refresh of the Accounts page for that account. */
  checkUsage(profileId: string): PromiseLike<void>;
  /** VS Code: `xdevAi.knowledge.update` / `xdevAi.knowledge.choose`. Daemon: refused until phase 3 ports knowledge-command.ts. */
  knowledge(action: 'update' | 'choose'): PromiseLike<void>;
  /** VS Code only: opens Chat: Open Customizations. Absent in the daemon. */
  nativeCustomizations?(page: 'tools' | 'skills'): PromiseLike<boolean>;
}
```

`Host` gets `readonly commands: HostCommands`. The design's table 3.2 lists no such port: open question 1.

### 1.3 `src/squad-messages.ts`: the 10 calls

| Line | Command id | Purpose | Decision |
| --- | --- | --- | --- |
| `:65` | `xdevAi.rotateMcpToken` | MCP tab, Rotate token | Direct call: new `McpControl.rotateToken()` (in `mcp-control.ts:37`), which asks with `host.ui.notify('warning', …, { modal: true })` as `mcp.ts:541-543` does today |
| `:66` | `xdevAi.showAuditLog` | MCP tab, Audit log | `host.commands.showAuditLog()` |
| `:73` | `workbench.action.openWorkspaceSettingsFile` | Project tab, Edit settings | `host.commands.openSettings({ file: 'workspace' })` |
| `:144` | `vscode.openFolder` (with `Uri.file(tree.path)`, `forceNewWindow`) | Chat, open a run's worktree | `host.commands.openFolder(tree.path)` |
| `:209` | `workbench.action.openSettings`, `'xdevAi.squad'` | Chat, Settings | `host.commands.openSettings({ query: 'xdevAi.squad' })` |
| `:213` | `xdevAi.addAiAccount` | Chat, Add profile | `host.commands.addAccount()` |
| `:219` | `` `xdevAi.knowledge.${command}` `` (`update`, `choose`) | Chat, the knowledge line's button | `host.commands.knowledge(command)`, still not awaited (as `:219` today) |
| `:265` | `xdevAi.checkUsage` or `xdevAi.openTerminal`, with `seat.account` | A role seat's Usage or Terminal button | `host.commands.checkUsage(seat.account)` / `host.commands.openTerminal(seat.account)` |
| `:419` | `xdevAi.manageMcp` | Skills & Tools, Manage MCP | View method `MessageView.manageMcp()`. VS Code: runs the command as today (a quick-pick menu, `mcp.ts:552-641`). Daemon: selects the Squad view's MCP tab, which has the same settings |
| `:457` | `workbench.action.openSettings`, `'xdevAi.squad.team'` | Board, Team settings | `host.commands.openSettings({ query: 'xdevAi.squad.team' })` |

Also in the file, not `executeCommand`: `:423-424` builds `${vscode.env.uriScheme}://chat-customizations/…` and opens it. Decision: `host.commands.nativeCustomizations?.(page)`; when absent, the message throws "Only in VS Code." and the daemon's state hides the two buttons. **[Unverified]** that the buttons are hidden by today's state (`nativeChatTools`, `squad-view.ts:1679`); the web view sets it to `[]`.

### 1.4 `src/squad-view.ts`: 4 calls

| Line | Command id | Purpose | Decision |
| --- | --- | --- | --- |
| `:127` | `` `${viewId}.focus` `` | Command `xdevAi.squad.open` | Stays in the VS Code view (it registers the command). Dropped in the daemon: the shell's Squad tab |
| `:1007` | `workbench.action.openWorkspaceSettingsFile` | `editMcpSettings` | `host.commands.openSettings({ file: 'workspace' })` |
| `:1251` | `` `${viewId}.focus` `` | `open(tab)` | View method `SquadSurface.reveal(tab)` (part 5). VS Code: the focus command, then `selectTab`. Daemon: the shell shows the Squad tab and posts `selectTab` on `view:squad` |
| `:1792` | `vscode.diff` | `openRunFile`: base on the left, worktree on the right | `host.ui.showDiff(…)` (part 2) |

### 1.5 `src/mcp.ts`: 3 calls

| Line | Command id | Purpose | Decision |
| --- | --- | --- | --- |
| `:490` | `xdevAi.openTerminal` | After Set up, the Open AI Terminal button | `host.commands.openTerminal()` |
| `:634` | `xdevAi.rotateMcpToken` | Manage MCP menu | Stays in the VS Code UI part (`mcp-vscode.ts`, part 4.4), calling `control.rotateToken()` directly |
| `:635` | `xdevAi.showAuditLog` | Manage MCP menu | Stays in the VS Code UI part, as today |

## 2. 0b-1: the rest of `HostUi`, and `HostSecrets`

### 2.1 Signatures (`src/host.ts`)

`HostUi` today has `notify` and `pick` only (`src/host.ts:148-153`). Added:

```ts
export interface PickOptions {            // existing; one field added
  title?: string; placeHolder?: string; matchOnDescription?: boolean; matchOnDetail?: boolean;
  /** Stays open when the focus moves away (VS Code `ignoreFocusOut`). */
  keepOpen?: boolean;
}

export interface InputOptions {
  title?: string;
  prompt?: string;
  value?: string;
  placeHolder?: string;
  password?: boolean;
  keepOpen?: boolean;
  /** An error text for a value that does not fit, `undefined` when it fits. VS Code: `validateInput`. Daemon: run on each answer;
   *  a refused answer goes back to the shell, which keeps the dialog open with the text. */
  validate?(value: string): string | undefined;
}

export interface ProgressOptions { title: string; cancellable?: boolean }

export type DiffSide = { path: string } | { content: string };

export interface TextOptions { language?: 'markdown' | 'diff' | 'plaintext'; title?: string; preview?: boolean; beside?: boolean }

export interface FilePickOptions {
  title?: string;
  openLabel?: string;
  folders?: boolean;
  filters?: Record<string, string[]>;
}

export interface HostUi {
  notify(level: NotifyLevel, text: string, options?: NotifyOptions): PromiseLike<string | undefined>;      // as built
  pick<T extends PickItem>(items: readonly T[], options?: PickOptions): PromiseLike<T | undefined>;      // as built
  input(options: InputOptions): PromiseLike<string | undefined>;
  /** Runs `task` while a notice shows `title`; cancelling aborts the signal. The task runs whether or not a page shows it. */
  progress<T>(options: ProgressOptions, task: (signal: AbortSignal) => PromiseLike<T>): PromiseLike<T>;
  /** Resolves false when the host could not open it. */
  openExternal(url: string): PromiseLike<boolean>;
  openFile(path: string, options?: { line?: number; preview?: boolean; beside?: boolean }): PromiseLike<void>;
  /** A read-only document from text: the SDLC report, a run's diff, a transcript, a teammate's draft. */
  showText(content: string, options?: TextOptions): PromiseLike<void>;
  showDiff(left: DiffSide, right: DiffSide, title: string): PromiseLike<void>;
  copy(text: string): PromiseLike<void>;
  /** A file or folder path the person picks, `undefined` when cancelled. */
  pickFile(options: FilePickOptions): PromiseLike<string | undefined>;
}

export interface HostSecrets {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
  readonly onDidChange: HostEvent<{ key: string }>;
}

export interface Host {
  readonly settings: HostSettings; readonly workspace: HostWorkspace; readonly store: HostStore; readonly paths: HostPaths;
  readonly terminals: HostTerminals; readonly ui: HostUi;
  readonly secrets: HostSecrets;     // new
  readonly commands: HostCommands;   // new (part 1.2)
}
```

`showText` and `pickFile` are not in the design's list for `HostUi` (part 3.2), but the code needs them: `openTextDocument({ content })` is used at `squad-view.ts:1207`, `:1597`, `:1787`, `:1803`, `:2158`; `showOpenDialog` at `squad-messages.ts:405`, `squad-view.ts:1088`, `:1223`. Open question 2.

### 2.2 The VS Code adapter (`src/host-vscode.ts`)

| Member | Maps to |
| --- | --- |
| `input` | `window.showInputBox({ title, prompt, value, placeHolder, password, ignoreFocusOut: keepOpen, validateInput: validate })` |
| `progress` | `window.withProgress({ location: Notification, title, cancellable }, (_p, token) => task(signal))`, with `token.onCancellationRequested` aborting an `AbortController` (as `squad-view.ts:95-101` does) |
| `openExternal` | `env.openExternal(Uri.parse(url))` |
| `openFile` | `window.showTextDocument(Uri.file(path), { preview, viewColumn: beside ? Beside : undefined, selection })` |
| `showText` | `workspace.openTextDocument({ language, content })`, then `showTextDocument` |
| `showDiff` | Each side a `Uri.file` or an untitled document's uri; `commands.executeCommand('vscode.diff', left, right, title, { preview: true })`, as `squad-view.ts:1786-1792` |
| `copy` | `env.clipboard.writeText` |
| `pickFile` | `window.showOpenDialog({ canSelectFiles: !folders, canSelectFolders: folders, canSelectMany: false, … })[0].fsPath` |
| `secrets` | `context.secrets` (`get`, `store`, `delete`, `onDidChange`) |
| `commands` | The ids of part 1.2 through `commands.executeCommand`; `nativeCustomizations` builds the `uriScheme` uri as `squad-messages.ts:423` |

`createVscodeHost(context)` (`src/host-vscode.ts:149-151`) adds `secrets` and `commands`.

### 2.3 Tests

- `test/host-vscode.test.cjs` (extend; it already stubs `vscode` through `Module._load`, `:50-51`): `input` passes `validateInput` and `ignoreFocusOut`; `progress` aborts the signal on cancel; `showDiff` with a `content` side opens an untitled document first and calls `vscode.diff` with `{ preview: true }`; `pickFile` with `folders` sets `canSelectFolders`; `secrets.onDidChange` forwards the key; each `HostCommands` method runs the command id of part 1.2.
- `test/host.test.cjs` (extend): a stub `Host` built by a new test helper `test/stub-host.cjs` has every member of `Host`, so later tests share one stub.
- `test/vscode-allowlist.test.cjs`: no change in this step.

## 3. 0b-2: `squad-settings.ts` and `squad-host.ts` over `Host`

### 3.1 First, the read parts of two phase-3 files

New, host-free, taking the `Host`:

- `src/command-agreement-read.ts`: `reading(host)` (today `command-agreement-command.ts:131`), `serviceCommands(host)` (`:159`), `commandList(host, kind, repo)` (`:176`), `commandStates(host)` (`:182`), and the helpers they use (`:73-110`). The hash key and the agreements come from `host.secrets` and `host.store.workspaceState` instead of the module's `state`/`secrets` (`:32-34`).
- `src/knowledge-read.ts`: `workspaceKnowledge(host)` (`knowledge-command.ts:103`), `knowledgeLine(host)` (`:138`), `folderFingerprint`, and `agreed`, `choice`, `chosenRoot`, `knowledgeBehind` (`:62-100`), with the cache per `Host` (a `WeakMap<Host, …>`) instead of the module's `cached`/`behind` (`:47-48`).

`command-agreement-command.ts` and `knowledge-command.ts` keep their commands and re-export the moved names, calling them with the window's `Host`, so their other callers do not change; both stay on the allowlist until phase 3. This pulls part of phase 3 (0c) forward: open question 4.

### 3.2 `src/squad-settings.ts` (543 lines, 49 exported functions)

Shape: one factory, so call sites keep the function names.

```ts
export type SettingsHost = Pick<Host, 'settings' | 'workspace' | 'store' | 'secrets'>;
export interface SquadSettings { squadSetting<T>(key: string, fallback: T): T; /* …the other 48 functions, same names, same parameters… */ }
export function squadSettings(host: SettingsHost): SquadSettings;
```

What changes inside, by the lines that use `vscode` today:

| Lines | Today | Over the port |
| --- | --- | --- |
| `:29`, `:158`, `:409`, `:449`, `:482`, `:518` | `workspace.getConfiguration(section).get` | `host.settings.get('<section>.<key>', fallback)` |
| `:124`, `:129-131` | `memoryFolder(folderUri?: vscode.Uri)`, `inspect` and `isTrusted` | `memoryFolder(folderUri?: string)`; `host.settings.inspect('xdevAi.memory.folder', uri ?? host.workspace.folders()[0]?.uri)`; `host.workspace.trusted()` |
| `:139-146` | `saveMemoryFolder` with `ConfigurationTarget.WorkspaceFolder` / `Workspace` | `host.settings.update(memoryFolderKey, value, 'folder', folder.uri)` / `'workspace'` |
| `:185`, `:196` | `workspaceFolders` | `host.workspace.folders()` (already only `file` folders in the daemon; the VS Code adapter keeps the `scheme === 'file'` filter, see risk R4) |
| `:272`, `:399`, `:411`, `:456`, `:467`, `:491` | `workspace.isTrusted` | `host.workspace.trusted()` |
| `:540-542` | `workspaceIdentity()` | Removed: callers use `host.workspace.identity()`, which is the same expression (`host-vscode.ts:51-52`) |
| `:23` | `commandStates` from `command-agreement-command` | from `command-agreement-read` with the host |

Callers: `squad-host.ts:22-26`, `squad-messages.ts:14`, `squad-view.ts:48-52`, `mcp.ts:17` (`saveMemoryFolder`). Each gets a `SquadSettings` built once per `Host`. Tests that import functions of `dist/squad-settings.js` directly (`test/memory-folder.test.cjs`, `test/memory-folder-migration.test.cjs`, `test/squad-checks.test.cjs`, `test/squad-claude-workers.test.cjs`, `test/squad-preflight.test.cjs`, `test/xdev-run.test.cjs`) call `squadSettings(stubHost)` instead. **[Unverified]** which of these call module-level functions rather than going through `registerSquad`; the task reads each first.

### 3.3 `src/squad-host.ts` (157 lines)

`squadHost(view, { host, settings, profiles, worktrees, worktreeRoot, usage })`:

| Line | Today | Over the port |
| --- | --- | --- |
| `:15`, `:58`, `:65-66`, `:98`, `:108` | `knowledge-command`, `command-agreement-command` | `knowledge-read`, `command-agreement-read`, with `host` |
| `:74`, `:114` | `vscode.workspace.isTrusted` | `host.workspace.trusted()` |
| `:81` | `window.showWarningMessage` (CodeGraph slow) | `host.ui.notify('warning', …)` |
| `:135-136` | `getConfiguration('xdevAi.sdlc')` | `host.settings.get('xdevAi.sdlc.issueComments', true)`, `…closeIssueOnMerge` |
| `:9` | `import type { UsageStatus } from './usage-status'` | A local `interface UsageSource { usage(id: string): … }`; the type import is erased by `tsc`, but a local type keeps the file free of the allowlisted module |

### 3.4 Tests

- `test/squad-settings-host.test.cjs` (new): with `stub-host.cjs`, `squadSetting` reads the stub, `saveMemoryFolder` writes the folder level in a multi-root stub and the workspace level otherwise, `preflightFacts` and `workerEnv` return nothing on an untrusted stub.
- `test/command-agreement-read.test.cjs` (new): two stub hosts keep two agreement states (no shared module state).
- `test/vscode-allowlist.test.cjs`: remove `squad-settings.ts` and `squad-host.ts` (`:22`, `:24`).

## 4. 0b-3 and 0b-4: `squad-messages.ts`, `mcp.ts`, `mcp-shared.ts`

### 4.1 `src/squad-messages.ts` over `HostUi`

`MessageView` (`:19-49`) gets:

```ts
readonly host: Pick<Host, 'ui' | 'commands'>;
readonly settings: SquadSettings;
/** This project's MCP control; replaces the global `mcpControl()` (`:57`). */
mcp(): McpControl | undefined;
manageMcp(): Promise<void>;
```

Every other use of `vscode` in the file, by line:

| Lines | Today | Over the port |
| --- | --- | --- |
| `:77`, `:187`, `:285`, `:343`, `:353` | `showInformationMessage` | `view.host.ui.notify('info', …)` |
| `:108`, `:118-120`, `:199-202`, `:299-301`, `:321-324`, `:334`, `:373-375`, `:399-401` | modal `showWarningMessage` | `notify('warning', text, { modal: true, detail, buttons })` |
| `:158` | `showErrorMessage` | `notify('error', …)` |
| `:83`, `:387` | `showTextDocument(Uri.file(…))` | `ui.openFile(path, { preview: true })` |
| `:133`, `:139`, `:393` | `env.openExternal` | `ui.openExternal(url)` |
| `:180`, `:182` | `showInputBox` | `ui.input({ title, prompt, value, keepOpen: true })` |
| `:259`, `:317` | `env.clipboard.writeText` | `ui.copy(text)` |
| `:405-410` | `showOpenDialog` and `workspace.fs.readFile` | `ui.pickFile({ … filters })` and `node:fs/promises` `readFile` |
| `:420-427` | `uriScheme` uri | `host.commands.nativeCustomizations` (part 1.3) |
| the 10 `executeCommand` calls | | part 1.3 |
| `:283-286` | `moveMemoryNotes(squad)` | `moveMemoryNotes(squad, ui)`; `squad-view.ts:139-147` passes the window's `ui` |
| `:447`, `:474` | `receiveBoardMessage(view, panel: vscode.WebviewPanel, message)`, `panel.webview.postMessage` | `receiveBoardMessage(view, post: (message: object) => void, message)` |

Tests: `test/squad-messages.test.cjs` (new) with `stub-host.cjs` and a stub `MessageView`: `runRemove` asks with the worktree count and the `leaveRunningLabel` button; `deleteChat` acts only on `Delete`; `mcp.rotate` calls `mcp().rotateToken()`; `project.editSettings` calls `commands.openSettings({ file: 'workspace' })`; `addArtifact` reads the picked path. `test/squad-view.test.cjs:17`, `:101`, `:149` record executed command ids today; they keep passing because the VS Code adapter still runs the same ids (part 2.2). Allowlist: remove `squad-messages.ts` (`:23`).

### 4.2 `src/mcp-shared.ts` and the tool groups

- `mcpContext(squad, accounts, profiles, host, vscode)` (`:193-196`) takes `ports: Pick<Host, 'settings' | 'ui'>` instead of `vscode`. The context's member `vscode` becomes `ports`.
- `mcp-workflow.ts:112`: `ports.ui.notify('warning', …, { modal: true, detail, buttons })`.
- `mcp-squad-approve.ts:34`, `:66`: `ports.settings.get('xdevAi.squad.approveAllKinds')`.
- Texts: `confirmModes = ['vscode', 'client']` (`:30`) keeps its values (settings files hold them); `declined` (`:162`) and the `AccountHost` comments (`:57-60`, `:68`, `:85`) say "the host's dialog" through a `hostName` the context carries (`'VS Code'` or `'the xDev AI page'`). The design names this in part 2.3.
- Tests: `test/mcp-squad-approve.test.cjs` builds the context with a stub `ports`; allowlist: remove `mcp-shared.ts` (`:21`).

### 4.3 `src/mcp.ts`: core (host-free, stays `mcp.ts`)

```ts
export interface XdevMcpCore {
  readonly control: McpControl;        // state, start, stop, restart, set, copyConfiguration, configureFolder, setUpFolder,
                                       // environment, reviewEnvironment, dropReview, and the new rotateToken()
  readonly accountHost: AccountHost;
  /** Confirmations waiting in the client; the UI part shows them. */
  readonly waiting: ReadonlyMap<string, PendingConfirmation & { answer(yes: boolean | undefined): void }>;
  readonly onDidChange: HostEvent<void>;
  connection(): McpConnection | undefined;
  dispose(): void;
}
export interface XdevMcpCoreOptions extends XdevMcpOptions {
  version: string;
  /** VS Code: `'mcp.token.v1'` (mcp.ts:39). Daemon: `` `mcp.token.v1:${workspaceKey}` `` (design 3.7). */
  tokenKey: string;
  /** How a waiting client confirmation is shown: VS Code a progress notice and a status item; daemon the shell. */
  showWaiting(request: ConfirmationRequest, settled: Promise<void>, cancel: () => void): void;
}
export function createXdevMcp(host: Host, squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, options: XdevMcpCoreOptions): XdevMcpCore;
```

Moves into the core from `registerXdevMcp` (`:149-641`): `token()` (`:294-301`) over `host.secrets` with `tokenKey`; `start`, `stop`, `restart`, `portBusy` (`:303-330`); `mcpSettings()` (`:135-147`) over `host.settings`; the `AccountHost` (`:218-290`) with `settings`/`setting`/`setPool` over `host.settings.update` (level `'workspace'` when a folder is open, else `'user'`, as `:258`, `:286`), `confirm` over `host.ui.notify(…, { modal: true })` with the one-at-a-time queue (`:270-280`), and `notify` keeping the `waiting` map (`:223-243`) and calling `options.showWaiting`; `ready()` (`:348`) over `host.workspace`; `localFolders`, `folderFile`, `copyConfiguration` (`:351-371`) over `host.ui.pick` and `host.ui.copy`; `configureFolder` (`:374-399`) writing the user level; `control` (`:400-513`), with `setUpFolder`'s picks over `host.ui.pick` and its last notice over `host.ui.notify` plus `host.commands.openTerminal()` and `host.ui.openFile`; `autoStart` (`:520-538`) over `host.workspace.onDidChange` and `host.settings.onDidChange` (`affects('xdevAi.mcp')`); the rotate dialog of `:539-548` as `control.rotateToken()`. Also kept: `xdevMcpTools`, `closeWhenApproved`, `clientConfig`, `freePort`, `setupPresets`, `firstSentence`, the re-exports (`:32-36`).

`setMcpControl(control)` (`:514`) and `notifyMcpChanged()` move to the VS Code UI part: they feed the global that the extension's other modules still read. The core does not set a global; the daemon keeps one `XdevMcpCore` per project (part 6).

### 4.4 `src/mcp-vscode.ts` (new): the VS Code UI

`registerXdevMcp(context, squad, accounts, profiles, options)`, same signature as `mcp.ts:149-151`, builds `createVscodeHost(context)` (or takes the one `extension.ts` built) and `createXdevMcp(…, { tokenKey: 'mcp.token.v1', … })`, and keeps: the status item (`:180-189`), `xdevAi.reviewMcpConfirmations` (`:191-216`), the `withProgress` notice of a waiting confirmation (`:236-241`) as `showWaiting`, the native MCP provider (`:332-346`), `xdevAi.initMcp` (`:515-519`), `xdevAi.rotateMcpToken` (`:539`), `xdevAi.manageMcp` (`:552-641`), `setMcpControl`.

`extension.ts:16` imports `registerXdevMcp` from `./mcp-vscode`. Five tests that load `registerXdevMcp` (`test/mcp.test.cjs`, `test/mcp-squad.test.cjs`, `test/mcp-squad-approve.test.cjs`, `test/mcp-settings-scope.test.cjs`, `test/mcp-setup-folders.test.cjs`) change the required path to `dist/mcp-vscode.js` and nothing else.

Allowlist: remove `mcp.ts` (`:20`); add `mcp-vscode.ts` with "stays: the VS Code UI of MCP". The test's rule is "never add one" (`test/vscode-allowlist.test.cjs:8`): open question 3.

Tests: `test/mcp-core.test.cjs` (new): with `stub-host.cjs`, the token is stored under the given `tokenKey`; two cores with two keys and two stub hosts keep two tokens; `confirm` with `confirmIn` `vscode` goes through `ui.notify` modal; a settings change of `xdevAi.mcp.*` restarts a running server once.

## 5. 0b-5: the split of `squad-view.ts` (2,244 lines)

### 5.1 Shape

- `src/squad-controller.ts` (new, host-free): `export class SquadController implements MessageView, BoardView, HostView`, built with `(host: Host, accounts: Accounts, profiles: TerminalProfiles, surface: SquadSurface, options: { usage?, audit?, gitBash?, mcp?: () => McpControl | undefined })`.
- `src/squad-view.ts` (stays, VS Code only): `registerSquad` with its signature unchanged (`:117-120`), so the 19 tests that drive it keep working; the class `SquadView` keeps only the webview view and board panel and implements `SquadSurface`.

```ts
/** What the controller asks of the view that shows it: the VS Code webviews, or the daemon's frames. */
export interface SquadSurface {
  squadVisible(): boolean;
  postSquad(message: object): void;
  boardOpen(): boolean;
  boardVisible(): boolean;
  postBoard(message: object): void;
  openBoard(): void;
  reveal(tab: SquadTab): Promise<void>;
  /** Extra state only this host has (VS Code: `nativeChatTools`, the Squad tools of agent mode). */
  extraState(): Record<string, unknown>;
}
```

The message dispatch of `resolveWebviewView` (`:1170-1191`: the `ready` handling, the `actions` queue, the reply types `chatSettled`, `workspaceSettled`, `settled`) moves into `SquadController.receive(message)`, so both hosts answer the same way. `refresh()` (`:1645-1692`) builds the state in the controller and posts it through `surface.postSquad` when `surface.squadVisible()`.

### 5.2 Where each part goes

Module level:

| Lines | Symbol | Goes to |
| --- | --- | --- |
| `:56-61` | `viewId`, `seenKey`, `startEmptyKey`, `SquadTab` | `viewId` stays in the view; the rest to the controller |
| `:68` | `gateOrigin` | controller |
| `:74` | `callHealth` | controller |
| `:83` | `quickPickItems` (`vscode.QuickPickItem`, `$(icon)` labels) | stays in the view, over a host-free `setupFindingItems(findings): PickItem[]` in the controller |
| `:93` | `checkSetupCommand` | controller `checkSetup()` over `ui.progress`, `ui.notify`, `ui.pick`; the view registers the command |
| `:117-199` | `registerSquad` | view: builds the `Host`, the controller, the 16 commands, the events (`:159-175`: settings, trust, `secrets.onDidChange` → `host.secrets.onDidChange`, window focus) |
| `:201-211` | `StorageReport` | controller |
| `:214` | `settingScope` | controller, over `host.settings.inspect` |
| `:220` | `describeServer` | controller |
| `:2238` | `squadHtml` | view |

Class members (`SquadView`, `:233-2236`):

| To the controller (host-free) | Over |
| --- | --- |
| fields `store`, `teamChat`, `running`, `errors`, `team*`, `refreshId`, `actions`, `deployWatches`, `codegraph*` | |
| constructor body (`:265-315`) | `host.workspace.identity()`, `host.paths.dataFolder()`, `host.paths.projectStorageFolder()`, `host.store.workspaceState` |
| `memoryFolder` `:322`, `accountNames` `:330`, `watchMemory` `:357`, `startMemory` `:394`, `unmoved` `:405`, `offerMove` `:415` | `watchMemory` uses `workspace.createFileSystemWatcher` (`:375`): replaced by `node:fs` `watch` on the folder **[Inference]**: no port has a watcher; or a `HostWorkspace.watch` (open question 2) |
| `projectSetup` `:465`, `saveSetupValue` `:510`, `setupPresetChanges` `:521`, `saveSetupPreset` `:533`, `applySetupPreset` `:550`, `projectInfo` `:562`, `codegraphIndexInfo` `:619`, `buildCodegraphIndex` `:637` | `host.settings.update(…, 'workspace')`; `ui.progress`; `host.workspace` (`:571` `workspace.name` → a `name` derived from the identity or first folder) |
| `checkStorage` `:686`, `subfolders` `:751`, `cleanStorage` `:760`, `requireIdleForCleanup` `:808`, `measureStorage` `:852`, `storageView` `:860`, `cleanStoragePicked` `:872`, `removeLeftover` `:894` | `ui.pick`, `ui.notify` |
| `addMcp` `:918`, `projectMcpGrants` `:951`, `removeMcpGrant` `:960`, `removeMcp` `:966`, `mcpServerList` `:976`, `editMcpSettings` `:1006` | `ui.pick`, `ui.input`, `settings.update`; `commands.openSettings` |
| `removeWorktrees` `:1021`, `cleanWorktrees` `:1027`, `repositories` `:1053`, `syncProfiles` `:1068`, `syncFolderPath` `:1073`, `syncFolder` `:1085`, `syncWithFolder` `:1114`, `syncSkillsQuietly` `:1153` | `ui.pickFile({ folders: true })` |
| `openWorkflowReport` `:1205`, `exportEvidence` `:1218` | `ui.showText`, `ui.pickFile`, `ui.openFile` |
| `dispose` `:1261` (all but `view`/`board`) | |
| `watching`, `watchTimer`, `postWatch` `:1308`, `approvePlan` `:1334`, `postBoard` `:1355`, `kindsOn` `:1366`, `approveAllCount` `:1371`, `approveAll` `:1384` | `surface.postBoard`, `surface.boardVisible` |
| `checkPoolTerms` `:1421`, `configureTeam` `:1456`, `stopTeam` `:1539`, `applyTeamAction` `:1547`, `requestFromTeamCard` `:1567`, `approveTeamStage` `:1593`, `moveCard` `:1610` | `ui.input`, `ui.showText({ beside: true })`; `:1442-1447` levels `folder`/`workspace`/`user` |
| `refresh` `:1645`, `profilesForBoard` `:1695`, `requireRun` `:1708`, `pickTree` `:1718` | `surface`, `ui.pick` |
| `claudeExecutable` `:1726`, `cliExecutable` `:1734` | `host.settings.get('xdevAi.claudeExecutable')` |
| `openClaudeTerminal` `:1742`, `terminalStep` `:1750`, `resumeSession` `:2168` | `host.terminals.open({ name, shellPath, shellArgs, cwd, env })` and `show(id)`; the close watch (`:1765`, `:2203`) over `host.terminals.onDidClose` filtered by handle id. `terminalProfileEnv` returns `null` values, which `TerminalOptions.env` accepts (`host.ts:81-82`) |
| `openRunFile` `:1781`, `showRunDiff` `:1796` | `ui.showDiff({ content: before }, exists ? { path } : { content: '' }, title)`; `ui.showText(diff, { language: 'diff' })` |
| `confirmDelivery` `:1808`, `delivery` `:1826`, `mergeRun` `:1905`, `mergePlan` `:1910`, `pushRun` `:1944`, `pushTargets` `:1963`, `pushPlan` `:1980`, `guarded` `:2011`, `deployRun` `:2024`, `deployPlan` `:2028`, `checkHealth` `:2094`, `watchDeploy` `:2122` | `ui.notify` modal, `ui.input({ validate })`, `ui.openExternal` |
| `requireArtifacts` `:2145`, `showTranscript` `:2155`, `startRequest` `:2213` | `ui.showText` |

| Stays in the VS Code view | Why |
| --- | --- |
| `view`, `board`, `requestedTab`, `ready`, `chatTools` fields | Webview objects |
| `registerChatTools` `:1161` | `squad-tools.ts` is VS Code only (design 2.2, "Not ported") |
| `resolveWebviewView` `:1165` (minus the dispatch) | `WebviewViewProvider` |
| `open` `:1249`, `showRequestedTab` `:1255` | `SquadSurface.reveal` |
| `openBoard` `:1278` (panel creation, `kanbanPage`, `onDidReceiveMessage` → `receiveBoardMessage(controller, post, m)`) | `createWebviewPanel` |
| `registerXdevParticipant` call (`:193`) | VS Code only |

Estimate **[Inference]** from the line ranges above: about 1,950 of the 2,244 lines go to the controller and about 300 stay.

### 5.3 Tests

- `test/squad-controller.test.cjs` (new): a controller on `stub-host.cjs` and a recording `SquadSurface`: `receive({ type: 'ready' })` posts state; a `squadChat` message replies `chatSettled`; `refresh` posts nothing when not visible; `mergeRun` asks a modal notice and merges only on its button (fake git repo, as the existing Squad tests make one **[Unverified]** which helper); `terminalStep` opens a terminal through `host.terminals.open` and removes its temporary folder on the stub's close event.
- Every existing `test/squad-*.test.cjs` passes unchanged (they go through `registerSquad`).
- Allowlist: `squad-view.ts` stays, reason "stays: the VS Code view of Squad (webview, board panel, commands)"; the test asserts `squad-controller.ts` is not on the list (it is not, by construction).
- e2e: `node e2e/run.cjs views` and `node e2e/run.cjs sdlc` (in `npm run test:host`, `package.json:1845`) after this step.

## 6. 2A: the daemon's per-project core

### 6.1 The daemon `Host` (`src/daemon/host-daemon.ts`, new)

```ts
export function createDaemonHost(parts: {
  project: PublicProject;              // src/daemon/projects.ts:29
  settings: DaemonSettings;            // src/daemon/settings.ts:105, scoped to the project
  trusted(): boolean;                  // trust.json (design 3.8)
  globalState: Memento;                // FileMemento state/global.json
  workspaceState: Memento;             // FileMemento state/<workspace key>.json (design 3.7)
  secrets: FileSecrets;                // src/daemon/secrets.ts:13
  terminals: HostTerminals;            // the pty client (src/daemon/pty-client.ts:361)
  ui: HostUi;                          // ShellUi, part 6.2
  commands: HostCommands;              // DaemonCommands, part 1.2
  dataFolder: string; mediaFolder: string;
}): Host;
```

`HostSettings.onDidChange` and `HostWorkspace.onDidChange` fire from `DaemonSettings` writes and from trust changes of `DaemonProjects.trust` (`src/daemon/projects.ts:146`). **[Unverified]** whether `DaemonSettings` already emits change events; if not, the task adds them.

### 6.2 The `ui` channel (`src/daemon/shell-ui.ts`, new; `src/daemon/ws.ts` changed)

`ws.ts` today answers only `events`/`ping` (`:69-73`) and has `broadcast(channel, message)` (`:25`, `:79-80`). Added: a handler map per channel, so `ui` and `view:<name>` messages from a shell reach their owner.

Messages (JSON on `/ws`):

| Direction | Message |
| --- | --- |
| daemon → shell | `{ channel: 'ui', type: 'request', id, project, kind, payload }`, `kind` one of `notify`, `pick`, `input`, `progress`, `openExternal`, `openFile`, `showText`, `showDiff`, `copy`, `pickFile`, `navigate` (for `HostCommands`) |
| shell → daemon | `{ channel: 'ui', type: 'answer', id, value }` or `{ …, type: 'cancel', id }` |
| daemon → shell | `{ channel: 'ui', type: 'invalid', id, message }` (an `input` answer that `validate` refused; the dialog stays) |
| daemon → shells | `{ channel: 'ui', type: 'settled', id }` (the first answer wins; other tabs close the dialog) |
| daemon → shell | `{ channel: 'ui', type: 'pending', requests }` on connect: every request still waiting |

`ShellUi` keeps the waiting requests in memory, so a reloaded tab gets them again.

### 6.3 Behaviour with no shell open

| Request | With no shell connected |
| --- | --- |
| `notify` with `modal`, `pick`, `input`, `pickFile` | Refused at once: the promise rejects with `UiUnavailable` ("No xDev AI page is open to answer: <title>. Open it with xdev-ai open."), as the design's part 3.2 asks. A caller that treats `undefined` as cancel must not lose the reason: the controller's message handlers let the error reach the reply; an MCP tool call returns it as its reason |
| `notify` without `modal` | Kept in a list of the last 50, shown when a shell connects |
| `progress` | The task runs; the notice is shown to shells that connect while it runs |
| `openExternal`, `copy` | Resolve `false` / reject: both need a page. **[Unverified]**: a browser may block `window.open` and `navigator.clipboard.writeText` without a click in the page, so the shell shows a notice with an Open or Copy button the person presses |
| `openFile`, `showText`, `showDiff`, `navigate` | Dropped (nothing to show) |
| MCP confirmation with `confirmIn` = `vscode` | **Waits** for a shell (design 3.9), up to the tool's own limit (`maxWaitSeconds` = 240, `mcp-shared.ts:39`). This goes through `AccountHost.notify`/`waiting`, not through a modal `HostUi.notify`, so it does not hit the refusal above. Open question 7 |

Squad workers keep running with no shell: they are child processes of the daemon (design 3.1).

### 6.4 One core per project (`src/daemon/project-core.ts`, new)

```ts
export class ProjectCore {
  constructor(host: Host, deps: { accounts: Accounts; profiles: TerminalProfiles; version: string; surface: WebSquadSurface; key: string });
  readonly host: Host;
  readonly controller: SquadController;          // its SquadChat on squad-state/<key>.json (FileMemento)
  mcp?: XdevMcpCore;                              // only while trusted
  trustChanged(trusted: boolean): Promise<void>;  // starts or stops MCP
  dispose(): void;
}
```

- Built when a project is first opened (design 3.8), trusted or not: an untrusted project gets the same gates as an untrusted VS Code window (`host.workspace.trusted()` false: no checks, no workspace commands). The MCP core is built only while trusted, with `tokenKey` `` `mcp.token.v1:${key}` ``, `key` from `daemonWorkspaceKey` (`src/workspace-key.ts`). The task brief says "one Host per open trusted project"; design 3.8 says a core per open project and 3.9 an MCP server per open trusted project. This plan follows the design: open question 6.
- `MessageView.mcp()` returns the project's `mcp?.control`, so no global is read.
- `src/daemon/main.ts` (`startDaemon`, `:74`) keeps a `Map<projectId, ProjectCore>`; `DaemonProjects` (`src/daemon/projects.ts:100`) gets `onOpen`, `onClose`, `onTrust` events. Terminals the daemon opens for a project get `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN` from `mcp.control.environment()` (design 3.9).
- The second MCP server of a project already served by VS Code takes a free port through the existing fallback (`mcp.ts:311-317`).

### 6.5 Tests

- `test/daemon-host.test.cjs` (new): `createDaemonHost` maps each port; the folder level of `update` needs a folder; `secrets.onDidChange` fires on `store`.
- `test/daemon-shell-ui.test.cjs` (new): over a real `/ws` with the `ws` client (as the `test/daemon-*.test.cjs` do **[Unverified]** which helper): a modal request with no shell rejects with the reason (check 2.2); with a shell, the answer resolves the caller; a refused `input` gets `invalid` and a second answer resolves; two shells: the first answer wins and the other gets `settled`; a reconnecting shell gets `pending`.
- `test/daemon-project-core.test.cjs` (new): two projects get two `SquadController`s and two MCP tokens under two keys; untrusting a project stops its MCP server.

## 7. 2B: the Squad view and the Board in frames

### 7.1 The pages (`src/daemon/views.ts`, new; `src/daemon/http.ts`, `src/daemon/placeholder.ts` changed)

- `viewNames` (`http.ts:17`) keeps `squad`, `board`, `overview`, `chat`; phase 2 fills `squad` and `board`; `overview` and `chat` keep the placeholder (`placeholder.ts:7-14`) until phase 3.
- `/view/squad` returns `squadPage({ cspSource: 'http://127.0.0.1:<P>', nonce, script: '/media/squad.js', chatScript: '/media/squad-chat.js', workspaceScript: '/media/squad-workspace.js', style: '/media/squad.css', prelude })` (today's shape: `squad-view.ts:2240-2243`); `/view/board` returns `kanbanPage({ cspSource, nonce, script: '/media/kanban.js', style: '/media/kanban.css', prelude })` (`squad-view.ts:1288`). The header CSP stays `viewCsp(port, nonce)` (`http.ts:232`).
- `squadPage` (`src/squad-html.ts`) and `kanbanPage` (`src/kanban.ts`) get an optional `prelude?: string`: a nonce'd inline script placed before the view's scripts. The extension passes none, so its HTML does not change (a test compares the extension's output before and after).
- **The bridge** (`src/daemon/view-bridge.ts`, a string constant): defines `acquireVsCodeApi()` once: `postMessage(m)` → `parent.postMessage({ xdev: 'view', message: m }, '*')`; `getState`/`setState` on a copy the shell sends with its first message and keeps per view; listens to `message` events from `parent` only (`event.source === window.parent`) and re-dispatches `event.data.message` as the webview's `message` event; sets `document.body.className` to `vscode-light` or `vscode-dark` from a `{ xdev: 'theme' }` message. **[Inference]**: a sandboxed frame's `parent.postMessage` with target `'*'` is the only target that reaches a parent of another origin from an opaque origin.
- **The theme sheet** (`src/daemon/web/view-theme.css`, built to `dist/daemon/web/`, served as `/media/xdev-view-theme.css` by a special case in the `/media/` route, `http.ts:219-225`, because the CSP allows styles only from `/media/`): the `--vscode-*` variables for `body.vscode-light` and `body.vscode-dark`. Linked by the `prelude`.

### 7.2 The shell (`src/daemon/web/`)

- `src/daemon/web/ui/ViewFrame.tsx` (new): `<iframe sandbox="allow-scripts" src="/view/<name>">`; on `message` events it takes only those whose `event.source === frame.contentWindow` and whose `data.xdev === 'view'`, checks `data.message.type` against the list below, and sends `{ channel: 'view:<name>', project, message }` on `/ws`. Messages from the daemon on `view:<name>` go to the frame with `frame.contentWindow.postMessage(…, '*')`.
- `src/daemon/web/view-messages.ts` (new): the allowlist of types.

| View | Types the shell passes on |
| --- | --- |
| `squad` | `ready`, `workspace`, `mcp`, `project`, `squadChat`, `assignAll`, `save`, `handoff`, `copy`, `terminal`, `usage`, `run`, `stop` (the `message.type` values `receiveViewMessage` handles, `squad-messages.ts:55-275`) |
| `board` | `ready`, `open`, `watch`, `unwatch`, `teamSettings`, `move`, `teamRequest`, `teamStage`, `teamSync`, `approveAll` (`squad-messages.ts:448-458`; posted by `media/kanban.js:37`, `:168-185`, `:203`, `:212`, `:315`, `:332`) |

- `src/daemon/web/ui/App.tsx`: Squad and Board tabs, and the dialogs of the `ui` channel (`src/daemon/web/ui/UiDialogs.tsx`, new): notice, pick, input with the `invalid` text, progress, file picker (the same served picker as the Projects page, design 3.8), read-only text and diff views, and the link and copy buttons of part 6.3.
- The daemon side: `WebSquadSurface` (in `project-core.ts`) implements `SquadSurface` by broadcasting on `view:squad` / `view:board` with the project id; `squadVisible()` is true while any shell shows that project's Squad tab (the shell says so on `events`).

### 7.3 Tests

- `test/daemon-views.test.cjs` (new): `/view/squad` and `/view/board` carry the sandbox CSP and the bridge before the view scripts; `squadPage` without `prelude` gives the same HTML as before.
- `test/view-theme.test.cjs` (new): every `--vscode-[a-z0-9-]+` used in `media/*.css`, `media/*.js`, `src/squad-html.ts`, `src/kanban.ts` is defined in both themes of the sheet (the design counts 50, part 2.3; the test does not assume the number).
- `test/view-messages.test.cjs` (new): the allowlist equals the types read from `squad-messages.ts` and from the `postMessage({ type: '…' })` calls of `media/squad*.js` and `media/kanban.js`; a type in one and not the other fails.

## 8. 2C: checks 2.1 to 2.9

| Check | Test | What it does |
| --- | --- | --- |
| 2.1 | `test/daemon-squad-flow.test.cjs` | Daemon on a temp data folder and a temp git project, fake CLI (`e2e/fake-claude.cjs`): through `/api` and `view:squad` messages: a request, plan approval, a worker step, review, merge (answering the shell's modal), the run ends merged |
| 2.2 | `test/daemon-shell-ui.test.cjs` | Part 6.5 |
| 2.3 | `test/daemon-mcp.test.cjs` | `xdev_squad_status` with the project's token answers; with the other project's token it is refused (the status code `mcp-transport.ts` uses, **[Unverified]** which); a terminal of the project has `XDEV_AI_MCP_URL`, `XDEV_AI_MCP_TOKEN` |
| 2.4 | `test/daemon-mcp.test.cjs` | `confirmIn` = `vscode`: the confirmation reaches a connected shell; its answer settles the tool call; with no shell it waits and shows when one connects |
| 2.5 | `test/daemon-two-hosts.test.cjs` | Two `SquadChat` on one `FileMemento`: a run started by one shows `remote` in the other (`squad-chat.ts` heartbeat) |
| 2.6 | `test/daemon-project-core.test.cjs` | An untrusted project starts no MCP server and `check` refuses ("Trust this workspace to run checks.", `squad-host.ts:114`) |
| 2.7 | `test/view-escape.test.cjs` | jsdom (`package.json:1876`, 26.1.0) renders `squadPage`, `kanbanPage`, `overviewPage` with their `media/*.js` and state holding `<img src=x onerror=…>`, `</script><script>…`, `"'><svg onload=…>`, `javascript:` links in titles, briefs, summaries, questions, step logs, artifacts: no element or attribute from the text, no script run |
| 2.8 | `test/daemon-view-frame.test.cjs` | `/view/<name>` has the sandbox CSP; `/api` with `Origin: null` is refused; the shell's filter (`view-messages.ts`, run in jsdom) drops a type not on the list and a message from another window |
| 2.9 | `test/view-messages-ask.test.cjs` | Table 8.1 as data: for each row marked "ask", a controller on a stub host with a recording `ui` gets the message and the test asserts a modal `notify`, `pick`, `input`, or `pickFile` happened before the action (a stub `SquadChat`/git records the action); every type and action of table 7.2 and of `updateWorkflowOrCustomizations` must be in the table, else the test fails |

### 8.1 Messages that change code, git, settings, or accounts

Read from `squad-messages.ts` and the `squad-view.ts` methods it calls. 88 `case` labels: `workspace` 28, `mcp` 8, `project` 8, `squadChat` 37, role messages 7; plus `assignAll` and the board's 10 types. "Asks today" means a modal notice, pick, input, or file picker before it acts. Only the rows that change something in the four kinds are listed; the rest (reads, opening a view or link, copying, cancelling, chat state) are named after the table.

| Message | Changes | Asks today | Where |
| --- | --- | --- | --- |
| `squadChat.approve` | git: worktrees and branches in the person's repositories | **No** | `:100-102` |
| `squadChat.runDiscard` | code (a worktree file) | Yes | `:114-123` |
| `squadChat.runRequestChanges` | code, by a worker in the worktree | **No** | `:124-126` |
| `squadChat.runPush` | git: push, merge request | Yes (inputs, then modal) | `squad-view.ts:1944-1961` |
| `squadChat.runDeploy` | git / deploy | Yes when a plan is returned (modal); a string is only shown | `squad-view.ts:1808-1813`, `:2024` |
| `squadChat.runMerge` | git: merge into the checkout | Yes | `squad-view.ts:1905-1907` |
| `squadChat.runVerify` | runs the agreed check commands | **No** (the commands need the agreement of `command-agreement.ts`) | `:153-160` |
| `squadChat.runCombine` | git: combines branches | **No** | `:161-163` |
| `squadChat.runResolve` | code and git, by a worker | **No** | `:164-166` |
| `squadChat.stepRun`, `stepAnswer` | code, by a worker | **No** | `:167-170`, `:149-151` |
| `squadChat.stepTerminal`, `runResume` | opens an AI CLI in the worktree that the person drives | **No** | `:171`, `:147` |
| `squadChat.stepDone` | **[Unverified]** whether `completeStep` commits | **No** | `:172` |
| `squadChat.runFinish` | git: commits the run | **No** (the board's move to Done asks, `squad-view.ts:1632-1640`) | `:174` |
| `squadChat.runRemove` | git: worktrees, local branch | Yes | `:190-207` |
| `squadChat.addProfile` | accounts | Yes, in the account flow it opens | `:212-214` |
| `squadChat.knowledge` | settings (knowledge repository) | Yes, in the command it runs | `:215-221` |
| `workspace.start`, `draft`, `plan`, `verify` | a worker drafts; `verify` runs checks | **No** | `:293`, `:304-308` |
| `workspace.approve` | workflow stage; **[Unverified]** whether approving Release merges or pushes | **No** | `:294` |
| `workspace.override` | as `approve`, with failing checks | Yes | `:295-303` |
| `workspace.reset` | workflow state | Yes | `:319-326` |
| `workspace.saveSkill` | skills; with `syncSkillsToProfiles` also the accounts' folders | **No** | `:327-330` |
| `workspace.removeSkill` | as above | Yes | `:331-339` |
| `workspace.syncFolder` | settings and a folder | Yes (folder picker) | `:340`, `squad-view.ts:1085-1100` |
| `workspace.syncProfiles` | accounts' folders (skills) | **No** | `:341-347` |
| `workspace.addMemory`, `pinMemory`, `editMemory`, `moveMemory` | files in the project's memory folder | **No** | `:348-367` |
| `workspace.removeMemory` | a local note: asks; a folder note: a file | Local: Yes; folder: **No** | `:368-380` |
| `workspace.removeArtifact` | shared artifacts | Yes | `:396-403` |
| `workspace.addArtifact` | shared artifacts | Yes (file picker) | `:404-417` |
| `workspace.setTool` | customizations (tools on or off) | **No** | `:418` |
| `mcp.setup` | user settings and `.mcp.json` | Yes (preset pick) | `mcp.ts:447-493` |
| `mcp.set` | user settings `xdevAi.mcp.*`, among them `squadControl` and `confirmIn` | **No** | `:64`, `mcp.ts:433-444` |
| `mcp.rotate` | the token | Yes | `mcp.ts:539-548` |
| `project.saveSetting` | `.vscode/settings.json` | **No** | `:74`, `squad-view.ts:510-518` |
| `project.applyPreset` | `.vscode/settings.json` | Yes | `squad-view.ts:550-559` |
| `project.addMcp` | settings (MCP grants) | Yes (picks, inputs) | `squad-view.ts:918-950` |
| `project.removeMcp` | settings | Yes | `squad-view.ts:966-975` |
| `project.cleanStorage` | worktrees, transcripts | Yes | `squad-view.ts:760-807` |
| board `move` → approve plan | git, as `squadChat.approve` | **No** | `squad-view.ts:1620-1622` |
| board `move` → run step | code, by a worker | **No** | `:1623-1625` |
| board `move` → answer, skip, finish, stop | code / git | Yes | `:1626-1641` |
| board `teamRequest` | a teammate's plan or answer | Yes | `squad-view.ts:1567-1587` |
| board `teamStage` | a teammate's stage | Yes | `squad-view.ts:1593-1604` |
| board `teamSync` | git (the team branch) | **No** | `squad-messages.ts:461-464` |
| board `approveAll` | plans, stages, merges | Yes | `squad-view.ts:1384-1413` |

Not listed (no change of the four kinds, or a read): `squadChat` `send` (a Lead turn), `discard`, `stop`, `newChat`, `openChat`, `deleteChat` (asks), `runDiff`, `runChanges`, `runOpenFile`, `runHealth`, `runDeployLink`, `runLink`, `runOpen`, `runTranscript`, `runSaveTemplate` (asks), `settings`, `terminal`, `assignAll` (seat state); `workspace` `report`, `stop`, `copy`, `dismissGone`, `openArtifact`, `openArtifactLink`, `manageMcp`, `nativeTools`, `nativeSkills`; `mcp` `start`, `stop`, `restart`, `copy` (asks), `audit`; `project` `editSettings`, `openMcpFile`, `checkStorage`; role messages `save`, `handoff`, `copy`, `terminal`, `usage`, `run` (an API request), `stop`; board `ready`, `open`, `watch`, `unwatch`, `teamSettings`.

### 8.2 Proposal for the rows that do not ask

Check 2.9 asks that each of them opens a shell dialog first. Asking before every worker step would add a dialog to the most frequent action. Proposed split (open question 5):

- **Ask in both hosts** (the dialog is added in the controller, so VS Code asks too): `squadChat.approve` and the board's move to approve a plan (git in the person's repositories); `runCombine`; `runFinish` (as the board already asks); `teamSync`; `mcp.set` (it can raise what MCP clients may do); `project.saveSetting`; `workspace.syncProfiles` and `saveSkill` when it writes into the accounts' folders.
- **Ask only under the daemon** (a script in a frame is the threat the design names, part 3.4): none, if the first group is accepted.
- **Do not ask; recorded in the test as "worktree only"**: `stepRun`, `stepAnswer`, `runRequestChanges`, `runResolve`, `stepTerminal`, `runResume`, `stepDone`, `runVerify`, `workspace` `start`/`draft`/`plan`/`verify`/`approve`, memory notes, `setTool`. A worker changes only its run's worktree; nothing reaches the checkout or a remote without the merge, push, or deploy dialog. `workspace.approve` moves here only if the check of its Release behaviour (marked **[Unverified]** above) shows it does not merge or push.

## 9. Order and dependencies

```
0b-1 (ports) ──► 0b-2 (settings, host, read parts) ──► 0b-3 (messages) ──► 0b-5 (view split) ──► 2A ──► 2B ──► 2C
          └────► 0b-4 (MCP core / UI) ──────────────────────────┘                          (2.7 can start after 0b-5)
```

- 0b-4 needs 0b-1 (secrets, ui) and 0b-2 (`saveMemoryFolder` on `SquadSettings`); it is independent of 0b-3 and can run beside it.
- 0b-5 needs 0b-3 (`MessageView` shape) and 0b-4 (`McpControl.rotateToken`, `mcp()` per view).
- 2A needs all of 0b. 2B needs 2A's `ws` channels. 2C's 2.7 needs only the media scripts and can start once 0b-5 lands; 2.9 needs 2B's list.
- After each step: `npm test` and `npm run test:host` green; the allowlist shortened in the step that empties a file.

## 10. Squad plans (at most 8 tasks each)

Models: Haiku 5.5, Sonnet 5.5, Opus 5.5. Effort: low, medium, high. "par" means it can run beside the task before it.

**Plan A: 0b-1 and 0b-2** (5 tasks)

| # | Task | Model, effort |
| --- | --- | --- |
| A1 | `host.ts`: the new `HostUi` members, `HostSecrets`, `HostCommands`; `host-vscode.ts`; `test/stub-host.cjs`; tests of 2.3 | Sonnet, medium |
| A2 | `command-agreement-read.ts`, `knowledge-read.ts`; re-exports; `test/command-agreement-read.test.cjs` (after A1: it needs the `Host` type with `secrets`) | Sonnet, medium |
| A3 | `squad-settings.ts` as `squadSettings(host)`; callers in `squad-host.ts`, `squad-messages.ts`, `squad-view.ts`, `mcp.ts`; the six tests | Opus, high |
| A4 | `squad-host.ts` over `Host`; allowlist: remove `squad-settings.ts`, `squad-host.ts`; `test/squad-settings-host.test.cjs` | Sonnet, medium |
| A5 | Run `npm test`, `npm run test:host`; fix what broke | Sonnet, low |

**Plan B: 0b-3 and 0b-4** (5 tasks)

| # | Task | Model, effort |
| --- | --- | --- |
| B1 | `squad-messages.ts` over `HostUi`/`HostCommands`; `MessageView.host`, `settings`, `mcp()`, `manageMcp()`; `receiveBoardMessage(view, post, m)`; `SquadView` implements the new members; `test/squad-messages.test.cjs`; allowlist | Sonnet, high |
| B2 | `mcp-shared.ts` `ports` instead of `vscode`; `mcp-workflow.ts`, `mcp-squad-approve.ts`; `hostName` texts; allowlist (par with B1) | Sonnet, medium |
| B3 | `mcp.ts` core `createXdevMcp`; `mcp-vscode.ts` UI; `extension.ts:16`; `McpControl.rotateToken`; the five test paths; `test/mcp-core.test.cjs`; allowlist (after B2) | Opus, high |
| B4 | Run both suites; fix | Sonnet, low |

**Plan C: 0b-5** (4 tasks, in order: one file)

| # | Task | Model, effort |
| --- | --- | --- |
| C1 | `SquadSurface`; `squad-controller.ts` with the module-level functions, constructor, `receive`, `refresh`, memory, project and storage members | Opus, high |
| C2 | The MCP, sync, report, evidence, board, team, approve-all members | Opus, high |
| C3 | Terminals, diff, delivery, transcript, request members; `squad-view.ts` reduced to the view; allowlist reason | Opus, high |
| C4 | `test/squad-controller.test.cjs`; both suites; e2e `views` and `sdlc` | Sonnet, medium |

**Plan D: 2A** (5 tasks)

| # | Task | Model, effort |
| --- | --- | --- |
| D1 | `src/daemon/host-daemon.ts`; settings and trust change events; `test/daemon-host.test.cjs` | Sonnet, high |
| D2 | `ws.ts` channel handlers; `src/daemon/shell-ui.ts`; `DaemonCommands`; `test/daemon-shell-ui.test.cjs` (par with D1) | Sonnet, high |
| D3 | `src/daemon/project-core.ts`; `main.ts` and `projects.ts` events; MCP per trusted project; terminal env; `test/daemon-project-core.test.cjs` | Opus, high |
| D4 | Shell: `UiDialogs.tsx` and the `ui` channel client (par with D3) | Sonnet, medium |
| D5 | Both suites; fix | Sonnet, low |

**Plan E: 2B** (4 tasks)

| # | Task | Model, effort |
| --- | --- | --- |
| E1 | `prelude` in `squadPage`/`kanbanPage`; `view-bridge.ts`; `views.ts`; `/view/squad`, `/view/board`; `test/daemon-views.test.cjs` | Sonnet, high |
| E2 | `view-theme.css`, its route, `test/view-theme.test.cjs` (par with E1) | Sonnet, low |
| E3 | `ViewFrame.tsx`, `view-messages.ts`, `WebSquadSurface`, Squad and Board tabs; `test/view-messages.test.cjs` | Sonnet, high |
| E4 | Both suites; a by-hand look at both views in a browser, light and dark (reported, not tested) | Sonnet, low |

**Plan F: 2C** (6 tasks)

| # | Task | Model, effort |
| --- | --- | --- |
| F1 | 2.7 `test/view-escape.test.cjs` | Sonnet, medium |
| F2 | 2.8 `test/daemon-view-frame.test.cjs` (par) | Sonnet, medium |
| F3 | 2.9: the table of 8.1 as data, the dialogs decided by the reviewer (8.2), `test/view-messages-ask.test.cjs` | Opus, high |
| F4 | 2.1 and 2.5: `test/daemon-squad-flow.test.cjs`, `test/daemon-two-hosts.test.cjs` | Sonnet, high |
| F5 | 2.3, 2.4, 2.6 in `test/daemon-mcp.test.cjs`, `test/daemon-project-core.test.cjs` (par with F4) | Sonnet, medium |
| F6 | `README.md`, `CHANGELOG.md` (Unreleased: Squad and MCP in the web page; the new dialogs of 8.2 in the extension); update the design's table 2.2 numbers | Haiku, low |

0b changes nothing a user sees, except the new dialogs if the reviewer accepts part 8.2 for both hosts; then F3's dialogs need a CHANGELOG line for the extension too.

## 11. Risks to the extension

| # | Risk | What reduces it |
| --- | --- | --- |
| R1 | 24 test files drive `registerSquad`/`registerXdevMcp` with a stub `vscode`; a new adapter call the stub lacks fails them | `registerSquad` keeps its signature; `registerXdevMcp` keeps its signature in `mcp-vscode.ts`; the adapter uses only API the stubs already have where it can; each plan ends with a full `npm test` task |
| R2 | The split of 2,244 lines changes behaviour by accident (dialog texts, reply types, timing of `refresh`) | The dispatch and state building move as they are; texts are copied, not rewritten; C4 adds controller tests; e2e `views`, `sdlc` run after Plan C |
| R3 | `HostUi.input` with `validate` and `progress` with cancel differ in small ways from the direct calls (`ignoreFocusOut` defaults) | `keepOpen` only where the code sets `ignoreFocusOut: true` today; adapter tests |
| R4 | `HostWorkspace.folders()` returns every folder (`host-vscode.ts:49`), while `squad-settings.ts:196` and `mcp.ts:351` keep only `scheme === 'file'` | The callers keep the filter on the `uri`; or `HostFolder` gets a `local` flag. The task checks both |
| R5 | Pulling `command-agreement-read.ts`/`knowledge-read.ts` forward splits module state that today is one per window | One `Host` per window in VS Code, so one state as before; the command modules call the read modules with that `Host` |
| R6 | Removing the global `mcpControl()` for the controller while `ai-terminal.ts` and others still read it **[Unverified]** which | `mcp-vscode.ts` still calls `setMcpControl`; only the controller stops reading the global |
| R7 | New dialogs of part 8.2 in the extension change a habit (plan approval asks once more) | Reviewer decision (open question 5); a CHANGELOG line |
| R8 | `test/daemon-web-terminals.test.cjs` is load-sensitive (a team note, not checked here **[Unverified]**) | Rerun it alone on a timeout before calling it a failure |

## 12. Open questions for the reviewer

1. **`HostCommands`** as a new port of `Host` (part 1.2), with typed methods, instead of a generic `executeCommand(id)` or many `MessageView` methods. Recommended: yes; the design's table 3.2 gets a row.
2. **`HostUi` beyond the design's list**: `showText`, `pickFile`, `keepOpen`, `validate`; and for `watchMemory`, `node:fs.watch` in the core or a `HostWorkspace.watch`. Recommended: add the four to `HostUi`; `node:fs.watch` in the core.
3. **The allowlist's "never add one"** (`test/vscode-allowlist.test.cjs:8`): `mcp.ts` leaves the list only if its VS Code UI moves to a new `mcp-vscode.ts`, which must be added. The design's phase 3 end already counts "the VS Code views" on the list. Recommended: allow adding a VS Code view file in the same change that removes a larger file, and say so in the test's comment.
4. **Pulling forward** the read parts of `command-agreement-command.ts` and `knowledge-command.ts` from phase 3 (part 3.1). Without it, `squad-settings.ts` and `squad-host.ts` cannot leave the list. Recommended: yes.
5. **Which messages ask first** (part 8.2): the "ask in both hosts" group, and whether worker steps inside a worktree are exempt from check 2.9. Recommended: as 8.2.
6. **A core per open project, or per open trusted project**: the task brief says trusted; design 3.8 and 3.9 say a core per open project and MCP only when trusted. Recommended: the design's.
7. **MCP confirmation with no shell**: waits (design 3.9) while a modal `HostUi` request is refused (design 3.2). Recommended: both as written; the MCP confirmation is not a `HostUi` modal (part 6.3).
8. **`runOpen` under the daemon** (`vscode.openFolder`): runs `xdevAi.web.editorCommand` with the folder, or is refused when the setting is empty. Recommended: yes.

## 13. Changes while building

What was built follows the parts above, except:

| Part | As built | Why |
| --- | --- | --- |
| 2.1 | `HostUi.pickMany`, `PickItem.icon`, `report` of a progress, `HostWorkspace.name()` | The Squad files used them |
| 2.1 | `src/folder-watch.ts` over `node:fs.watch`, in the core | Question 2, as recommended |
| 4.3 | `XdevMcpCoreOptions.ask` (optional), `showWaiting(waiting, settled)`, `hostName` in the set-up texts | A waiting confirmation is a request of the page, which settles when any page answers |
| 5.1 | `SquadSurface.manageMcp()`; `receive(message, page)` with `page = { alive, reply }` | An answer goes to the frame that asked, and to none when it is gone |
| 6.2 | A question goes to every open page; the first answer settles it for all | A person has several tabs |
| 6.4 | The pool's quota of Claude accounts is read in the daemon (`AccountQuotas`) | Without it the pool chose without quota |
| 6.4 | A project that is not trusted can be looked at, and every message that acts is refused; losing the trust, or the project, stops its work and cancels its questions | Its views took every message: a worker and a worktree ran the project's hooks. VS Code does not start the extension there |
| 6.4 | What Squad asks by itself (the terms of shared accounts, the consent of the team board) is asked when a page shows Squad | With no page open the question was lost |
| 6.4 | The task a Board follows is kept per page | Two pages took it from each other |
| 6.4 | A yes on the page is recorded as `page` (`GateFrom`), shown as "xDev AI page" in the evidence file | It was recorded as given in VS Code |
| 7.1 | The kept state and the first theme travel in the fragment of the frame's address; the theme is `data-theme` on `<html>`; `prelude` is in `<head>`, before the view's style | The views read `getState()` while they load |
| 7.2 | A frame stays mounted while its tab is hidden, and gets the answer of its action there; when the connection is lost it is told so | A draft or a scroll position is kept; a view that gets no answer lets the person do nothing more |
| 7.2 | A text and a question show in the order they came | The draft of a teammate's stage was hidden behind the question about it |
| 7.2 | `pickFile` of the page is a field for a path that the daemon checks | A browser gives no path of a file |
| 8 | 2.3, 2.4 and 2.6 are in `test/daemon-project-core.test.cjs`; the environment of a real terminal is in `test/daemon-mcp.test.cjs` | One set-up for all three |
| 8 | `e2e/run-web-view.cjs` (`npm run test:browser`): the frames in Chrome | jsdom loads no frame, so the sandbox and its CSP had no test |
| 8.2 | The question about a plan says who approves its steps | The frame sends it with the approval |
| 8.1 | `workspace.approve` does not ask: approving Release commits the changelog in the worktrees of the runs, and comments on the issue only when that setting is on; it does not merge or push | Read in the code, as 8.2 asked |

**Found while building, not part of phase 2.** The service, worktree set-up and check commands of a project's own settings (`.vscode/settings.json`, the workspace file) need an
agreement that `command-agreement-command.ts` asks for and keeps; the design ports that file in phase 3. Until then the daemon reads every such command as not agreed to, and nothing on the
page or over its MCP server can agree: `xdev_squad_agree_commands` answers that it is not available. A step does not start where service or set-up commands wait, and the checks of a run
fail without running, so the Verify stage of such a project cannot pass from the page. Commands at the user level need no agreement.
Run in the daemon: a project with set-up and check commands of its own reads both as `needed`, and a user-level check list reads as `own`. What a step and the checks do then was read in `squad-run.ts` and `command-agreement.ts`, not run in the daemon.
