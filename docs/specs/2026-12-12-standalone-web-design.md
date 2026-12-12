# xDev AI without VS Code: a local daemon and a web page design

Status: draft for the reviewer. Nothing here is approved yet.

The decision already taken (reviewer, 2026-12-12): xDev AI also runs as a standalone platform that does not need VS Code, as a local daemon (a Node.js process) plus a web UI in the browser, with terminals over node-pty and xterm.js. Not as an Electron or Tauri desktop app. One reason given: AI terminals inside VS Code can make the whole editor hang, and a separate process keeps them apart.

Read from: `origin/main` (98a3562). A statement marked **[Unproven]** was not read, run, or measured here. One marked **[Inference]** follows from what was read but was not tried.

## Goal

A developer on Windows, macOS, or Linux runs one command, a browser tab opens at `http://127.0.0.1:<port>`, and there they:

1. open Claude Code, Codex, and Gemini CLI terminals under any of their accounts, see each account's quota, and keep the terminals running when the tab is closed or reloaded;
2. then run Squad (plan, workers in git worktrees, review, merge, verify) and the SDLC workflow, with the same state, rules, and MCP tools as the extension;
3. with VS Code closed, or open and unaffected by what the terminals do.

The extension keeps working. Both are hosts of one core.

## Non-goals

- A desktop app (Electron, Tauri) or an app store package.
- Exposing the daemon on the network. It listens on the loopback address only (part 3.9). Use from a phone goes through the paths that exist today (part 1.1).
- An editor. The web page shows files and diffs read-only, and offers to open a file in the editor the user names.
- The VS Code language model features: the `@xdev` chat participant, the Squad tools for VS Code's agent mode, and the API profiles as chat models. They have no meaning outside VS Code (part 2).
- Merging the daemon with the operations web in `server/` (part 4).
- A second team server. The daemon serves one person on one computer.

## 1. Users

| User | What they need |
| --- | --- |
| A developer on Windows 10 1809 or newer, macOS, or Linux, with Node.js 20.3 or newer (as `engines.node` in `package.json` asks today) | Many AI terminals on several accounts, Squad runs, quotas, in one browser tab, without VS Code or beside it |
| The same developer, away from the computer | Approve and follow work from a phone (part 1.1) |
| A reviewer on a team | Nothing new: the operations web shows the daemon's runs as it shows the extension's (part 4) |

### 1.1 What a phone can already do

| Path | Where | What it gives |
| --- | --- | --- |
| Remote SDLC Review | `src/remote-review.ts`, `src/remote-review-command.ts` | Starts `claude --remote-control <name> --permission-mode <ask mode>` with xDev AI MCP. The reviewer drives the Lead session from claude.ai/code or the Claude app; approval tools (`approvalTools`) always ask. |
| The operations web as an app | `server/README.md` "On a phone", `server/public/sw.js`, `server/push.cjs` | Installable web app, push notifications when a plan, stage, question, step, merge, push, or deploy waits, and the yes on the page (V4, V5). |

Both work from the daemon unchanged once their hosts are ported (phase 3), so the daemon itself needs no remote access. A later opt-in remote mode is open question 5.

## 2. What ties the code to VS Code today

Measured on `origin/main` (98a3562): 89 files in `src/`, 27,015 lines. 63 files (17,399 lines) have no `import … from 'vscode'`; 26 files (9,616 lines) have one.

Of the 26, six import only types: `accounts.ts` (`SecretStorage`), and `squad.ts`, `squad-chat.ts`, `squad-customizations.ts`, `squad-memory.ts`, `squad-state.ts` (`Memento`). The compiled files of these six never load `vscode`. Compiling `src/` and following `require` calls gives: 20 files load `vscode` at run time, and one file without an import loads it through another: `mcp-accounts.ts` imports `highestUse` from `usage-status.ts`. So 68 of 89 files load without VS Code today.

The core already reaches the host through interfaces in several places: `WorkerHost` (`squad-chat.ts`, built by `squadHost` in `squad-host.ts`), `MessageView` (`squad-messages.ts`), `AccountHost` (`mcp-shared.ts`), `McpControl` (`mcp-control.ts`), and `FileMemento` (`squad-state.ts`), which already keeps Squad state in a JSON file shared by every window. Squad workers already run as child processes (`spawn` in `squad-worker.ts`, `squad-codex.ts`), not in VS Code terminals.

### 2.1 By kind of VS Code API

| Kind | Files | Replaced in the daemon by |
| --- | --- | --- |
| Terminal: `createTerminal`, `terminals`, `onDidOpenTerminal`, `onDidCloseTerminal`, `TerminalExitReason`, `registerTerminalProfileProvider`, `sendText` | `ai-terminal.ts`, `remote-review-command.ts`, `spec-kit-command.ts`, `squad-view.ts` (step terminal, resume session), `overview-command.ts` (events) | `HostTerminals` port; the daemon's pty host (part 3.5) |
| Webview: `createWebviewPanel`, `registerWebviewViewProvider`, `postMessage`, `onDidReceiveMessage`, `asWebviewUri`, `cspSource` | `squad-view.ts` (Squad view, Squad Board), `overview-command.ts`, `panel.ts`, `squad-messages.ts` | Web pages built by the same pure builders (`squadPage`, `kanbanPage`, `overviewPage`) with the same `media/*.js`, and a bridge for `acquireVsCodeApi` over the WebSocket (part 3.4) |
| Tree view: `createTreeView`, `TreeItem`, `ThemeIcon` | `ai-terminal.ts` (Terminal Accounts), `extension.ts` (API Profiles) | An Accounts page |
| Status bar | `ai-terminal.ts`, `usage-status.ts`, `mcp.ts` | The page header: quota, MCP state |
| Commands: `registerCommand` (60 commands in `package.json`), `executeCommand` | 12 files register; `executeCommand` calls `workbench.action.openSettings`, `workbench.action.openWorkspaceSettingsFile`, `workbench.action.reloadWindow`, `workbench.trust.manage`, `vscode.diff`, `vscode.openFolder`, and xDev commands | HTTP actions and a command palette in the page; the `workbench.*` and `vscode.*` ones get a page of their own (settings, trust, diff) or are dropped (reload) |
| Configuration: `getConfiguration`, `inspect`, `update` with `ConfigurationTarget`, `onDidChangeConfiguration` | 16 files; `command-agreement-command.ts` reads `workspaceValue` and `workspaceFolderValue` per level | `HostSettings` port with the user, workspace, and folder levels, and the 70 setting schemas of `package.json` (part 3.6) |
| Workspace: `workspaceFolders`, `workspaceFile`, `isTrusted`, `onDidGrantWorkspaceTrust`, `onDidChangeWorkspaceFolders`, `asRelativePath`, `name` | 13 files | `HostWorkspace` port: the project the page opened, and a trust list (part 3.7) |
| `workspaceState`, `globalState` (`Memento`), `SecretStorage` | `ai-terminal.ts` (open terminals), `command-agreement-command.ts` (agreements, hash key), `knowledge-command.ts`, `observe-command.ts` (consent, link), `mcp.ts` (token), `notion-command.ts` (token), `extension.ts` (`Accounts`), types in six files | `HostStore` (Memento shape, file based) and `HostSecrets` (part 3.6) |
| Notifications, quick picks, input boxes, progress, modal dialogs | 16 files | `HostUi` port: a request over the WebSocket that the page answers (part 3.3) |
| Language model and chat API: `lm.registerTool`, `lm.registerLanguageModelChatProvider`, `chat.createChatParticipant` | `squad-tools.ts`, `chat-model-provider.ts`, `xdev-participant.ts` | Nothing. The MCP tools already cover what `squad-tools.ts` offers to an agent |
| File system and editor: `workspace.fs`, `openTextDocument`, `showTextDocument`, `activeTextEditor`, `textDocuments`, `showOpenDialog`, `showSaveDialog`, `env.clipboard`, `env.openExternal` | `ai-terminal.ts`, `squad-view.ts`, `squad-messages.ts`, `notion-command.ts`, `mcp.ts`, `observe-command.ts`, `extension.ts`, others | `node:fs` in the daemon; a read-only file and diff view; a file picker the daemon serves inside allowed roots; browser download and upload for account export and import; `navigator.clipboard`; `window.open`; "Open in editor" with a command the user sets |
| Extension and window life: `ExtensionContext` (`globalStorageUri`, `storageUri`, `extensionUri`, `asAbsolutePath`), `env.uiKind`, `env.remoteName`, `env.uriScheme`, `extensions.onDidChange`, `window.state`, `onDidChangeWindowState`, `createOutputChannel` | `extension.ts`, `ai-terminal.ts`, `squad-view.ts`, `stale-window.ts`, `usage-status.ts`, `mcp.ts`, `squad-messages.ts` | `HostPaths` (data folder, the package's `media/`); the page's visibility (`document.visibilityState`) for focus; a version check of the daemon for a stale page; the audit log page |

### 2.2 File by file

| File | Lines | What it uses | In the daemon |
| --- | --- | --- | --- |
| `accounts.ts` | 90 | `SecretStorage` type | Unchanged; given a `HostSecrets` |
| `ai-terminal.ts` | 724 | terminals and profile providers, accounts tree, status bar, 9 commands, dialogs, `workspaceState` (open terminals), `globalStorageUri`, `asAbsolutePath` (quota hook), `uiKind`, `remoteName`, save and open dialogs | Split: launch options (CLI, arguments, env, `.cmd` wrapping, quota hook, session resume) move to a pure `terminal-launch.ts`; the rest becomes the VS Code adapter and the daemon's terminal service |
| `chat-model-provider.ts` | 41 | `lm.registerLanguageModelChatProvider` | Not ported |
| `command-agreement-command.ts` | 544 | settings `inspect` per level, `workspaceState`, `SecretStorage` (hash key), trust, dialogs | Logic over ports; the dialogs become a page that lists the commands to agree to |
| `extension.ts` | 292 | activation, API Profiles tree, output channel, commands | Stays the VS Code entry; the daemon gets its own entry (`src/daemon/main.ts`) |
| `knowledge-command.ts` | 371 | settings write (workspace), `workspaceState`, quick pick, progress, trust | Logic over ports |
| `mcp.ts` | 605 | settings read and write, `SecretStorage` (token), status bar, quick picks, clipboard, folder events, trust | Logic over ports; confirmations answered on the page (part 3.8) |
| `notion-command.ts` | 269 | `SecretStorage` (token), input boxes, open dialog, active editor | Logic over ports; "the open file" becomes a file chosen on the page |
| `observe-command.ts` | 897 | `workspaceState` (consent, decided ids), `SecretStorage` (link), `openExternal` (sign-in), dialogs, settings write | Logic over ports; the daemon is a machine of the operations web (part 4) |
| `overview-command.ts` | 135 | webview panel, terminal events | Overview page with `media/overview.js` |
| `panel.ts` | 209 | webview panel (chat with an API profile) | Chat page with `media/chat.js` |
| `remote-review-command.ts` | 324 | terminals and their exit reason, dialogs, `openExternal` | Over `HostTerminals` and `HostUi` |
| `spec-kit-command.ts` | 133 | `createTerminal`, `sendText`, quick pick | Over `HostTerminals` |
| `squad.ts`, `squad-chat.ts`, `squad-customizations.ts`, `squad-memory.ts`, `squad-state.ts` | 123, 986, 159, 127, 99 | `Memento` type | Unchanged; `Memento` becomes a local type of the same shape |
| `squad-host.ts` | 136 | settings, trust, one warning | Takes `HostSettings`, `HostWorkspace`, `HostUi` instead of `vscode` |
| `squad-messages.ts` | 420 | `executeCommand` (10), modal warnings, `openExternal`, clipboard, `showTextDocument`, open dialog, `vscode.openFolder`, `uriScheme` | Over `HostUi`; `MessageView` is already an interface |
| `squad-settings.ts` | 362 | settings, trust, folders, workspace file (33 exported functions; imported only by `squad-host.ts`, `squad-messages.ts`, `squad-view.ts`) | Every function takes a `Host` argument (part 3.2) |
| `squad-tools.ts` | 200 | `lm.registerTool` | Not ported |
| `squad-view.ts` | 1,931 | webview view, Squad Board panel, 14 commands, settings write, `openTextDocument`, `vscode.diff`, step terminals, dialogs, window state, `globalStorageUri`, `storageUri` | Split: a host-free controller (the `MessageView` methods: merge, push, deploy, health, terminal step) and two thin views, VS Code and web |
| `stale-window.ts` | 119 | `extensions.onDidChange`, window state | The page reloads itself when the daemon's version changes |
| `usage-status.ts` | 212 | status bar, window state, settings, trust; exports the pure `highestUse` and `planLabel` | Pure functions move to `account-usage.ts`, so `mcp-accounts.ts` stops loading `vscode`; the status becomes the page header |
| `xdev-participant.ts` | 108 | `chat.createChatParticipant` | Not ported; `xdev-chat.ts` (pure) can back a chat box later |

### 2.3 Files without the import that still assume VS Code

| File | Assumption | What to do |
| --- | --- | --- |
| `terminal-profiles.ts` (`terminalProfileEnv`) | Returns `null` for a variable to remove, as VS Code's `TerminalOptions.env` reads it | The daemon removes those keys from a copy of `process.env` before it starts the pty |
| `terminal-restore.ts` | `OpenTerminal.cwd` is a VS Code URI string | Keep the URI string; parse it with the same rules (`vscode-uri`, below) |
| `squad-settings.ts` `workspaceIdentity`, `squad-state.ts` `workspaceKey` | The identity is `Uri.toString()` of the workspace file or the first folder; its hash names the Squad state, worktree, and artifact folders | The daemon builds the identity with `URI.file(path).toString()` from `vscode-uri` (MIT), so a folder gets the same key in both hosts. **[Inference]**: equal strings; a test compares them (phase 0) |
| `mcp-settings.ts` | `settingTarget` returns `user` or `workspace`; the `application` scope | `HostSettings` keeps the same levels and scopes |
| `project-setup.ts`, `mcp-squad-project.ts` | Project settings are written to `.vscode/settings.json` | The daemon writes the same file, so a team shares settings with VS Code users |
| `mcp-shared.ts` | `confirmModes = ['vscode', 'client']`; texts say "a VS Code dialog" | A third value is not needed: `vscode` means "the host's own dialog"; texts name the host (below) |
| `squad-html.ts`, `kanban.ts`, `overview.ts`, `media/*.js`, `media/*.css` | `cspSource` of a webview; `acquireVsCodeApi()` (24 `postMessage`, 4 `getState`, 2 `setState` calls); 50 `--vscode-*` theme variables | The bridge and a theme sheet that defines those 50 variables (part 3.4) |
| `squad-chat.ts` | "Window" heartbeat: another window's run shows as running elsewhere | The daemon counts as one more window; no change |
| `package.json` `contributes.configuration` | The only schema of the 70 settings (8 `machine`, 2 `machine-overridable`, 1 `application`, 3 `resource`, 56 `window`) | The daemon reads the schemas and defaults from the same `package.json` |
| Texts in 43 files | 131 lines say "VS Code", most of them to the user | A `hostName` term ("VS Code" or "xDev AI") where the text means the host; left as is where it means the editor |

## 3. Architecture

### 3.1 Processes

```
browser tab(s) ── HTTP + one WebSocket ──► daemon (Node.js, 127.0.0.1)
                                            │  core: Squad, SDLC workflow, MCP server, accounts, quota, audit
                                            │  Squad workers ── child_process ──► claude -p / codex exec
                                            │
                                            └─ IPC ──► pty host (Node.js child)
                                                          node-pty ──► claude / codex / gemini / shell
                                                          @xterm/headless mirror per terminal
```

- **Daemon.** One per user per computer (a lock file and a port file in the data folder). It holds the core, the HTTP and WebSocket server, the MCP server, and Squad. Started by the `xdev-ai` command or a login item.
- **Pty host.** A child process that owns every interactive terminal, as VS Code's own pty host does. Heavy terminal output and a crash in node-pty do not stop the daemon from answering. The daemon starts it again when it ends; the terminals that were open are reopened with their session (part 3.5).
- **AI CLI children.** Terminals under the pty host; headless workers under the daemon, as today.
- **The page.** Static files from the daemon. Closing the tab ends nothing.

### 3.2 One core, two hosts

The extension keeps working, and both hosts run the same core. The core never imports `vscode`; it gets one `Host` object:

| Port | Shape | VS Code adapter | Daemon adapter |
| --- | --- | --- | --- |
| `HostSettings` | `get`, `inspect` (default, user, workspace, folder values), `update(key, value, level)`, `onDidChange` | `workspace.getConfiguration` | `settings.json` in the data folder plus `.vscode/settings.json` and the `.code-workspace` file (part 3.6) |
| `HostWorkspace` | `folders()`, `workspaceFile()`, `identity()`, `trusted()`, `onDidChange` | `workspace.*` | The open project and the trust list |
| `HostStore` | `workspaceState`, `globalState` (Memento shape) | `ExtensionContext` | `FileMemento` files |
| `HostSecrets` | `get`, `store`, `delete`, `onDidChange` | `ExtensionContext.secrets` | Part 3.6 |
| `HostUi` | `notify(level, text, buttons, modal)`, `pick`, `input`, `progress`, `openExternal`, `openFile(path, line)`, `showDiff`, `copy` | `window.*`, `env.*` | A request on the WebSocket; the page answers. With no page open, a modal request is refused with its reason, as a yes from the operations web is today |
| `HostTerminals` | `open(options)` → handle with `id`, `exit`, `sendText`, `dispose`; `list`; open and close events | `window.createTerminal` | The pty host |
| `HostPaths` | data folder, project storage folder, `media/` file | `globalStorageUri`, `storageUri`, `asAbsolutePath` | Data folder (part 3.6), package folder |

Order of work (phase 0): move pure helpers out (`usage-status.ts` → `account-usage.ts`, launch options → `terminal-launch.ts`); add `src/host.ts` with the ports and `src/host-vscode.ts` with the VS Code adapter; then change `squad-settings.ts`, `squad-host.ts`, `squad-messages.ts`, the `*-command.ts` files, `mcp.ts`, and `squad-view.ts` one at a time to take a `Host`. Every step keeps `npm test` and `node e2e/run.cjs` green. A test then loads every core module with `require('vscode')` made to throw.

Turned down: copying the core into a second package. Two copies of Squad would drift within weeks.

### 3.3 Transport

- **HTTP** for the page's files and for actions: `POST /api/<area>/<action>` with JSON, one per command of the palette and per button. Answers are JSON. Bodies up to 2 MB (8 MB for a shared artifact), as the operations web limits them.
- **One WebSocket** (`/ws`) per tab, with channels:
  - `events`: state changes (runs, terminals, quota, MCP state), coalesced to at most one message per 100 ms per kind;
  - `term:<id>`: terminal output as binary frames, input and resize the other way;
  - `ui`: `HostUi` requests and the answers;
  - `view:<name>`: the webview bridge (part 3.4).
- The WebSocket server is the `ws` package (MIT), bundled with esbuild as `@modelcontextprotocol/sdk` is today (`scripts/bundle-mcp.cjs`). Node.js has a WebSocket client but no server. **[Unproven]** for Node.js 20 and 22: checked from memory, not here.

### 3.4 The page

- A shell with a project switcher, tabs for terminals, Squad, Board, Overview, Accounts, Settings, Audit, and a command palette.
- Squad, Board, Overview, and API chat reuse the HTML of `squadPage`, `kanbanPage`, `overviewPage`, and `panel.ts`, and the scripts in `media/`. Each runs in an `<iframe>` of the same origin with a small script that defines `acquireVsCodeApi()`: `postMessage` goes to `view:<name>` on the WebSocket, `getState` and `setState` use `sessionStorage`. On the daemon, the message goes to the same `receiveViewMessage` (`squad-messages.ts`) and board handler. So one set of view scripts serves both hosts.
- A theme sheet defines the 50 `--vscode-*` variables for a light and a dark theme.
- Terminals use `@xterm/xterm` (MIT) with the fit, web-links, and search add-ons.

### 3.5 Terminals

- **Start.** The pty host runs `node-pty` with the same `shellPath`, `shellArgs`, `cwd`, and `env` that `ai-terminal.ts` builds for VS Code today, including the PowerShell wrapper for a `.cmd` CLI and the quota hook (`media/claude-quota.cjs`). On Windows, node-pty uses ConPTY (Windows 10 1809 or newer). `TERM=xterm-256color`.
- **Survives the tab.** Each terminal has a mirror in `@xterm/headless` in the pty host. A tab that attaches, or attaches again after a reload, first gets the mirror's screen and scrollback (serialize add-on), then the live output. **[Unproven]**: that the serialize add-on runs with the headless terminal; to be tried first in phase 1.
- **Survives the daemon.** It does not: the pty host ends with the daemon. The terminal records of `terminal-restore.ts` are kept, so the next start reopens each Claude Code terminal with its session (`sessionArguments`), as VS Code does with `xdevAi.restoreTerminals`.
- **Scrollback.** 5,000 lines per terminal by default (new setting `xdevAi.web.scrollbackLines`, 500 to 50,000), and a budget for all terminals together (256 MB by default); above it, the scrollback of the terminal that was looked at least recently is cut first.
- **Backpressure.** A slow page cannot stall a CLI, and a busy CLI cannot stall the page:
  1. The pty is never paused. The mirror reads all output, so the CLI never waits on the browser.
  2. Output of a terminal is sent in frames of up to 64 KB, at most every 16 ms.
  3. Only terminals a tab shows get the stream. Others get an activity mark at most once a second, and the screen when shown.
  4. When a tab's WebSocket holds more than 1 MB unsent, the daemon stops the stream to that tab and sends the screen again when less than 256 KB waits.
  5. The pty host and the daemon are separate processes, so parsing output does not delay HTTP answers or Squad.
- **Size and input.** The tab that typed last sets the size. Two tabs on one terminal see the same screen.
- **Limit.** 32 open terminals by default (`xdevAi.web.maxTerminals`).

The motivation (the editor hangs) is reported by the reviewer and was not measured here **[Unproven]**. Possible causes are the VS Code window drawing many busy terminals, or work in the extension host; `squad-state.ts` and `squad-view.ts` call synchronous file functions (`readFileSync`, `writeFileSync`, `statSync`, and others) on the extension host. This design moves both out of the editor. Phase 1 measures the daemon under load (acceptance check 1.7).

### 3.6 Settings, state, and secrets

- **Data folder**: `%LOCALAPPDATA%\xdev-ai` on Windows, `~/Library/Application Support/xdev-ai` on macOS, `$XDG_DATA_HOME/xdev-ai` or `~/.local/share/xdev-ai` on Linux; `--data` overrides. Folders inside follow the extension's global storage: `claude/`, `codex/`, `gemini/` (terminal accounts), `squad-state/`, `squad-worktrees/`, `squad-artifacts/`, `audit/`, `launch-settings/`.
- **Settings, three levels as in VS Code.** User: `settings.json` in the data folder. Workspace: `.vscode/settings.json` of a one-folder project, or the `settings` of the `.code-workspace` file. Folder: each folder's `.vscode/settings.json` in a multi-folder project. Read and written as JSON with comments (`jsonc-parser`, MIT), keeping the user's comments. A `machine` or `application` setting is read from the user level only, as VS Code does; so a committed `.vscode/settings.json` cannot set `xdevAi.claudeExecutable`. A Settings page is built from the schemas in `package.json`.
- **State.** `workspaceState` and `globalState` are `FileMemento` files: `state/global.json` and `state/<workspace key>.json`. Squad state stays in `squad-state/<key>.json`.
- **Secrets** (API profiles, MCP token, operations web link, Notion token, the agreement hash key). Phase 1: `secrets.json` in the data folder, created with mode `0600` (on Windows, the folder's default ACL of the user's profile). Phase 4: the OS store through its command-line tool (`security` on macOS, `secret-tool` on Linux, DPAPI through PowerShell on Windows), with the file as fallback. VS Code's secret storage cannot be read from outside VS Code **[Inference]**, so API profiles are not shared between the two hosts (open question 2).
- **With the extension on the same computer.** The daemon can use the extension's global storage folder as its data folder (`--data <path>` or a found default), so both hosts see the same terminal accounts and Squad runs. `FileMemento` already re-reads the file and watches for changes, and the heartbeat of `squad-chat.ts` shows the other host's run as running elsewhere. Open question 2.

### 3.7 Projects instead of a VS Code workspace

- The page lists projects: a folder, or a `.code-workspace` file for several folders (read as VS Code does, so `workspaceRoots` and `labelRoots` give the same roots). Added by typing a path or with a folder picker that the daemon serves under the user's home folder and drives.
- Each open project gets its own core instance (SquadChat, settings, MCP server), started when it is first opened. Several can be open at once; each is one "window" for `squad-chat.ts`.
- **Trust.** A project is untrusted until the user trusts it on the page; the trust list is in the data folder. Untrusted means what `isTrusted === false` means today: no checks run, no workspace commands, no MCP server.
- The workspace key is computed as in 2.3, so a folder opened in VS Code and in the daemon shares its Squad state.

### 3.8 The MCP server

- Runs in the daemon, one per open, trusted project, from `mcp-transport.ts` unchanged: `127.0.0.1`, a 64-character token, the fixed port of `xdevAi.mcp.port` for the first project that takes it and a free port for the others (the existing `portBusy` path).
- Terminals the daemon opens get `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN` as today, so a `.mcp.json` written by **Set up for this folder** works in both hosts.
- With `xdevAi.mcp.confirmIn` = `vscode`, the confirmation shows on the page; with no page open it waits, and the page shows it when one opens. `client` works as today.
- When VS Code and the daemon both open one project, both may start an MCP server; the second gets a free port. Which one a client reaches depends on the port it was given. Open question 1.

### 3.9 Security

The daemon can start any program as the user, so it is guarded like a shell:

| Threat | Guard |
| --- | --- |
| Another computer | Listens on `127.0.0.1` (and `::1`) only. Another address is refused in this version. |
| A web site in the same browser (CSRF, cross-site WebSocket) | Every request needs the session cookie (`HttpOnly`, `SameSite=Strict`); every change and the WebSocket upgrade need `Origin` equal to the daemon's own origin; HTTP changes also need the page's own header, as `ownPage` in `server/ops-server.cjs` does |
| DNS rebinding | `Host` must be `127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`; otherwise 421 |
| Another user of the same computer | The cookie comes from a one-time code: `xdev-ai open` prints or opens `http://127.0.0.1:<port>/#code=<code>`; the page trades the code for the cookie once, within 60 seconds. The long-lived token is in the data folder with mode `0600` and is never in a URL |
| Script injection in the page | `Content-Security-Policy` like the operations web's (`script-src 'self'`, no inline script), with `frame-ancestors 'self'` instead of `'none'` for the view frames; text from runs and workers is shown as text |
| A teammate's committed settings | `machine` and `application` settings from the user level only; service, set-up, and check commands still need the agreement of `command-agreement.ts` |
| The MCP port | Its own token, unchanged |

### 3.10 Package, start, and updates

- **Package.** A separate npm package built from this repository (name: open question 3), with `dist/daemon/`, `dist/web/`, `media/`, and `package.json` for the setting schemas. Runtime dependency: `node-pty` only; `ws`, `jsonc-parser`, `vscode-uri`, `@xterm/headless` are bundled; `@xterm/xterm` is bundled into the page. The extension package stays without runtime dependencies.
- **Start.** `npx <package>` starts the daemon if it is not running and opens the page. Commands: `start`, `stop`, `status`, `open`, `service install`, `service remove`, `update`. Default port 8790 (the operations web uses 8787 and its demo 8788); a busy port falls back to a free one, written to the port file.
- **Start at sign-in.** `service install`: a LaunchAgent in `~/Library/LaunchAgents` on macOS, a `systemd --user` unit on Linux, and an entry under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` on Windows (no administrator rights). **[Unproven]**: tried on no system here.
- **Updates.** The daemon asks the npm registry once a day for a newer version (off with `xdevAi.web.checkUpdates`) and shows it on the page. `update` installs it and restarts the daemon when no Squad step works, or when the user says so; terminals reopen with their sessions. A page from an older daemon reloads itself.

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

- The daemon is a **machine** of the operations web: `observe.ts` (pure) builds the payload, and the port of `observe-command.ts` sends it, takes the library, and carries out decisions as the extension does. A team sees daemon runs and extension runs alike.
- The guards of `ops-server.cjs`: the own-page header and origin check, the CSP header, `HttpOnly` `SameSite=Strict` cookies, body limits, and server-sent events where one-way is enough. Copied into `src/daemon/`, not shared: `server/` stays without a build.
- The phone keeps using the operations web app and Remote SDLC Review (part 1.1).

## 5. Phases

Each phase ends with `npm test` green; the checks below are tests in `test/*.test.cjs` against `dist/`, unless they say otherwise. Efforts are **estimates** for one developer working with Squad workers, not measured.

### Phase 0: host ports in the extension (no change a user sees)

Ports, the VS Code adapter, and the files of 2.2 changed to take a `Host`. Estimate: 8 to 12 working days.

1. `npm test` and every `node e2e/run.cjs` suite pass as before.
2. A test loads every module of `dist/` except the VS Code adapters, `extension.js`, `chat-model-provider.js`, `squad-tools.js`, and `xdev-participant.js` with `require('vscode')` made to throw, and none throws.
3. `SquadChat` runs a plan to a finished run with a stub `Host` and the fake worker (`e2e/fake-claude.cjs`).
4. The workspace key from `vscode-uri` equals the extension's for a Windows drive path, a path with spaces and non-ASCII letters, and a `.code-workspace` file (the extension's values are taken in an e2e suite).

### Phase 1: daemon, terminals, accounts, quota

The daemon, the pty host, the page shell with terminals and the Accounts page (add, sign in, rename, disable, remove, export, import; quota per account), settings and trust pages, `npx` start. Estimate: 12 to 18 working days.

1. The daemon listens on `127.0.0.1` only; a request with `Host: evil.example` gets 421; a change without the page's header or with another `Origin` gets 403; a WebSocket upgrade with another `Origin` is refused; without the cookie, 401.
2. A one-time code gives a cookie once; the second use and a use after 60 seconds fail.
3. A terminal opened with a fake CLI sends its output over the WebSocket; input reaches the CLI; resize reaches the pty.
4. A client that closes and attaches again gets the earlier output first, then new output.
5. Scrollback is cut at the set number of lines.
6. A client that reads nothing while a terminal writes 50 MB: the daemon keeps at most about 1 MB unsent for it, and a second client keeps getting the output.
7. Twenty terminals each writing 1 MB/s: the daemon answers `GET /api/health` within 200 ms at the 99th percentile, measured with `monitorEventLoopDelay` and timed requests over 30 seconds. (Load check; may run outside `npm test` if it is too slow there.)
8. The Accounts API lists, adds, renames, and removes accounts in the same folders as `TerminalProfiles`; a Claude quota sample file shows in the account's quota.
9. A terminal opened with an env value `null` does not have that variable.
10. Settings: a `machine` setting in `.vscode/settings.json` is ignored; a workspace value wins over the user value; writing a value keeps a comment in the file.
11. Killing the pty host: the daemon keeps answering, starts it again, and lists the terminals as reopenable.

### Phase 2: Squad and MCP

Squad view, Board, run details and diffs, merge, push, deploy, the SDLC workflow, and the MCP server, with `HostUi` dialogs on the page. Estimate: 10 to 15 working days.

1. Through the HTTP API and the bridge: a request, plan approval, a worker step with the fake CLI, review, and merge, ending with the run merged.
2. A modal `HostUi` request with no page open is refused with its reason; with a page open, the page's answer reaches the caller.
3. MCP: `xdev_squad_status` answers with the project's token; without it, 401. A terminal of the project has `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN`.
4. With `confirmIn` = `vscode`, a confirmation shows to a connected page and the answer settles the tool call.
5. Two hosts on one state file: a run started by one shows as running elsewhere in the other (two `SquadChat` on one `FileMemento`).
6. An untrusted project starts no MCP server and runs no check.

### Phase 3: the rest

Overview, knowledge repository, command agreement page, operations web link (connect with the browser, send, library, decisions), Notion, Spec Kit, Remote SDLC Review, API profile chat, audit log page, stale page reload. Estimate: 10 to 15 working days.

1. The tests of each feature's pure part pass as today; each port has a test with a stub `Host`.
2. The daemon connected to a real `ops-server.cjs` (as `test/observe-command.test.cjs` does for the extension) sends a picture and carries out a `plan` decision.
3. Remote SDLC Review opens a pty with `--remote-control` and the asking permission mode, given a fake `claude --help`.
4. A page whose daemon version changed reloads.

### Phase 4: install, secrets, updates

`service install` and `remove`, the OS secret store, update check and `update`. Estimate: 5 to 8 working days.

1. `service install --dry-run` prints the LaunchAgent, the systemd unit, and the registry entry for each platform.
2. A secret written goes to the OS store where its tool exists, and to the `0600` file otherwise; reading falls back the same way.
3. The update check against a stub registry shows a newer version and none for the same one; with the setting off it asks nothing.
4. (Manual, once per platform) start at sign-in, ConPTY on Windows 10 and 11, macOS, and one Linux.

Total estimate: 45 to 68 working days.

## 6. Options turned down

| Option | Why not |
| --- | --- |
| Electron | Ships a browser and Node.js per release (large downloads, its own update and signing work per platform) for what a browser tab already does. The reviewer chose the daemon |
| Tauri | A Rust shell plus a Node.js sidecar for the core and node-pty: two toolchains, and the terminals still need Node.js |
| VS Code for the web or code-server | Still the whole VS Code workbench in one tab: the terminals draw in the same page as the editor, which is the hang this work wants to avoid. The extension already runs there (`env.uiKind`, `remoteName` in `ai-terminal.ts`), so it stays available to whoever wants it |
| Keep only the extension | Does not meet the goal: no use without VS Code, and terminals stay in the editor's window |
| A second copy of the core for the daemon | Drift between two Squads (part 3.2) |
| WebSocket only, no HTTP actions | Actions over HTTP are easy to test with `fetch`, and to guard with the header and origin checks; the WebSocket carries streams |
| Server-sent events plus HTTP for terminals | Every keystroke a request; resize and input order harder to keep |
| Expose the daemon on the network with a password | Same power as an SSH login, guarded by a web page. The phone paths of 1.1 already exist |

## 7. Risks

| Risk | Effect | What reduces it |
| --- | --- | --- |
| `node-pty` is a native module. Where no prebuilt binary fits the platform and Node.js version, it builds with node-gyp, which needs Python and a C++ toolchain (Visual Studio Build Tools on Windows). **[Unproven]**: which node-pty versions ship prebuilt binaries for which platforms | `npx` fails on a clean computer | Pin a node-pty version with prebuilt binaries for win-x64, win-arm64, darwin-x64, darwin-arm64, linux-x64, linux-arm64 (or a maintained fork that ships them); a clear message naming the missing toolchain; a CI job per platform |
| ConPTY on Windows: older builds of Windows 10 redraw and reflow differently, and full-screen TUIs such as Claude Code can draw wrongly after a resize **[Unproven]** | Garbled terminals on Windows | Windows 10 1809 as the floor; test Claude Code, Codex, and Gemini CLI on Windows 10 and 11 in phase 1; check whether node-pty's bundled `conpty.dll` option helps |
| Claude Code outside VS Code: when it runs in VS Code's terminal it can connect to the editor (diffs opened in the editor, the selection and open file as context, diagnostics). **[Unproven]** here; from Claude Code's documentation as remembered | Users lose editor features they rely on | Say so on the page and in the README; "Open in editor" for files; users who want it keep the extension |
| The phase 0 refactor touches 20 files that load `vscode`, `squad-view.ts` with 1,931 lines among them | Regressions in the extension | One file per step, with `npm test` and the e2e suites green after each; no behaviour change in phase 0 |
| A local web server that runs programs | A site in the browser, DNS rebinding, or another local user could run commands | The guards of 3.9, each with a test in phase 1 |
| Both hosts on one computer | Two MCP servers, two hosts working one Squad state | The heartbeat of `squad-chat.ts`; `portBusy`; open question 1 |
| Many busy terminals still slow the tab or the pty host | The hang moves to the browser | Only shown terminals stream; frames coalesced; separate pty host; load check 1.7 |
| Secrets in a file until phase 4 | An API key readable by anyone who reads the user's files | Mode `0600`; the OS store in phase 4; open question 4 |
| Two views to keep (webview and page) | Features land in one only | One set of `media/*.js` through the bridge; new views written once against the bridge |

## Files and symbols to change

Phase 0: new `src/host.ts`, `src/host-vscode.ts`, `src/terminal-launch.ts`; `src/account-usage.ts` (gets `highestUse`, `planLabel`); the 20 files that load `vscode` (2.2); `test/host.test.cjs`, `e2e/suite.cjs` (the workspace key). Phase 1 and on: new `src/daemon/` (`main.ts`, `http.ts`, `ws.ts`, `pty-host.ts`, `terminals.ts`, `settings.ts`, `secrets.ts`, `projects.ts`, `service.ts`), `web/` (shell, bridge, theme), `scripts/bundle-daemon.cjs`, the package's own `package.json`, `README.md`, `CHANGELOG.md`, and tests `test/daemon-*.test.cjs`.

## Open questions

1. **Both hosts on one computer.** Recommended: both may run; they share Squad state and accounts (question 2), and the MCP server of a project runs in the host that opened it first. Later, the extension could become a client of the daemon (its terminals and Squad view open the daemon's), which would remove the duplicate; not in this plan.
2. **Shared data with the extension.** Recommended: the daemon uses the extension's global storage folder when it finds one, so accounts and runs are the same; API profiles, the MCP token, and links in VS Code's secret storage are entered again once. The other choice is a separate folder with an import command.
3. **Package name and where it is published.** For example `@xdev-asia/xdev-ai` on the public npm registry. The repository is public.
4. **Secrets in a `0600` file until phase 4.** Recommended: yes, with a note on the Settings page.
5. **A remote mode later** (TLS, pairing a phone with a code), or the phone stays with the operations web and Remote Control. Recommended: stay with them; revisit after phase 3.
6. **Language of the page.** The extension is in English and the operations web in Vietnamese. Recommended: English, as the views it reuses.
7. **The VS Code-only features** (the `@xdev` participant, the tools for VS Code's agent mode, API profiles as chat models) are left out of the daemon. Confirm.
8. **How the new pages are built.** Recommended: plain TypeScript bundled with esbuild, like `media/`, so the reused views and the new shell look and work alike. The other choice is React with `@xdev-asia/ui`, which would differ from the reused views.
9. **Does phase 1 ship alone** (terminals, accounts, quota) as a first release before Squad, or do phases 1 and 2 ship together? Recommended: phase 1 alone, marked preview.
