# xDev AI without VS Code: a local daemon and a web page design

Status: third revision. Phases 0a and 1 are built (preview, 0.41.0 and 0.42.0), except reopening terminal records after the pty host stopped (phase 1, check 8). Phases 2 to 4 are not built; the code plan of phase 2 (`2026-12-18-standalone-phase-2-plan.md`) waits for the reviewer. The reviewer's approval of this spec is not recorded here. The second revision answered an independent review of the first draft (d2fa980). This third one adopts what the code of phase 0a needed (branch `standalone/0a`, a065d2f, built and reviewed): the port shapes in part 3.2, the workspace key in part 3.8, and the bundling of `vscode-uri` in phase 1. The direction, a daemon and a web page, is unchanged.

The decision already taken (reviewer, 2026-12-12): xDev AI also runs as a standalone platform that does not need VS Code, as a local daemon (a Node.js process) plus a web UI in the browser, with terminals over node-pty and xterm.js. Not as an Electron or Tauri desktop app. One reason given: AI terminals inside VS Code can make the whole editor hang, and a separate process keeps them apart.

Related: `docs/specs/2026-12-12-ai-terminal-hang-design.md` (branch `diag/ai-terminal-hang`, d8a86e5): the quota status line of each Claude terminal, its measured load, and two fixes, a pre-check before node and at most 2 capturing terminals per account. Both apply under the daemon (part 3.6).

Read from: `origin/main` (98a3562); node-pty from the npm registry (1.1.0, `latest`, read 2026-12-12). A statement marked **[Unproven]** was not read, run, or measured here. One marked **[Inference]** follows from what was read but was not tried.

## Goal

A developer on Windows, macOS, or Linux runs one command, a browser tab opens at `http://127.0.0.1:<port>`, and there they:

1. open Claude Code, Codex, and Gemini CLI terminals under any of their accounts, see each account's quota, and keep the terminals running when the tab is closed or reloaded, and when the daemon restarts;
2. then run Squad (plan, workers in git worktrees, review, merge, verify) and the SDLC workflow, with the same state, rules, and MCP tools as the extension;
3. with VS Code closed, or open and unaffected by what the terminals do.

The extension keeps working. Both are hosts of one core.

## Non-goals

- A desktop app (Electron, Tauri) or an app store package.
- Exposing the daemon on the network. It listens on the loopback address only (part 3.10). Use from a phone goes through the paths that exist today (part 1.1). Changed on 2026-12-22: `docs/specs/2026-12-22-standalone-server-design.md` adds an SSH tunnel first and a public address later.
- An editor. The page shows files and diffs read-only, and offers to open a file in the editor the user names.
- The VS Code language model features: the `@xdev` chat participant, the Squad tools for VS Code's agent mode, and the API profiles as chat models (part 2).
- Merging the daemon with the operations web in `server/` (part 4).
- Sharing state with VS Code Remote (SSH, WSL, containers) workspaces (part 3.8).
- A second team server. The daemon serves one person on one computer.

## 1. Users

| User | What they need |
| --- | --- |
| A developer on Windows 10 1903 or newer (part 3.5), macOS, or Linux, with Node.js 20.3 or newer (as `engines.node` in `package.json` asks today) | Many AI terminals on several accounts, Squad runs, quotas, in one browser tab, without VS Code or beside it |
| The same developer, away from the computer | Approve and follow work from a phone (part 1.1) |
| A reviewer on a team | Nothing new: the operations web shows the daemon's runs as it shows the extension's (part 4) |

### 1.1 What a phone can already do

| Path | Where | What it gives |
| --- | --- | --- |
| Remote SDLC Review | `src/remote-review.ts`, `src/remote-review-command.ts` | Starts `claude --remote-control <name> --permission-mode <ask mode>` with xDev AI MCP. The reviewer drives the Lead session from claude.ai/code or the Claude app; approval tools (`approvalTools`) always ask. |
| The operations web as an app | `server/README.md` "On a phone", `server/public/sw.js`, `server/push.cjs` | Installable web app, push notifications when a plan, stage, question, step, merge, push, or deploy waits, and the yes on the page (V4, V5). |

Both work from the daemon once their hosts are ported (phase 3), so the daemon itself needs no remote access. A later opt-in remote mode is open question 5.

## 2. What ties the code to VS Code today

Measured on `origin/main` (98a3562): 89 files in `src/`, 27,015 lines. 63 files (17,399 lines) have no `import … from 'vscode'`; 26 files (9,616 lines) have one.

Of the 26, six import only types: `accounts.ts` (`SecretStorage`), and `squad.ts`, `squad-chat.ts`, `squad-customizations.ts`, `squad-memory.ts`, `squad-state.ts` (`Memento`). The compiled files of these six never load `vscode`. Compiling `src/` and following `require` calls gives: 20 files load `vscode` at run time, and one file without an import loads it through another: `mcp-accounts.ts` imports `highestUse` from `usage-status.ts`. So 68 of 89 files load without VS Code today.

The core already reaches the host through interfaces in several places: `WorkerHost` (`squad-chat.ts`, built by `squadHost` in `squad-host.ts`), `MessageView` (`squad-messages.ts`), `AccountHost` (`mcp-shared.ts`), `McpControl` (`mcp-control.ts`), and `FileMemento` (`squad-state.ts`), which already keeps Squad state in a JSON file shared by every window. Squad workers already run as child processes (`claude -p` in `squad-worker.ts`, `codex exec` in `squad-codex.ts`), not in VS Code terminals.

### 2.1 By kind of VS Code API

| Kind | Files | Replaced in the daemon by |
| --- | --- | --- |
| Terminal: `createTerminal`, `terminals`, `creationOptions.env`, `exitStatus.reason`, `onDidOpenTerminal`, `onDidCloseTerminal`, `registerTerminalProfileProvider`, `sendText`, `show` | `ai-terminal.ts`, `remote-review-command.ts`, `spec-kit-command.ts`, `squad-view.ts` (step terminal, resume session), `overview-command.ts` (events) | `HostTerminals` port (part 3.2); the pty host (part 3.5) |
| Webview: `createWebviewPanel`, `registerWebviewViewProvider`, `postMessage`, `onDidReceiveMessage`, `asWebviewUri`, `cspSource` | `squad-view.ts` (Squad view, Squad Board), `overview-command.ts`, `panel.ts`, `squad-messages.ts` | Pages built by the same pure builders (`squadPage`, `kanbanPage`, `overviewPage`) with the same `media/*.js`, in sandboxed frames with a bridge (part 3.4) |
| Tree view: `createTreeView`, `TreeItem`, `ThemeIcon` | `ai-terminal.ts` (Terminal Accounts), `extension.ts` (API Profiles) | An Accounts page |
| Status bar | `ai-terminal.ts`, `usage-status.ts`, `mcp.ts` | The page header: quota, MCP state |
| Commands: `registerCommand` (60 commands in `package.json`), `executeCommand` | 12 files register; `executeCommand` calls `workbench.action.openSettings`, `workbench.action.openWorkspaceSettingsFile`, `workbench.action.reloadWindow`, `workbench.trust.manage`, `vscode.diff`, `vscode.openFolder`, and xDev commands (`overview-command.ts:86`, `:91` among them) | HTTP actions and a command palette; the `workbench.*` and `vscode.*` ones get a page of their own (settings, trust, diff) or are dropped (reload) |
| Configuration: `getConfiguration`, `inspect`, `update` with `ConfigurationTarget`, `onDidChangeConfiguration` | 16 files, `overview-command.ts` (`:36`, `:46`) among them; `command-agreement-command.ts` reads `workspaceValue` and `workspaceFolderValue` per level | `HostSettings` port with the user, workspace, and folder levels (part 3.7) |
| Workspace: `workspaceFolders`, `workspaceFile`, `isTrusted`, `onDidGrantWorkspaceTrust`, `onDidChangeWorkspaceFolders`, `asRelativePath`, `name` | 13 files | `HostWorkspace` port: the open project and a trust list (part 3.8) |
| `workspaceState`, `globalState` (`Memento`), `SecretStorage` and `secrets.onDidChange` | `ai-terminal.ts` (open terminals), `command-agreement-command.ts` (agreements, hash key), `knowledge-command.ts`, `observe-command.ts` (consent, link), `mcp.ts` (token `mcp.token.v1`, `mcp.ts:36`), `notion-command.ts` (token), `extension.ts` (`Accounts`; `secrets.onDidChange` at `:235`), `squad-view.ts` (`secrets.onDidChange` at `:146`), types in six files | `HostStore` (Memento shape, file based) and `HostSecrets` with a change event (part 3.7) |
| Notifications, quick picks, input boxes, progress, modal dialogs | 16 files; `extension.ts` alone has 7 input boxes and 3 quick picks (API profiles) | `HostUi` port: a request the shell shows and answers (part 3.3) |
| Language model and chat API: `lm.registerTool`, `lm.registerLanguageModelChatProvider`, `chat.createChatParticipant` | `squad-tools.ts`, `chat-model-provider.ts`, `xdev-participant.ts` | Nothing. The MCP tools cover what `squad-tools.ts` offers an agent |
| File system and editor: `workspace.fs`, `openTextDocument`, `showTextDocument`, `activeTextEditor`, `textDocuments`, `showOpenDialog`, `showSaveDialog`, `env.clipboard`, `env.openExternal` | `ai-terminal.ts`, `squad-view.ts`, `squad-messages.ts`, `notion-command.ts`, `mcp.ts`, `observe-command.ts`, `extension.ts` (audit log file, `:227`), others | `node:fs` in the daemon; a read-only file and diff view; a file picker the daemon serves inside allowed roots; browser download and upload for account export and import; `navigator.clipboard`; `window.open`; "Open in editor" with a command the user sets |
| Extension and window life: `ExtensionContext` (`globalStorageUri`, `storageUri`, `extensionUri`, `asAbsolutePath`), `env.uiKind`, `env.remoteName`, `env.uriScheme`, `extensions.onDidChange`, `window.state`, `onDidChangeWindowState`, `createOutputChannel` | `extension.ts`, `ai-terminal.ts`, `squad-view.ts`, `stale-window.ts`, `usage-status.ts`, `mcp.ts`, `squad-messages.ts` | `HostPaths`; the page's `document.visibilityState` for focus; a version check for a stale page; the audit log page |

### 2.2 File by file

| File | Lines | What it uses | In the daemon | Ported in |
| --- | --- | --- | --- | --- |
| `accounts.ts` | 90 | `SecretStorage` type | Unchanged; given a `HostSecrets` | 3 |
| `ai-terminal.ts` | 724 | terminals and profile providers, `creationOptions.env` (terminal id `:186-191`, account removal `:415-421`), exit reasons (`:640-650`), accounts tree, status bar, 9 commands, dialogs, `workspaceState` (open terminals), `globalStorageUri`, `asAbsolutePath` (quota hook), `uiKind`, `remoteName`, save and open dialogs | Split: launch options (CLI, arguments, env, `.cmd` wrapping, quota hook, session resume) move to a pure `terminal-launch.ts`; the rest becomes the VS Code adapter and the daemon's terminal service | 0a |
| `chat-model-provider.ts` | 41 | `lm.registerLanguageModelChatProvider` | Not ported | |
| `command-agreement-command.ts` | 544 | settings `inspect` per level, `workspaceState`, `SecretStorage` (hash key), trust, dialogs | Logic over ports; a page lists the commands to agree to. **Built 2026-12-23** ([plan](2026-12-23-page-command-agreement-plan.md)): `command-agreement-ask.ts`, and the Project tab | 3 |
| `extension.ts` | 292 | activation, API Profiles tree, 7 input boxes, 3 quick picks, messages, `showTextDocument` (audit log), output channel, `secrets.onDidChange`, commands | Stays the VS Code entry; the daemon has its own entry (`src/daemon/main.ts`) | |
| `knowledge-command.ts` | 371 | settings write (workspace), `workspaceState`, quick pick, progress, trust | Logic over ports. **Built 2026-12-23** in `knowledge-manage.ts` ([plan](2026-12-23-team-store-plan.md)) | 3 |
| `mcp.ts` | 511 | settings read and write, `SecretStorage` (token), status bar, quick picks, clipboard, folder events, trust | Logic over ports; confirmations on the page (part 3.9); **built**: the core takes a `Host`, its VS Code menu and status bar are in `mcp-vscode.ts` (217) | 2 |
| `notion-command.ts` | 269 | `SecretStorage` (token), input boxes, open dialog, active editor | Logic over ports; "the open file" becomes a file chosen on the page | 3 |
| `observe-command.ts` | 897 | `workspaceState` (consent, decided ids), `SecretStorage` (link), `openExternal` (sign-in), `hostname()` as the machine label (`:153`), dialogs, settings write | Logic over ports; part 4. **Built 2026-12-23** in `observe-link.ts` ([plan](2026-12-23-team-store-plan.md)) | 3 |
| `overview-command.ts` | 135 | webview panel, terminal events, settings (`:36`, `:46`), `executeCommand` (`:86`, `:91`) | Overview page with `media/overview.js` | 3 |
| `panel.ts` | 209 | webview panel (chat with an API profile) | Chat page with `media/chat.js` | 3 |
| `remote-review-command.ts` | 324 | terminals and their exit reason, dialogs, `openExternal` | Over `HostTerminals` and `HostUi` | 3 |
| `spec-kit-command.ts` | 133 | `createTerminal`, `sendText`, `show`, quick pick | Over `HostTerminals` | 3 |
| `squad.ts`, `squad-chat.ts`, `squad-customizations.ts`, `squad-memory.ts`, `squad-state.ts` | 123, 986, 159, 127, 99 | `Memento` type | Unchanged; `Memento` becomes a local type of the same shape | 0a |
| `squad-host.ts` | 160 | settings, trust, one warning | Takes the `Host`; **built** | 2 |
| `squad-messages.ts` | 531 | `executeCommand` (10), modal warnings, `openExternal`, clipboard, `showTextDocument`, open dialog, `vscode.openFolder`, `uriScheme` | Over `HostUi`; `MessageView` is already an interface; **built** | 2 |
| `squad-settings.ts` | 552 | settings, trust, folders, workspace file (33 exported functions; imported only by `squad-host.ts`, `squad-messages.ts`, `squad-view.ts`) | Every function takes the `Host`; **built** | 2 |
| `squad-tools.ts` | 200 | `lm.registerTool` | Not ported | |
| `squad-view.ts` | 190 | webview view, Squad Board panel, 14 commands, settings write, `openTextDocument`, `vscode.diff`, step terminals, dialogs, window state, `secrets.onDidChange` (`:146`), `globalStorageUri` (`squad-state`, `squad-worktrees`, `squad-artifacts`, `team` at `:1166`, `:1194`), `storageUri` | Split: a host-free controller (the `MessageView` methods: merge, push, deploy, health, terminal step, team board) and two thin views, VS Code and web; **built**: the rest is `squad-controller.ts` (2,172) | 2 |
| `stale-window.ts` | 119 | `extensions.onDidChange`, window state | The page reloads itself when the daemon's version changes | 3 |
| `usage-status.ts` | 212 | status bar, window state, settings, trust; exports the pure `highestUse` and `planLabel` | Pure functions move to `account-usage.ts`, so `mcp-accounts.ts` stops loading `vscode`; the status becomes the page header | 0a |
| `xdev-participant.ts` | 108 | `chat.createChatParticipant` | Not ported; `xdev-chat.ts` (pure) can back a chat box later | |

### 2.3 Files without the import that still assume VS Code

| File | Assumption | What to do |
| --- | --- | --- |
| `terminal-profiles.ts` (`terminalProfileEnv`) | Returns `null` for a variable to remove, as VS Code's `TerminalOptions.env` reads it | The pty host removes those keys from a copy of `process.env` (node-pty's `env` takes `string \| undefined`) |
| `terminal-restore.ts` | `OpenTerminal.cwd` is a VS Code URI string; `sessionArguments` resumes Claude Code by id, Codex by `resume --last` per folder, and starts Gemini CLI anew (`:75-88`) | Kept; part 3.5 says what each provider gets back |
| `squad-settings.ts` `workspaceIdentity`, `squad-state.ts` `workspaceKey` | The identity is `Uri.toString()` of the workspace file or the first folder; its hash names the Squad state, worktree, artifact, and team folders | Part 3.8 |
| `mcp-settings.ts` | `settingTarget` returns `user` or `workspace`; the `application` scope | `HostSettings` keeps the same levels and scopes |
| `project-setup.ts`, `mcp-squad-project.ts` | Project settings are written to `.vscode/settings.json` | The daemon writes the same file, so a team shares settings with VS Code users |
| `mcp-shared.ts` | `confirmModes = ['vscode', 'client']`; texts say "a VS Code dialog" | `vscode` means "the host's own dialog"; texts name the host (below) |
| `squad-html.ts`, `kanban.ts`, `overview.ts`, `media/*.js`, `media/*.css` | `cspSource` of a webview; `acquireVsCodeApi()` (24 `postMessage`, 4 `getState`, 2 `setState` calls); 50 `--vscode-*` theme variables. The scripts in `media/` set text with `textContent`; none uses `innerHTML`, `outerHTML`, or `insertAdjacentHTML` | The bridge and a theme sheet (part 3.4) |
| `squad-chat.ts` | "Window" heartbeat: another window's run shows as running elsewhere | The daemon counts as one more window |
| `package.json` `contributes.configuration` | The schema of the 70 settings (8 `machine`, 2 `machine-overridable`, 1 `application`, 3 `resource`, 56 `window`) | The daemon reads it, plus its own schema file for the daemon-only settings (part 3.7) |
| Texts in 43 files | 131 lines say "VS Code", most of them to the user | A `hostName` term where the text means the host; left as is where it means the editor |

## 3. Architecture

### 3.1 Processes

```
browser tab (shell, 127.0.0.1:P)
  ├─ HTTP + WebSocket /ws  ─────────────► daemon (127.0.0.1:P)
  │                                         core: Squad, SDLC workflow, MCP, accounts, quota, audit
  │                                         Squad workers ── child_process ──► claude -p / codex exec
  │                                         │ control (small JSON messages, authenticated)
  ├─ WebSocket /term/<id>  ─────────────► pty host (127.0.0.1:Q, detached, outlives the daemon)
  │                                         node-pty ──► claude / codex / gemini / shell
  │                                         @xterm/headless mirror per terminal
  └─ sandboxed frames (opaque origin): Squad, Board, Overview, Chat ── postMessage ──► shell
```

- **Daemon.** One per user per computer (lock file and port file in the data folder). Holds the core, the HTTP and WebSocket server for the shell, the MCP servers, and Squad. Started by the `xdev-ai` command or a login item.
- **Pty host.** A detached process that owns every interactive terminal and serves terminal streams itself on its own loopback port. Terminal output never passes through the daemon, so heavy output does not delay the daemon's answers or Squad. It keeps running when the daemon stops or restarts; a new daemon connects to it again (part 3.5).
- **AI CLI children.** Terminals under the pty host; headless workers under the daemon, as today.
- **The shell page.** Static files from the daemon. It holds the session secret; the reused views run in sandboxed frames without it (part 3.4). Closing the tab ends nothing.

### 3.2 One core, two hosts

The extension keeps working, and both hosts run the same core. The core never imports `vscode`; it gets one `Host` object:

| Port | Shape | VS Code adapter | Daemon adapter |
| --- | --- | --- | --- |
| `HostSettings` | `get`, `inspect(key, folderUri?)` (default, user, workspace, folder values), `update(key, value, level, folderUri?)`, `onDidChange`. The folder level needs a folder URI: `inspect` without one has no folder value, and `update` at the folder level without one is rejected | `workspace.getConfiguration(section, folderUri)` | Part 3.7 |
| `HostWorkspace` | `folders()`, `workspaceFile()`, `identity()`, `trusted()`, `onDidChange`, which fires when the folders change and when trust is granted | `workspace.*`, `onDidChangeWorkspaceFolders`, `onDidGrantWorkspaceTrust` | The open project and the trust list (part 3.8) |
| `HostStore` | `workspaceState`, `globalState` (Memento shape) | `ExtensionContext` | `FileMemento` files |
| `HostSecrets` | `get`, `store`, `delete`, `onDidChange` | `ExtensionContext.secrets` | Part 3.7 |
| `HostUi` | `notify(level, text, { buttons, modal, detail })`; `pick(items, options)` with `matchOnDescription` and `matchOnDetail` among the options; `input`, `progress`, `openExternal`, `openFile(path, line)`, `showDiff`, `copy`. A host shows `detail` with a modal notice and may drop it otherwise | `window.*`, `env.*` | A request on the shell's WebSocket that the shell shows, never a frame. With no shell open, a modal request is refused with its reason, as a yes from the operations web is today |
| `HostTerminals` | `open(options)` → handle; `list()`; `find(id)`; `envOf(id)`; `closeWhere(predicate)`; `show(id, preserveFocus?)`; `sendText(id, text)`; `onDidOpen`, `onDidClose` with `exit: { code?, reason }`, reason one of `user`, `process`, `host`, `shutdown`. Details below the table | `window.createTerminal`, `creationOptions.env`, `exitStatus.reason` (`User`, `Process`, `Extension` map to `user`, `process`, `host`; others to `shutdown`) | The pty host (part 3.5) |
| `HostPaths` | data folder, project storage folder, `media/` file | `globalStorageUri`, `storageUri`, `asAbsolutePath` | Part 3.7 |

**`HostTerminals` in detail** (as built in phase 0a):

- `TerminalOptions` has, besides name, command, arguments, and environment: `transient`, meaning the core reopens the terminal itself, which the VS Code adapter maps to `isTransient`; and `cwdUri`, the folder as a URI string, which the VS Code adapter turns back into a `Uri` for `createTerminal` as before.
- A handle's `id` is opaque and made by the adapter; it is not stable across a restart. The stable key of an AI terminal is its `XDEV_AI_TERMINAL_ID` environment variable. A handle carries `env`, the environment it was created with, still readable after the terminal closed.
- `list`, `find`, `envOf`, and `closeWhere` include terminals whose program has ended but whose tab is still open: the quota slots of the hang design count them.
- `envOf(id)` gives the creation environment (`XDEV_AI_TERMINAL_ID`, `CLAUDE_CONFIG_DIR`, `XDEV_AI_QUOTA_SLOT`).
- `closeWhere(predicate)` takes a predicate over the creation environment, closes every terminal it accepts (for removing an account, `ai-terminal.ts:415-421`), and returns how many it closed.
- `show(id, preserveFocus?)` brings the terminal forward, and keeps the focus where it is when asked.

**When a terminal is forgotten.** As in the extension today (`ai-terminal.ts:640-650`): a terminal record is removed when the terminal ends with `user` (closed on the page), `process` (its CLI ended), or `host` (the core closed it, for example when its account is removed). It is kept with `shutdown`: the pty host stopped (update, `xdev-ai stop --terminals`, crash, sign-out of the computer). A daemon that stops while the pty host runs ends no terminal.

The port is done in steps, each keeping `npm test` and `npm run test:host` (the e2e suites) green: phase 0a for what phase 1 needs, and the rest at the start of phases 2 and 3 (part 5).

Turned down: copying the core into a second package. Two copies of Squad would drift within weeks.

### 3.3 Transport

- **Shell to daemon: HTTP** for files and actions, `POST /api/<area>/<action>` with JSON; bodies up to 2 MB (8 MB for a shared artifact), as the operations web limits them.
- **Shell to daemon: one WebSocket** (`/ws`) per tab with channels `events` (state changes, coalesced to one message per 100 ms per kind), `ui` (`HostUi` requests and answers), and `view:<name>` (the bridge, part 3.4).
- **Shell to pty host: one WebSocket per shown terminal** (`/term/<id>` on port Q), binary frames out, input and resize in (part 3.5).
- **Daemon to pty host: control** on port Q (`/control`), JSON messages: open, close, list, resize policy, environment lookups, slot counts for the quota cap. Small and rare; no output goes this way. Authenticated as in part 3.10.
- The WebSocket server and the client in tests are the `ws` package (MIT), bundled with esbuild as `@modelcontextprotocol/sdk` is today (`scripts/bundle-mcp.cjs`). Node.js has no WebSocket server, and a client only in newer versions than the 20.3 floor, so neither side relies on the built-in one.

### 3.4 The page and the reused views

- **Shell.** Project switcher, tabs for terminals, Squad, Board, Overview, Accounts, Settings, Audit, a command palette, and every `HostUi` dialog. React with `@xdev-asia/ui`, bundled with esbuild (open question 8, decided).
- **Views in sandboxed frames.** Squad, Board, Overview, and API chat reuse the HTML of `squadPage`, `kanbanPage`, `overviewPage`, and `panel.ts` with the scripts in `media/`. Each is an `<iframe sandbox="allow-scripts allow-forms">` (no `allow-same-origin`, no `allow-popups`, no top navigation) loading `/view/<name>`, which the daemon also serves with `Content-Security-Policy: sandbox allow-scripts allow-forms; default-src 'none'; form-action 'none'; script-src 'nonce-…' http://127.0.0.1:P/media/; style-src http://127.0.0.1:P/media/`. (Changed on 2026-12-25: this list had no `allow-forms`, and a browser then fires no submit event, so **Send** and every other form of the Squad view did nothing. `form-action 'none'` keeps what the rule was for: a form sends nothing by itself.) The frame's origin is opaque: it cannot read the shell's storage, has no session secret, and its requests to the daemon are refused (part 3.10).
- **The bridge is the only channel.** A script in the frame defines `acquireVsCodeApi()`: `postMessage` goes to the shell with `window.parent.postMessage`; `getState` and `setState` keep a copy the shell holds per view. The shell takes a message only when `event.source` is that frame's window, checks its `type` against the list `receiveViewMessage` and the board handler accept, and sends it on `view:<name>`. Answers come back the same way. A frame cannot open a terminal stream, answer a `HostUi` dialog, or reach `/api`.
- **What a script injected into a view could still do**: send the messages that view can send, as in a VS Code webview today. A merge, a push, and a deploy ask through a dialog first (`mergeRun`, `pushRun`, `deployRun` in `squad-view.ts`); under the daemon that dialog is drawn by the shell, outside the frame, so a script in the frame cannot press it. Whether every other message that changes something (the 85 `case` labels of `squad-messages.ts` and the board's) asks first was not checked here **[Unproven]**; phase 2 lists them and adds a shell dialog to each that changes code, git, settings, or accounts without one.
- A theme sheet defines the 50 `--vscode-*` variables for a light and a dark theme.
- Terminals use `@xterm/xterm` (MIT) with the fit, web-links, and search add-ons.

### 3.5 Terminals

**Start.** The pty host runs `node-pty` with the `shellPath`, `shellArgs`, `cwd`, and `env` that `terminal-launch.ts` builds, as `ai-terminal.ts` does for VS Code today, including the PowerShell wrapper for a `.cmd` CLI and the quota status line (part 3.6). `TERM=xterm-256color`. `encoding: null`, so node-pty hands over raw bytes and never decodes.

**Windows.** node-pty 1.1.0 uses ConPTY when the Windows build is 18309 or newer and winpty below that (its `useConpty` documentation); its prebuilt files for `win32-x64` and `win32-arm64` also hold a `conpty.dll` and `OpenConsole.exe` for `useConptyDll`. The floor is therefore Windows 10 1903 (build 18362); an older build gets a message. Whether `useConptyDll: true` behaves better for Claude Code's screen is tried in phase 1 **[Unproven]**. ConPTY sends UTF-8 to node-pty whatever the console code page; a program that writes bytes in the OEM code page is converted by the console host **[Unproven]**; acceptance check 1.10 shows it with Vietnamese text.

**Bytes and frames.** Output is forwarded as bytes, cut into frames of up to 64 KB at most every 16 ms, without regard to character boundaries. The mirror and xterm.js in the page each decode UTF-8 across writes, so a character split over two frames is joined **[Unproven]**: xterm.js decoding a `Uint8Array` with state across `write` calls is read from memory, not here; acceptance check 1.9 tests it at a frame boundary. Input from the page is UTF-8 bytes (`TextEncoder`).

**Paste.** The page pastes with xterm.js `paste()`, which wraps the text in bracketed-paste marks when the program turned that mode on. The page removes `ESC [ 2 0 1 ~` from pasted text first, so pasted text cannot end the paste early. A paste above 1 MB is refused with a message.

**Size.** Each terminal has one size, set by the tab that typed into it last (on attach, the attaching tab proposes its size and becomes the owner only if no tab owns the terminal). A resize goes to the pty and to the mirror, which reflows; other tabs then get the mirror's screen at the new size and fit their view to it.

**Survives the tab.** Each terminal has a mirror in `@xterm/headless` (MIT). A tab that attaches, or attaches again after a reload, first gets the mirror's screen and scrollback from `@xterm/addon-serialize`, then live frames. **[Unproven]**: that the serialize add-on runs with the headless terminal; tried first in phase 1.

**Survives the daemon.** The pty host is started detached and keeps its terminals when the daemon stops, restarts, or updates. The new daemon reads the pty host's port from the data folder, proves itself (part 3.10), and lists its terminals again.

**When the pty host itself stops** (an update of the pty host, `xdev-ai stop --terminals`, a crash, the computer signs out or restarts): every terminal ends with reason `shutdown`, and whatever a CLI was doing at that moment, a turn in progress included, is lost. On the next start the records of `terminal-restore.ts` reopen each terminal: Claude Code continues its conversation by session id when one was saved; Codex continues the newest session of its folder, and a second Codex terminal of the same account and folder starts a new one; Gemini CLI starts a new session (`sessionArguments`, `terminal-restore.ts:75-88`). An update of the daemon alone does not stop the pty host; an update that changes the pty host waits until no terminal is open, or until the user agrees on the page.

**Scrollback and memory.** 5,000 lines per terminal by default (`xdevAi.web.scrollbackLines`, 500 to 50,000). A budget for all terminals (`xdevAi.web.terminalMemoryMb`, default 256) is counted as the sum over terminals of lines held × columns × 12 bytes, an estimate of the cell storage of xterm.js **[Unproven]**, plus bytes waiting to be parsed. Above the budget, the scrollback of the terminal shown least recently is cut first, oldest lines first; the screen itself is never cut. As a second guard, the pty host checks its resident memory every 10 seconds and halves the scrollback of every terminal while it is above 1 GB.

**Backpressure.** A slow tab cannot stall a CLI; a CLI is slowed only when the pty host itself cannot keep up:

1. The mirror's queue (bytes given to `write` and not yet parsed) is capped at 8 MB per terminal. Above it, the pty host calls `pty.pause()`, which stops reading and lets the CLI block on its own output, and `resume()` below 2 MB. Nothing is dropped from the mirror, so its screen stays right.
2. Only terminals a tab shows have a stream. Others send an activity mark at most once a second on the shell's `events` channel, through the daemon (a few bytes), and the screen when shown.
3. When a terminal WebSocket holds more than 1 MB unsent, the pty host stops sending live frames to that tab and drops them, and sends the mirror's screen again once less than 256 KB waits. Dropping for a tab never pauses the pty.
4. The daemon never sees terminal output, so neither of these delays HTTP answers or Squad.

**Limit.** 32 open terminals by default (`xdevAi.web.maxTerminals`).

The motivation (the editor hangs) is reported by the reviewer. The related hang design measured the quota status line as a heavy load that grows with busy terminals, but did not reproduce the hang and says its cause is not established. This design takes terminals and their drawing out of the editor's window; it does not by itself lower the status line's load, which runs on the computer either way (part 3.6). Load check 1.7 measures both.

### 3.6 The quota status line under the daemon

Every Claude terminal opened by `prepareTerminal` today gets `--settings media/claude-quota-settings.json`, whose `statusLine` runs `node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"`. Under the daemon this still happens, per terminal, through the shell Claude Code uses. The fixes of the hang design apply unchanged, because they are in pure code that `terminal-launch.ts` takes:

- Fix (a), the pre-check before node, is in the command of the settings file and does not depend on the host.
- Fix (b), at most `xdevAi.quotaCapture.terminalsPerAccount` (default 2) capturing terminals per account: `QuotaSlots` is built with `live` mapped to the pty host's terminals (`envOf` gives `XDEV_AI_QUOTA_SLOT` and `CLAUDE_CONFIG_DIR`), and `rebuild()` runs when a daemon connects to a pty host that kept its terminals. The registry lives in the pty host, so a daemon restart does not lose it.
- Under the daemon the cap holds per account across every project, since one daemon serves them all. Extension windows on the same computer still count apart (known limit 3 of the hang design).

The daemon's phase 1 builds after the hang design's code is merged, or carries its pure parts (`QuotaSlots`, `captureDecision`) itself.

### 3.7 Settings, state, and secrets

- **Data folder**: `%LOCALAPPDATA%\xdev-ai` on Windows, `~/Library/Application Support/xdev-ai` on macOS, `$XDG_DATA_HOME/xdev-ai` or `~/.local/share/xdev-ai` on Linux; `--data` overrides. Inside, as in the extension's global storage: `claude/`, `codex/`, `gemini/` (terminal accounts), `squad-state/`, `squad-worktrees/`, `squad-artifacts/`, `team/` (team board index), `audit/`, `launch-settings/`; and for the daemon only: `settings.json`, `state/`, `secrets.json`, `trust.json`, `sessions.json`, `daemon.json`, `ptyhost.json`, `daemon.key`.
- **Settings, three levels as in VS Code.** User: `settings.json` in the data folder. Workspace: `.vscode/settings.json` of a one-folder project, or the `settings` of the `.code-workspace` file. Folder: each folder's `.vscode/settings.json` in a multi-folder project. Read and written as JSON with comments (`jsonc-parser`, MIT), keeping comments. A `machine` or `application` setting is read from the user level only, as VS Code does, so a committed `.vscode/settings.json` cannot set `xdevAi.claudeExecutable`.
- **Schemas.** The 70 settings of `package.json`, plus a daemon-only schema file (`src/daemon/settings-schema.json`) for `xdevAi.web.*` (`scrollbackLines`, `terminalMemoryMb`, `maxTerminals`, `checkUpdates`, `editorCommand`). `package.json` is not changed, so VS Code's settings do not list settings that mean nothing there.
- **VS Code's user settings are not shared.** The daemon does not read VS Code's own user `settings.json`, so values set there (for example `xdevAi.claudeExecutable`, `xdevAi.squad.accountPool`) are not seen. `xdev-ai import-settings` copies the `xdevAi.*` keys from a VS Code user `settings.json` the user picks into the daemon's, once; the keys that name a program (`lockedSetting` in `mcp-settings.ts`: `*Executable`, `*Cli`) are listed and copied only when the user confirms each. Workspace and folder settings are shared, since both hosts read the same files.
- **State.** `workspaceState` and `globalState` are `FileMemento` files: `state/global.json` and `state/<workspace key>.json`. Squad state stays in `squad-state/<key>.json`.
- **Secrets** (API profiles, MCP tokens, operations web link, Notion token, the agreement hash key). Phase 1: `secrets.json` with mode `0600` (on Windows, the user-only ACL that `%LOCALAPPDATA%` passes down **[Inference]**). As built (`src/daemon/private-file.ts`), each private file on Windows (`daemon.key`, `sessions.json`, `secrets.json`, `state/terminals.json`) gets a protected DACL with one entry, full control for the user's SID: inherited entries are dropped, and so are explicit ones, such as the SYSTEM and Administrators entries an elevated creator's default DACL adds; any other result fails the write. Phase 4: the OS store through its command-line tool (`security` on macOS, `secret-tool` on Linux, DPAPI through PowerShell on Windows), with the file as fallback. VS Code's secret storage cannot be read from outside VS Code **[Inference]**, so API profiles are entered again once.
- **MCP tokens.** The extension keeps one token under `mcp.token.v1` (`mcp.ts:36`). The daemon keeps one per project, `mcp.token.v1:<workspace key>`, so a terminal of one project cannot call another project's server with its own token.
- **Using the extension's folder.** The daemon can use the extension's global storage as its data folder, so both hosts see the same terminal accounts and Squad runs (open question 2). It is found as `<user data>/User/globalStorage/xdev-asia.xdev-ai`, where `<user data>` is under `%APPDATA%` on Windows, `~/Library/Application Support` on macOS, and `~/.config` on Linux, in a folder named `Code`, `Code - Insiders`, `VSCodium`, or `Cursor`; a portable VS Code keeps it in `data/user-data` beside the program, and `--user-data-dir` moves it anywhere. **[Unproven]**: the folder names of VSCodium and Cursor, and that they install the extension under the same id, were not checked here. `--data` names one directly. Without it, the daemon shares the extension's folder by default (reviewer, 2026-12-12): when exactly one editor's folder holds `xdev-asia.xdev-ai` it takes that one; when several do, it lists them and asks for `--data`, and picks none; when none does, it uses its own folder (`chooseDataFolder` in `src/daemon/paths.ts`). The daemon-only files are then kept beside the extension's.

### 3.8 Projects instead of a VS Code workspace

- The page lists projects: a folder, or a `.code-workspace` file for several folders (read as VS Code reads it, so `workspaceRoots` and `labelRoots` give the same roots). Added by typing a path or with a folder picker the daemon serves under the user's home folder and drives.
- Each open project gets its own core instance (SquadChat, settings, MCP server), started when it is first opened. Several can be open at once; each is one "window" for `squad-chat.ts`.
- **Trust.** A project is untrusted until the user trusts it on the page (`trust.json`). Untrusted means what `isTrusted === false` means today: no checks, no workspace commands, no MCP server.
- **Workspace key.** The identity is built with `URI.file(path).toString()` from `vscode-uri` (MIT), the library VS Code's `Uri` comes from **[Inference]**, and hashed with `workspaceKey`. So that a folder gets the same key in both hosts, the path is taken as VS Code takes it, not made canonical: absolute, separators as the platform writes them, not resolved through symlinks or junctions. The helper (`daemonWorkspaceIdentity` in `src/workspace-key.ts`, phase 0a) strips a trailing separator itself, except from a root such as `C:\` or `/`. `vscode-uri` writes the drive letter in lower case, so `C:\…` and `c:\…` give one key. This was observed on Windows 11 with VS Code 1.150.0 by e2e check 0a.5, for folders opened from the command line only; opening from Explorer or the recent list, and Linux and macOS, were not checked **[Unproven]**. A folder reached by two paths (a symlink and its target) gets two keys in either host, as it does between two VS Code windows today; the Projects page warns when two of its projects have the same real path.
- **Remote workspaces.** In VS Code Remote (SSH, WSL, dev containers) the extension runs on the remote side and keeps its storage there; its identity is not a local `file` URI of this computer **[Inference]**. The daemon does not share state with such a workspace. A daemon started inside WSL serves the Linux side; whether a browser on Windows reaches it at `127.0.0.1` depends on WSL's localhost forwarding **[Unproven]**.

### 3.9 The MCP server

- Runs in the daemon, one per open, trusted project, from `mcp-transport.ts` unchanged: `127.0.0.1`, a 64-character token per project (part 3.7), the fixed port of `xdevAi.mcp.port` for the first project that takes it, and a free port for the others (the existing `portBusy` path).
- Terminals the daemon opens get `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN` of their project as today, so a `.mcp.json` written by **Set up for this folder** works in both hosts.
- With `xdevAi.mcp.confirmIn` = `vscode`, the confirmation shows in the shell; with no shell open it waits, and the shell shows it when one opens. `client` works as today.
- When VS Code and the daemon both open a project, both may start a server; the second gets a free port. Open question 1.

### 3.10 Security

The daemon and the pty host can start any program as the user, so they are guarded like a shell.

**No cookie.** Cookies ignore ports, and `SameSite` ignores ports too, so another program serving on any port of `127.0.0.1` is the same site and would receive a cookie. The shell therefore authenticates with a secret it holds in `sessionStorage`, which is per origin (scheme, host, and port), and sends it as `Authorization: Bearer <secret>` on every HTTP request and as a WebSocket subprotocol (`xdev.v1`, `xdev.auth.<secret>`) on every WebSocket, since a browser cannot add headers to a WebSocket. A page of another origin cannot read the secret, cannot send the header to the daemon without a CORS preflight that the daemon refuses, and cannot open an authenticated WebSocket. A sandboxed view frame has an opaque origin and no secret.

**Canonical origin.** Only `http://127.0.0.1:<P>` (and `:<Q>` for terminal streams). A request whose `Host` is not `127.0.0.1:<P>` or `127.0.0.1:<Q>` gets 421, which also stops DNS rebinding; `http://localhost:<P>/` is redirected to `http://127.0.0.1:<P>/` with the fragment kept, so storage is never split between two origins. The daemon listens on `127.0.0.1` only.

**Origin check.** Every request with a body and every WebSocket upgrade must carry `Origin: http://127.0.0.1:<P>`; the pty host accepts terminal WebSockets only with that origin too. Requests from a view frame carry `Origin: null` and are refused.

**Proving the daemon before a code is given out.** At its first start the daemon writes `daemon.key`, 32 random bytes, mode `0600`, in the data folder, which only this user can read. `xdev-ai open` then:

1. reads the port from `daemon.json` and `daemon.key`;
2. sends a random 32-byte challenge to `POST /local/hello`; the daemon answers with its own challenge and `HMAC-SHA256(key, "daemon" | port | client challenge | daemon challenge)`; the command checks it and refuses, with a warning that something else holds the port, when it does not match;
3. answers with `HMAC-SHA256(key, "client" | port | daemon challenge | client challenge)` and asks for a one-time code; the daemon checks it before it makes one;
4. opens `http://127.0.0.1:<P>/#code=<code>` in the browser.

A program of another user that holds the port cannot answer step 2, so it never gets a code. This holds only while no second program can listen on the same address and port at the same time; acceptance check 1.2 tries that on each platform **[Unproven]** for Windows, where port sharing between sockets depends on socket options. The daemon and the pty host prove themselves to each other the same way, with the same key, before control messages flow.

**The code and the session.** The code is 32 random bytes (256 bits) in base64url, good once, for 60 seconds, and only from the shell's origin. `POST /api/session` trades it for the session secret: 32 random bytes, kept by the daemon as a SHA-256 hash in `sessions.json`, so a daemon restart keeps it. A session ends after 12 idle hours or 7 days, or with **Sign out everywhere** on the Settings page. More than 10 failed trades in a minute make the endpoint refuse for a minute. A new tab gets the secret from an open tab of the same origin over `BroadcastChannel`, after the user confirms in the open tab; otherwise `xdev-ai open` gives it a code.

**Terminal stream tickets.** To attach to a terminal, the shell asks the daemon for a ticket: an HMAC of terminal id, tab, and a 30-second expiry, keyed with a key the daemon and the pty host agreed on over control. The pty host checks the ticket and the origin; it holds no session list itself.

| Threat | Guard |
| --- | --- |
| Another computer | `127.0.0.1` only; another address is refused in this version |
| A site in the browser (CSRF, cross-site WebSocket) | No cookie; the secret in a header or subprotocol; origin check; no CORS |
| Another program on another port of `127.0.0.1` | Different origin: cannot read `sessionStorage`; no cookie to receive |
| DNS rebinding | `Host` check, 421 |
| Another user of the computer squatting the port | Mutual HMAC with `daemon.key` before a code exists |
| Script injected into a view by run text, worker output, or a teammate's artifact | Opaque-origin sandboxed frames without the secret; the bridge only; dialogs in the shell; escape tests (check 2.7) |
| Script injected into the shell | `Content-Security-Policy` like the operations web's (`script-src 'self'`, no inline script), `frame-src 'self'`; the shell shows run text only as text |
| A teammate's committed settings | `machine` and `application` settings from the user level only; service, set-up, and check commands still need the agreement of `command-agreement.ts` |
| The MCP port | Its own token per project |

### 3.11 Package, start, and updates

- **Package.** **`@xdev-asia/ai-web`** (open question 3, decided 2026-12-15), a separate npm package built from this repository by `npm run pack:web` (`scripts/pack-web.cjs`, into `build/ai-web/`) and published by `.github/workflows/publish-web.yml` on a tag `ai-web-v<version>`; its version is the repository's. It holds `dist/daemon/{cli,main,pty-host-main}.js` (bundles; `cli.js` is the `xdev-ai` command, with a shebang), `dist/daemon/web/` (the page, `app.js` and `app.css`), `dist/workspace-key.js`, `media/`, `README.md`, `LICENSE`, `THIRD-PARTY-NOTICES.txt`, and a `package.json` that keeps `contributes.configuration` for the setting schemas: the daemon reads the scopes and schemas from the `package.json` beside `dist/` (`readScopes`), so keeping them there needed no change to the daemon. Runtime dependency: `@lydell/node-pty` only (open question 10, decided). The loader falls back to `node-pty` when it is installed, but `node-pty` is not a dependency of the package, so the fallback helps only a source checkout of this repository (where it is a dev dependency), not an install of the package; `ws`, `jsonc-parser`, `vscode-uri`, `@xterm/headless`, `@xterm/addon-serialize` are bundled with esbuild (ES module builds first: `jsonc-parser`'s main file is UMD and does not bundle). `vscode-uri` must be bundled: `tsc` does not bundle, the extension's VSIX is built with `--no-dependencies`, and `dist/workspace-key.js`, which requires it, is not loaded by the extension today, so nothing in the extension package shows that it is there; `@xterm/xterm` is bundled into the page. The extension package stays without runtime dependencies.
- **node-pty binaries (checked 2026-12-12; decided 2026-12-15).** The npm package `node-pty@1.1.0` holds prebuilt files for `darwin-arm64`, `darwin-x64`, `win32-arm64`, and `win32-x64` only. Its install script is `node scripts/prebuild.js || node-gyp rebuild`, so on Linux, and on any other platform, it compiles at install and needs Python 3, `make`, and a C++ compiler. The package therefore uses `@lydell/node-pty@1.2.0-beta.19`, whose `package.json` lists `optionalDependencies` for `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, and `win32-x64`: nothing is compiled at install, and a platform outside those six gets the loader's message (`src/daemon/node-pty.ts`: the platform and CPU, the six covered, where to report). An install with `--omit=optional` has no binary; the message says so. Running on Linux and macOS is **[Unproven]**: the package was run on Windows x64 only.
- **Start.** `npx @xdev-asia/ai-web` (no command, or only the options of `start`: `--data`, `--port`, `--no-open`) is `start`; any other option, with or without a command, prints the usage to standard error and exits 2, and `--version` prints the version. `start` starts the daemon (and the pty host, when none runs) when none runs and opens the page as in part 3.10. Commands: `start`, `stop` (the daemon; terminals keep running), `stop --terminals`, `status`, `open`, `import-settings`, `service install`, `service remove`, `update`. Default port 8790 (the operations web uses 8787 and its demo 8788); a busy port falls back to a free one, written to `daemon.json`.
- **Start at sign-in.** `service install`: a LaunchAgent in `~/Library/LaunchAgents` on macOS, a `systemd --user` unit on Linux, an entry under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` on Windows (no administrator rights). **[Unproven]**: tried on no system here.
- **Updates.** The daemon asks the npm registry once a day for a newer version (off with `xdevAi.web.checkUpdates`) and shows it on the page. `update` installs it and restarts the daemon when no Squad step works, or when the user says so; the pty host is restarted only as part 3.5 says. A page from an older daemon reloads itself.

## 4. The operations web (`server/`)

`server/` is a team site: one Node.js program without dependencies (`ops-server.cjs`, `store.cjs`, `library.cjs`, `push.cjs`, `value.cjs`), run on a server or Kubernetes, with password accounts, workspaces, roles, machine tokens, an installable app with push, and approvals that a computer offers. It never calls a computer, never runs a command, and never receives code, diffs, or prompts (`server/README.md`, "What is sent").

**Keep it separate.** The daemon is the other end of that link.

| | Operations web | Daemon |
| --- | --- | --- |
| Who | A team, many people with roles | One person on their own computer |
| Where | A server, reachable by the team | Loopback only |
| Power | Shows; says yes to offers | Runs programs, reads and writes code |
| Dependencies | None, `.cjs`, no build | `node-pty`, a build |

Merging them would put terminals on a team server or team sign-in on a computer. The web approvals design turned down the server calling a machine because "a listening port on a member's computer is a new way in"; a merged program would be that.

What is reused:

- The daemon is a **machine** of the operations web: `observe.ts` (pure) builds the payload, and the port of `observe-command.ts` sends it, takes the library, and carries out decisions as the extension does.
- The guards of `ops-server.cjs`: the origin check, the CSP header, body limits, and server-sent events where one-way is enough. Copied into `src/daemon/`, not shared: `server/` stays without a build. Its cookie sessions are not copied (part 3.10).
- The phone keeps using the operations web app and Remote SDLC Review (part 1.1).

**One computer, two machines.** A machine is known to the operations web by its token; its label is `hostname()` (`observe-command.ts:153`). The extension keeps its token in VS Code's secret storage, which the daemon cannot read, so the daemon connects as its own machine, labelled `<hostname> (xDev AI web)`. The site then lists two machines for the computer, each with its owner. When both hosts share the Squad state (open question 2), both would send the same runs. So only one host sends a project at a time: the sender writes `squad-state/<key>.observe.json` with its host and a heartbeat every 30 seconds, and the other host does not send that project while the heartbeat is under 90 seconds old. That needs a change in the extension too, made in phase 3.

## 5. Phases

Each phase ends with `npm test` and `npm run test:host` green; the checks are tests in `test/*.test.cjs` against `dist/` unless they say otherwise. Efforts are **estimates** for one developer working with Squad workers, not measured.

| Phase | Scope | Estimate (working days) |
| --- | --- | --- |
| 0a | Ports that phase 1 needs, in the extension; nothing changes for users | 5 to 7 |
| 1 | Daemon, pty host, terminals, accounts, quota, settings and trust pages, start with `npx` | 15 to 22 |
| 2 | Port of the Squad files (0b), then Squad view, Board, merge, push, deploy, SDLC workflow, MCP | 16 to 24 |
| 3 | Port of the other `*-command.ts` files (0c), then Overview, knowledge, command agreement, operations web link, Notion, Spec Kit, Remote SDLC Review, API chat, audit | 13 to 20 |
| 4 | Start at sign-in, OS secret store, updates | 5 to 8 |
| | Total | 54 to 81 |

### Phase 0a: the ports phase 1 needs

Built and reviewed on branch `standalone/0a` (a065d2f): `src/host.ts`, `src/host-types.ts`, `src/host-vscode.ts`, `src/terminal-launch.ts`, `src/workspace-key.ts`, with `test/host.test.cjs`, `test/host-vscode.test.cjs`, `test/vscode-allowlist.test.cjs`, `test/terminal-launch.test.cjs` (with a golden table), `test/workspace-key.test.cjs`, and the e2e suite `e2e/suite-workspace-key.cjs`. What the code needed is now in parts 3.2 and 3.8. The plan below is kept as the record of what it was built against.


New `src/host.ts` (`HostSettings`, `HostWorkspace`, `HostStore`, `HostPaths`, `HostTerminals`, and the `notify` and `pick` part of `HostUi`) and `src/host-vscode.ts`; `terminal-launch.ts` out of `ai-terminal.ts`; `highestUse` and `planLabel` into `account-usage.ts`; `Memento` as a local type in the six type-only files; `ai-terminal.ts` and `usage-status.ts` over the ports.

1. `npm test` and `npm run test:host` pass as before.
2. **Allowlist.** A test reads every file in `src/` and fails when a file that is not on a written list contains `from 'vscode'`, `import('vscode')`, or `require('vscode')`, type-only imports included. The list after 0a: `host-vscode.ts`, `extension.ts`, `ai-terminal.ts` (its VS Code part), `usage-status.ts` (its status bar part), `chat-model-provider.ts`, `squad-tools.ts`, `xdev-participant.ts`, and the files ported in phases 2 and 3 (part 2.2). Each later phase shortens the list.
3. **Load.** A loader test over `dist/` loads every module whose source file is not on the allowlist, with `require('vscode')` made to throw, and none throws. This catches only what loads at start; a `require` inside a function is caught by check 2.
4. **The VS Code adapter.** With a stub `vscode` module (as `test/mcp.test.cjs` makes one), the adapter maps `inspect` levels and `update` targets, passes `null` env values to `createTerminal`, maps exit reasons as part 3.2 says, finds terminals by environment for `envOf` and `closeWhere`, and turns `notify` with `modal` into `showWarningMessage` with `{ modal: true }`.
5. **Workspace key.** In an e2e suite (`npm run test:host`), the key the extension computes equals `daemonWorkspaceKey` for: a Windows drive path opened as `C:\…` and as `c:\…`, a path with a trailing separator, a path with spaces and non-ASCII letters, a symlinked folder (expected to differ from its target), and a `.code-workspace` file.
6. `terminal-launch.ts` gives, for the same profile and settings, the same `shellPath`, `shellArgs`, and `env` as `ai-terminal.ts` gave before (a table of cases, Windows `.cmd` among them).

### Phase 1: daemon, terminals, accounts, quota

The daemon bundles `vscode-uri` (part 3.11); check 16 shows it.


1. The daemon listens on `127.0.0.1` only; `Host: evil.example` gets 421; `Host: localhost:<P>` on `/` is redirected to `127.0.0.1`; a request with a body without the secret gets 401; with another `Origin`, 403; a WebSocket upgrade with another `Origin` or without the subprotocol secret is refused; a request with `Origin: null` is refused.
2. **The squatter.** A test server that holds the port and answers `/local/hello` with a wrong HMAC makes `xdev-ai open` refuse and open nothing. A second listener on `127.0.0.1:<P>` while the daemon listens fails, on Windows, macOS, and Linux.
3. A code works once; a second use, a use after 60 seconds, and a use from another origin fail; the eleventh failed trade within a minute is refused.
4. A terminal opened with a fake CLI sends its output over its WebSocket; input reaches the CLI. Without a valid ticket, or with an expired one, the pty host refuses the WebSocket.
5. A tab that closes and attaches again gets the earlier output first, then new output; scrollback is cut at the set number of lines.
6. **Backpressure.** A tab that reads nothing while a terminal writes 50 MB: the pty host keeps at most about 1 MB unsent for it, a second tab keeps getting output, and the CLI is not paused. With the mirror's parsing held back in the test, the pty is paused above 8 MB queued and resumed below 2 MB.
7. **Load.** Twenty terminals of one account, each running the load stand-in of the hang design (`e2e/fake-claude.cjs` with `XDEV_E2E_LOAD`, on branch `diag/ai-terminal-hang`, not yet on `main`: a redrawn screen every 100 ms and status line runs through the real settings file and shell), with `terminalsPerAccount` at 2 and at `-1`, for 60 seconds: the daemon answers `GET /api/health` within 200 ms at the 99th percentile, its event loop delay (`monitorEventLoopDelay`) stays under 50 ms at the 99th percentile, and the count of status line runs is reported for both settings. (Outside `npm test` if too slow there.)
8. **Daemon restart.** Stopping and starting the daemon while three terminals run leaves them running; the new daemon lists them, and a tab attaches again. Ending the pty host ends them with reason `shutdown`; their records stay, and the next start reopens a Claude terminal with `--resume <id>` (stand-in with a saved conversation), a Codex terminal with `resume --last`, and a Gemini terminal without session arguments.
9. **Bytes.** The stand-in writes `é` as its two bytes in two writes 50 ms apart, and `😀` split 1 + 3 at a 64 KB frame boundary; the mirror's serialized screen and a headless xterm.js fed the frames both show `é😀`.
10. **Windows.** On Windows 10 22H2 and Windows 11, run by hand before phase 1 ships and by a Windows job of `npm test` where one exists: the stand-in prints Vietnamese text and an emoji through ConPTY and they arrive as sent; a resize from 80×24 to 120×40 reaches the CLI (it prints its size) and the mirror has 120 columns; Claude Code itself draws its screen correctly after the resize (by hand). **Status (2026-12-15):** the part without a person is `test/daemon-windows.test.cjs`; it passed on Windows 11 (build 10.0.26300) only, with `@lydell/node-pty`. Windows 10 22H2 and the by-hand check of Claude Code after a resize are not done.
11. **Resize ownership.** Two tabs on one terminal: the size follows the tab that typed last; the other tab gets the screen at that size.
12. A terminal opened with an env value `null` does not have that variable; `closeWhere` on an account's `CLAUDE_CONFIG_DIR` ends exactly that account's terminals with reason `host`, and their records are removed.
13. **Paste.** A paste with `ESC [ 2 0 1 ~` inside arrives without it; a paste over 1 MB is refused.
14. **Quota.** The Accounts API lists, adds, renames, and removes accounts in the same folders as `TerminalProfiles`; a Claude quota sample file shows in the account's quota; with the cap at 2, a third Claude terminal of one account gets no quota `--settings`.
15. **Settings.** A `machine` setting in `.vscode/settings.json` is ignored; a workspace value wins over the user value; writing a value keeps a comment in the file; `import-settings` copies `xdevAi.*` keys and copies an `*Executable` key only when confirmed.
16. **Bundle.** The packed daemon, copied to a folder with no `node_modules` except `@lydell/node-pty` (and its platform package), starts, answers `GET /api/health`, opens a terminal, and `daemonWorkspaceKey` there gives the same key as in the tests (`test/daemon-package.test.cjs`).

### Phase 2: Squad and MCP

First 0b: `squad-settings.ts`, `squad-host.ts`, `squad-messages.ts`, `mcp.ts`, and the split of `squad-view.ts` over the ports, with the allowlist shortened.

1. Through the HTTP API and the bridge: a request, plan approval, a worker step with the fake CLI, review, and merge, ending with the run merged.
2. A modal `HostUi` request with no shell open is refused with its reason; with one open, the shell's answer reaches the caller.
3. MCP: `xdev_squad_status` answers with the project's token, and refuses the token of another project; a terminal of the project has its `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN`.
4. With `confirmIn` = `vscode`, a confirmation shows in a connected shell and the answer settles the tool call.
5. Two hosts on one state file: a run started by one shows as running elsewhere in the other (two `SquadChat` on one `FileMemento`).
6. An untrusted project starts no MCP server and runs no check.
7. **Escape.** Run titles, briefs, worker summaries and questions, step logs, and an artifact holding `<img src=x onerror=…>`, `</script><script>…`, `"'><svg onload=…>`, and `javascript:` links, rendered by `squadPage`, `kanbanPage`, and `overviewPage` with their `media/*.js` in jsdom (as `test/squad-webview.test.cjs` and `test/kanban.test.cjs` do): no element or attribute from the text is created, and no script runs.
8. **Frame isolation.** The `/view/<name>` response carries the sandbox CSP; a request from the frame to `/api` (origin `null`) is refused; a bridge message of a type the view does not send is dropped by the shell; a message from another window than the frame is dropped.
9. **Messages that change something.** A test lists every message type of the Squad view and the Board that changes code, git, settings, or accounts, and for each checks that it opens a shell dialog before it acts; a type missing from the list fails the test.

### Phase 3: the rest

First 0c: the other `*-command.ts` files, `observe-command.ts`, `panel.ts`, `stale-window.ts`, `overview-command.ts` over the ports; the allowlist then holds only `host-vscode.ts`, `extension.ts`, the VS Code views, and the three files that are not ported.

1. The tests of each feature's pure part pass as today; each port has a test with a stub `Host`.
2. The daemon connected to a real `ops-server.cjs` (as `test/observe-command.test.cjs` does for the extension) sends a picture as its own machine and carries out a `plan` decision.
3. With both hosts connected for one project on one state, only the host with the fresh heartbeat sends it; when that host stops, the other sends within 90 seconds.
4. Remote SDLC Review opens a terminal with `--remote-control` and the asking permission mode, given a fake `claude --help`.
5. A page whose daemon version changed reloads.

### Phase 4: install, secrets, updates

1. `service install --dry-run` prints the LaunchAgent, the systemd unit, and the registry entry for each platform.
2. A secret goes to the OS store where its tool exists and to the `0600` file otherwise; reading falls back the same way.
3. The update check against a stub registry shows a newer version and none for the same one; with the setting off it asks nothing. An update that changes only the daemon leaves the terminals running.
4. (By hand, once per platform) start at sign-in on Windows 10 and 11, macOS, and one Linux.

## 6. Options turned down

| Option | Why not |
| --- | --- |
| Electron | Ships a browser and Node.js per release (large downloads, its own update and signing work per platform) for what a browser tab already does. The reviewer chose the daemon |
| Tauri | A Rust shell plus a Node.js sidecar for the core and node-pty: two toolchains, and the terminals still need Node.js |
| VS Code for the web or code-server | Still the whole VS Code workbench in one tab: the terminals draw in the same page as the editor. The extension already runs there (`env.uiKind`, `remoteName` in `ai-terminal.ts`), so it stays available to whoever wants it |
| Keep only the extension | Does not meet the goal: no use without VS Code, and terminals stay in the editor's window |
| A second copy of the core for the daemon | Drift between two Squads |
| A session cookie | Shared with every program on `127.0.0.1` whatever its port (part 3.10) |
| Views in same-origin frames, or in the shell | A script injected through run text or an artifact would hold the session and reach the terminals |
| Terminal output through the daemon | Heavy output would compete with the daemon's answers and Squad in one process |
| The pty host as a child that ends with the daemon | Every daemon update or crash would end every terminal and every turn in progress |
| Server-sent events plus HTTP for terminals | Every keystroke a request; input and resize order harder to keep |
| Expose the daemon on the network with a password | Same power as an SSH login, guarded by a web page. The phone paths of 1.1 already exist |

## 7. Risks

| Risk | Effect | What reduces it |
| --- | --- | --- |
| `node-pty` 1.1.0 compiles on Linux (no prebuilt files), needing Python 3, `make`, and a C++ compiler | `npx` would fail on a Linux computer without them | The package uses `@lydell/node-pty`, which lists Linux binaries (open question 10, decided); a platform without one gets a clear message; the README. Whether the fork's Linux binaries run is **[Unproven]** |
| ConPTY: full-screen programs such as Claude Code may draw wrongly after a resize, and Windows builds differ **[Unproven]** | Garbled terminals on Windows | Floor at build 18362; checks 1.10 on Windows 10 and 11; try `useConptyDll` |
| Claude Code in VS Code's terminal may offer features tied to the editor that it lacks in another terminal. What they are, and whether they matter to users, is unknown: not checked here | Users may miss something in the daemon's terminals | Ask users in the preview of phase 1; keep the extension for whoever needs it; "Open in editor" for files |
| The ports touch 20 files that load `vscode`, `squad-view.ts` with 1,931 lines among them | Regressions in the extension | Done in three steps (0a, 0b, 0c), one file at a time, with `npm test`, `npm run test:host`, and adapter tests |
| A local server that runs programs | A site in the browser, another local program, another user, or a script in a view could run commands | Part 3.10, each guard with a check in phases 1 and 2 |
| Port sharing on Windows lets another program listen beside the daemon **[Unproven]** | A squatter could see the code in the URL | Check 1.2; if it fails, the code goes through a named pipe or a file only this user reads, and the page asks for it |
| Both hosts on one computer | Two MCP servers, two hosts on one Squad state, two machines on the operations web | The heartbeat of `squad-chat.ts`; `portBusy`; the send heartbeat (part 4); open questions 1 and 2 |
| The status line's load stays: the daemon moves terminals out of the editor, not the load off the computer | The computer stays busy with many Claude terminals | The fixes of the hang design (part 3.6); load check 1.7 |
| A detached pty host can be left running | Terminals and their programs run with no daemon and no page | `xdev-ai status` lists it; `stop --terminals`; the daemon starts or finds it at every start |
| Secrets in a file until phase 4 | An API key readable by anyone who reads the user's files | Mode `0600`; the OS store in phase 4; open question 4 |
| Two views to keep (webview and page) | Features land in one only | One set of `media/*.js` through the bridge |

## Files and symbols to change

- Phase 0a: new `src/host.ts`, `src/host-vscode.ts`, `src/terminal-launch.ts`; `src/account-usage.ts` (gets `highestUse`, `planLabel`); `src/ai-terminal.ts`, `src/usage-status.ts`, and the six files with `Memento` or `SecretStorage` types; `test/host.test.cjs`, `test/host-vscode.test.cjs`, `test/vscode-allowlist.test.cjs`, `test/terminal-launch.test.cjs`, an e2e suite for the workspace key.
- Phase 1: new `src/daemon/` (`main.ts`, `http.ts`, `ws.ts`, `auth.ts`, `pty-host.ts`, `terminals.ts`, `settings.ts`, `settings-schema.json`, `secrets.ts`, `projects.ts`, `cli.ts`), `web/` (shell, bridge, theme), `scripts/bundle-daemon.cjs`, the package's own `package.json`; tests `test/daemon-*.test.cjs`. The repository's `package.json` gets build scripts and dev dependencies only; its `contributes` is not changed.
- Phase 2: `src/squad-settings.ts`, `src/squad-host.ts`, `src/squad-messages.ts`, `src/mcp.ts`, `src/squad-view.ts` (split).
- Phase 3: the other files ported in part 2.2; `src/observe-command.ts` and the send heartbeat in both hosts.
- Every phase: `README.md`, `CHANGELOG.md`.

## Open questions

1. **Both hosts on one computer.** Recommended: both may run; the MCP server of a project runs in the host that opened it first. Later, the extension could become a client of the daemon, which would remove the duplicate; not in this plan.
2. **Shared data with the extension.** Recommended: the daemon offers the extension's global storage folder when it finds one (part 3.7), so accounts and runs are the same; API profiles, the MCP token, and links in VS Code's secret storage are entered again once, and VS Code's user settings are copied with `import-settings`. The other choice is a separate folder.
3. **Package name and where it is published.** **Decided (reviewer, 2026-12-15): `@xdev-asia/ai-web` on the public npm registry**, built by `scripts/pack-web.cjs` and published by `.github/workflows/publish-web.yml` on a tag `ai-web-v<version>`; the first publish is asked separately. (Was: for example `@xdev-asia/xdev-ai`.)
4. **Secrets in a `0600` file until phase 4.** Recommended: yes, with a note on the Settings page.
5. **A remote mode later** (TLS, pairing a phone with a code), or the phone stays with the operations web and Remote Control. Recommended: stay with them; revisit after phase 3. **Decided (reviewer, 2026-12-22):** `docs/specs/2026-12-22-standalone-server-design.md`.
6. **Language of the page.** **Decided (reviewer, 2026-12-15): English, kept**, as the extension and the views it reuses.
7. **The VS Code-only features** (the `@xdev` participant, the tools for VS Code's agent mode, API profiles as chat models) are left out of the daemon. Confirm.
8. **How the shell is built.** **Decided with the plan of step E, which the reviewer approved on 2026-12-14: React with `@xdev-asia/ui`**, bundled with esbuild into `dist/daemon/web/` (phase 1, step E). (Was: plain TypeScript bundled with esbuild, like `media/`.) The reused views of `media/` stay as they are, in sandboxed frames.
9. **Does phase 1 ship alone** as a preview before Squad? Recommended: yes.
10. **node-pty on Linux.** **Decided (reviewer, 2026-12-15): the package uses `@lydell/node-pty` pinned at `1.2.0-beta.19`**, a fork whose `package.json` lists prebuilt binaries for win32, darwin and linux on x64 and arm64 as optional dependencies, so nothing is compiled at install. The extension (`src/` outside `src/daemon/`) keeps `node-pty` 1.1.0. The pty host's loader (`src/daemon/node-pty.ts`) tries `@lydell/node-pty`, then `node-pty`, and when neither loads names the platform and CPU and where to report it; the daemon's pty tests skip or run on the library the loader picks, which in this repository is `@lydell/node-pty` (`test/daemon-node-pty.test.cjs` checks it). The `node-pty` fallback helps only a source checkout: it is not a dependency of the package. How the fork is kept, and whether its binaries run on a given Linux, are **[Unproven]** here (the package was run on Windows only). (Was: upstream node-pty compiled at install.)
11. **The pty host outlives the daemon.** Recommended: yes, as designed; the cost is a process that can be left running (risk table). The other choice is a child that ends with the daemon, losing every terminal and turn at each daemon update.
