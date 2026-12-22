# xDev AI as a desktop app: a window over the standalone daemon

Status: **approved by the reviewer on 2026-12-15**, with the recommendation of every open question (see Open questions). The facts of §10 that a runner can measure were checked on 2026-12-15 (results in §10). Built as a preview for Windows x64 and macOS arm64 in 0.42.0 and 0.42.1; the update check is on `main`, not released.

Request (reviewer, 2026-12-15): "@xdev-asia/ai-web đóng gói này thành app desktop luôn". The package is the standalone daemon, the pty host, and the React page of `docs/specs/2026-12-12-standalone-web-design.md` (part 3.11; built in step F of its phase 1).

This reverses one line of that spec: its non-goal "A desktop app (Electron, Tauri)" and the rows "Electron" and "Tauri" of its part 6. Its reason for them was size and per-platform signing work for what a tab already does. When this spec is approved, that spec gets a pointer line; it is not edited here.

**How to read the labels.** Read from: the worktree at `64215af` (`main`), the files named in each statement. Step F (`scripts/pack-web.cjs`, `publish-web.yml`, `src/daemon/node-pty.ts`, the package `@xdev-asia/ai-web`) is **not in this tree**, so what is said about it comes from the standalone spec and the run notes: **[Unverified]**. This run had no web access: every statement about Electron, Tauri, Node SEA, browsers, installers, signing, store rules, sizes, versions, and licences is from memory and is **[Unverified]** unless a file here shows it. **[Inference]** follows from what was read but was not tried. **[Speculation]** is a guess. §10 lists what to check before the code plan.

## Goal

A developer on Windows, macOS, or Linux downloads one installer from GitHub Releases, installs it, starts it, and a window shows the xDev AI page, signed in:

1. with no browser tab, no Node.js, no npm, and no compiler on the computer;
2. with the same daemon, pty host, page, data folder, and quota as `npx @xdev-asia/ai-web`, so the two share one data folder and never run two daemons;
3. with terminals that keep running when the window closes, as they do when a tab closes (standalone spec part 3.1, 3.5).

## Non-goals

- Replacing the VS Code extension. Both stay hosts of one core.
- A second core, a fork of `src/daemon/`, or a UI of its own. The window shows the page the daemon serves.
- A remote mode, or listening on any address but `127.0.0.1` (standalone spec part 3.10).
- Running terminals or the daemon inside Electron's renderer or main process.
- Store packages (Microsoft Store, Mac App Store, Snap, Flatpak). **[Inference]** Their sandboxes conflict with a program that starts any program as the user; not checked.
- Phase 4 items: start at sign-in, a tray icon, the OS secret store (§9).
- Auto-update in the first version (open question 4).

## Users

| User | What they need |
| --- | --- |
| A developer without Node.js, or who does not want a terminal command | Install, double-click, work |
| A developer with Node.js who prefers an app window | The same data and terminals as `npx`, in a window of its own |
| A developer who uses both `npx` and the app on one computer | One daemon, one set of terminals, whichever started first |

## Design

### §1 What the code gives us (checked here)

| # | Fact | Where | Consequence |
| --- | --- | --- | --- |
| 1 | The daemon is `node main.js --data <folder> [--port <n>]`, started detached with `process.execPath`. A caller can replace the start: `CliIo.spawnDaemon` | `src/daemon/cli.ts:26`, `:125-128` | The app starts `main.js` with a Node of its choice through the hook; `main.js` does not change. The start logic around the hook cannot be reused as it is (fact 13) |
| 2 | The pty host is started by the daemon with its own `process.execPath`, detached, `windowsHide`, working folder the user's home, so it outlives the daemon. It loads node-pty with `require('node-pty')` | `src/daemon/pty-client.ts:92-99`, `src/daemon/pty-host.ts:45` | The Node that runs the daemon is the Node that runs the pty host and loads the native pty binary. The app must pick that Node once, for both |
| 3 | The data folder is `--data`; else the extension's folder when exactly one editor has it; with several, a list and a refusal; else `%LOCALAPPDATA%\xdev-ai` and its equivalents | `src/daemon/paths.ts:44-50` | The app uses `chooseDataFolder` as the CLI does, so both land in one folder |
| 4 | One daemon per folder: `daemon.lock` holds a pid and a second daemon refuses to start beside a live one. `start` first asks `running()` (a proven request) and spawns only when none answers. Default port 8790; a busy port falls back to a free one, written to `daemon.json` | `src/daemon/main.ts:58-72`, `:112-123`, `src/daemon/cli.ts:160-169`, `:215-226`, `src/daemon/paths.ts:54` | The port is not fixed: the window reads it from `daemon.json` at every start. Two starts at once leave one daemon |
| 5 | Only `http://127.0.0.1:<P>` is served. `Host: localhost:<P>` gets a 307 to `http://127.0.0.1:<P>/` for `GET` or `HEAD /` only (`http.ts:392-399`); any other `Host`, and `localhost` for any other request, gets 421; a request with a body, and every WebSocket upgrade, needs `Origin: http://127.0.0.1:<P>`. The shell CSP is `default-src 'none'; script-src 'self'; …; frame-src 'self'; frame-ancestors 'none'`. Routes without a session: `/`, `/web/app.js`, `/web/app.css`, `/media/*`, `/view/*` | `src/daemon/http.ts:105-108`, `:206-234`, `:393-412`, `src/daemon/ws.ts:59` | A window must load `127.0.0.1`, not `localhost`, and sends the right `Origin` by being a normal browser. The daemon serves no web app manifest today (matters for option c) |
| 6 | `provenRequest(port, key, 'code')` is exported: it checks the daemon's HMAC proof, then proves itself and returns a one-time code. `readInfo` (reads `daemon.json` and `daemon.key`, `cli.ts:67`) and the error class `Refused` it throws for a squatter (`cli.ts:44`) are not exported. `open` puts the code in the URL hash and gives the browser a launch file (`open.html`, mode 0600) so the code is not on a command line | `src/daemon/cli.ts:67-91`, `:98-123`, `:171-176` | The app can call `provenRequest` in its main process. It needs `readInfo` and a refusal it can tell from other errors, exported (fact 13, §4) |
| 7 | The page removes `code=` from the address with `history.replaceState` before it trades the code, keeps the session secret in `sessionStorage` (per origin), and has three texts that say "Run xdev-ai open": `signedOutMessage` (signed out), `unprovenMessage` (the daemon cannot prove itself), and "The code was not accepted. Run xdev-ai open again." (a refused code) | `src/daemon/web/session.ts:10-11`, `:51`, `:92-105` | A window can be given `#code=…` with no address bar; the three texts are wrong advice in the app (§6) |
| 8 | A session ends after 12 idle hours or 7 days. Each code trade makes one record in `sessions.json` | `src/daemon/auth.ts:174`, `src/daemon/http.ts:236-247` | One more record per app launch; they expire by themselves |
| 9 | The daemon has an option `ptyHost: false` for tests of the HTTP server alone | `src/daemon/main.ts:24` | Tests of the app's daemon link can run a real daemon without terminals |
| 10 | Root `package.json` is private, version 0.41.0, Apache-2.0, `engines.node >=20.3`; `files` lists `dist/*` and `dist/daemon/*`, so a new folder under `dist/` is left out of the VSIX **[Inference]**. `npm run build` is `tsc` twice, `bundle-mcp.cjs`, `bundle-web.cjs` | `package.json:30-43`, `:1821` | A `desktop/` folder and `dist/desktop/` stay out of the VSIX; `test/vsix-files.test.cjs` checks it (run notes: **[Unverified]** here) |
| 11 | CI: `publish.yml` uses Node 24, runs `npm test` on `windows-latest`, runs `npm run test:host` under `xvfb-run -a` on Ubuntu, and on a `v*` tag creates the release `v<version>` and attaches the VSIX (`gh release create`, or `gh release upload` when the release exists) | `.github/workflows/publish.yml:22-25`, `:49-111` | The desktop build can follow the same pattern and attach installers to the same release |
| 12 | No Rust, Electron, or Tauri file is in `src/`; `media/icon.png` exists (its size was not read) | glob of `src/**/*.rs`; `package.json` `icon` | A Rust shell would add a toolchain the repository does not have |
| 13 | The `start` flow cannot be imported. `running()` (`cli.ts:160-169`) and the start loop (`cli.ts:215-226`) are closures inside `runCli`; `runCli` returns an exit code and writes text, never the port or pid. `cli.ts:246-253` runs `runCli(process.argv.slice(2), …)` when `require.main === module` | `src/daemon/cli.ts:44`, `:67`, `:148-233`, `:246-253` | The app cannot reuse the start without a refactor: the design moves it into an exported module (§4). **[Inference]** If esbuild bundles `cli.ts` into the app's `main.js`, `require.main === module` may be true there, and `runCli` would run with Electron's arguments at app start (risk table) |
| 14 | The pty host's port Q is looked up per request: `ptyPort()` is `context.terminals?.port ?? context.ptyPort`, used by the shell CSP and `/api/status` | `src/daemon/http.ts:141`, `:206`, `:283` | Q changes when the pty host restarts while the daemon runs; the window's request filter must not keep an old Q (§4, D1) |
| 15 | The pty host is spawned without an `env` option, so it inherits the daemon's environment, and terminals are created from it plus their own changes **[Inference]** (Node's default for `spawn`) | `src/daemon/pty-client.ts:96-98`, `src/daemon/pty-host.ts:47`, `:156-157` | The `PATH` that terminals see is the `PATH` of whoever started the daemon: the user's shell for `npx`, the app's process for the app (§4 *PATH*) |

### §2 Options compared

(a1) is Electron as a thin window with the daemon and pty host in a bundled plain Node. (a2) is Electron with the daemon and pty host in Electron's own Node (`ELECTRON_RUN_AS_NODE`). They differ only in where the Node comes from, so they share a column except where marked. (d1) is a Node single executable application (SEA) that holds the daemon and opens the system browser. (d2) is a small launcher beside a plain bundled Node and the script files, as in (a1), that opens the system browser in app mode.

| | (a) Electron | (b) Tauri + Node sidecar | (c) Installable PWA | (d1) Node SEA + system browser | (d2) Bundled Node + system browser in app mode |
| --- | --- | --- | --- | --- | --- |
| **How the window shows the page** | `BrowserWindow` loads `http://127.0.0.1:P/` in the Chromium Electron ships **[Unverified]** | The OS web view: WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux **[Unverified]**. **[Inference]** The page, xterm.js, `SubtleCrypto` in `session.ts`, and the sandboxed frames were built and tested for Chromium only, so three engines is three things to test | The browser's "Install app" for `http://127.0.0.1:P/`; whether a plain-HTTP loopback origin can be installed depends on the browser **[Unverified]**. The daemon would need a manifest route and a CSP `manifest-src` (it has neither: fact 5) | The SEA opens the default browser as `xdev-ai open` does (a tab, `launchFile`) | The launcher starts Chrome, Edge, or Chromium with `--app=<url>` **[Unverified]**. Needs one of them installed; Safari and Firefox have no such mode **[Unverified]** |
| **Where the daemon and pty host run; which Node** | (a1) Separate detached processes under a plain Node binary bundled in the app (about the CI's Node 24, as `publish.yml` uses). The main and renderer processes run no terminal. (a2) Under the app binary with `ELECTRON_RUN_AS_NODE=1` **[Unverified]**: facts 1 and 2 make `process.execPath` the app binary, so the daemon and the pty host would start Electron processes | Same as (a1): a Node binary shipped as a sidecar (`externalBin`) **[Unverified]** that the Rust shell starts | The user's own: `npx @xdev-asia/ai-web` needs Node.js and npm. The app does not start the daemon | One SEA binary holds the daemon **[Unverified]**; but facts 1 and 2 start `process.execPath` with a script file, which under SEA would start the SEA again **[Inference]**, so `cli.ts` and `pty-client.ts` would need a mode | Separate detached processes under the bundled plain Node, as in (a1); the launcher runs no terminal |
| **node-pty native binary** | (a1) The same `@lydell/node-pty` prebuild as `npx` (plain Node). Since step F the package ships `@lydell/node-pty` 1.2.0-beta.19, whose `package.json` lists Linux x64 and arm64 prebuilds as optional dependencies (standalone spec open question 10, as decided in step F; **[Unverified]** here: step F is not in this tree, and the fact in this tree's standalone spec, `standalone-web-design.md:287`, is about `node-pty@1.1.0`, which has no Linux prebuild). That those prebuilds run on a given Linux distribution is unproven; the binary is per OS and CPU, so each installer carries the one of its target (§10 check 9). The user needs no compiler. (a2) **[Unverified]** The `@lydell/node-pty` prebuilds may be built for Node's ABI only, so Electron's Node would need its own build; nothing in this repository or the request says either way. node-pty is built on `node-addon-api` (N-API), so one binary may load in both **[Inference]**; not tried (§10 check 1) | As (a1) | As `npx` | SEA cannot load a `.node` file from its blob **[Unverified]**; it sits beside the binary, per OS and CPU as in (a1) | As (a1) |
| **Download size** | **[Unverified]** Chromium makes it the largest: on the order of tens of MB compressed for the runtime, plus the Node binary (tens of MB) and the page. Measured in check D18, not assumed | **[Unverified]** The shell is small; the Node sidecar is the same size as in (a1); no Chromium. WebView2 may have to be installed on Windows 10 **[Unverified]** | 0 shipped | **[Unverified]** One binary of the size of Node (tens of MB) | **[Unverified]** The Node binary (tens of MB) and a small launcher |
| **Start at sign-in and tray** | `app.setLoginItemSettings` and `Tray` exist **[Unverified]**. Phase 4 here | Plugins or Rust code **[Unverified]**. Phase 4 here | None: the browser opens the page, the daemon is not started | `service install` of the standalone spec, phase 4 | The launcher can register a login item itself **[Unverified]**. Phase 4 here |
| **Updates** | `electron-updater` with a GitHub Releases feed on Windows (NSIS) and Linux (AppImage); macOS needs a signed app; `.deb` has none **[Unverified]**. Or notify only (§8) | The Tauri updater plugin with its own signing key and a JSON feed **[Unverified]** | The page comes from the daemon, so it updates with the daemon | Self-made | Self-made |
| **Code signing and notarization** | Windows: an Authenticode certificate, else SmartScreen warns **[Unverified]**. macOS: a Developer ID certificate and notarization, which needs the paid Apple Developer Program; every nested binary (the bundled Node, node-pty's `.node` and helper) is signed too **[Unverified]** / **[Inference]**. Linux: none required **[Unverified]** | The same OS rules **[Unverified]** | None | The same OS rules for the SEA binary and the `.node` file **[Unverified]** | The same OS rules for the launcher, the Node binary, and the `.node` file **[Unverified]** |
| **Security** | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, no preload, navigation, redirects, frames, and requests limited to `http://127.0.0.1:P`, `window.open` denied, every permission refused, fuses that turn off `RunAsNode` in (a1) **[Unverified]** (§4) | Capabilities give the window no IPC command; a navigation handler in Rust; sidecar execution scoped to the one binary **[Unverified]** | The browser profile holds the page: its extensions and history reach it **[Unverified]**. The app cannot lock navigation | As `xdev-ai open`: the page runs in the user's browser profile with its extensions, and nothing locks navigation **[Unverified]** | The same profile exposure **[Unverified]**. A URL with the code on a command line can be read by other processes (the reason `cli.ts:98-110` writes a launch file); the launch file then needs `--app=file://…` to redirect **[Inference]** |
| **How the one-time code reaches the window** | The main process proves the daemon and calls `loadURL('http://127.0.0.1:P/#code=…')`. No address bar exists; the page removes the hash before it trades (fact 7). No file, no command line (§5) | The Rust shell would have to redo the HMAC proof of `provenRequest`, or ask the Node sidecar for the code over a pipe | `xdev-ai open` opens the default browser, not the installed app. A launch of the app has no code; the secret is in `sessionStorage` and **[Inference]** is gone when the window's session ends, so each launch needs a command in a terminal | Through the launch file (fact 6), as `xdev-ai open` | Through the launch file with `--app=file://…`, or a URL on a command line |
| **Sharing the data folder with an `npx` daemon; no second daemon** | The main process uses `chooseDataFolder` and the exported `ensureDaemon` (facts 3, 4, 13; §4): a running daemon is reused whoever started it, and a race is settled by `daemon.lock` | The same logic, in the Node sidecar or ported to Rust | Nothing to share: it never starts a daemon | The same logic, inside the SEA | The same `ensureDaemon`, run by the bundled Node |
| **Licence** | Electron and `electron-builder`: MIT **[Unverified]**. Chromium's and Node's notices ship in the app **[Unverified]**. The repository is Apache-2.0 (`package.json`) | Tauri: MIT or Apache-2.0 **[Unverified]** | None added | Node: MIT **[Unverified]** | Node: MIT **[Unverified]** |
| **Toolchain** | TypeScript only, as the repository | TypeScript and Rust (fact 12) | None | TypeScript, plus the SEA build steps **[Unverified]** | TypeScript |
| **Meets the goal** | Yes | Yes | **No**: needs Node.js, npm, a terminal command, and gives no daemon start | Partly: a browser tab, not a window, and the SEA changes how the daemon and pty host start | Partly: needs Chrome, Edge, or Chromium installed |

### §3 Recommendation: (a1), Electron as a thin window

**Choose (a1):** Electron for the window only; the daemon and the pty host stay plain Node processes started from a Node binary the app carries. The reviewer decides (open question 1).

Reasons:

1. **It keeps the reason for the daemon.** The reason given for the standalone design was that AI terminals inside an editor can hang the whole editor. Here no terminal, no node-pty, and no daemon code runs in an Electron process; the window only draws a page. Standalone spec part 3.1 does not change.
2. **No ABI question.** The pty host loads the same binary under the same kind of Node as `npx`. (a2) depends on the unverified claim about Electron's ABI and would make every terminal host an Electron process.
3. **No IPC with the page.** The page already authenticates itself to the daemon (part 3.10 of the standalone spec). The window needs no preload, so the page gets no bridge to Node.
4. **No second implementation of the proof protocol.** The main process reuses `provenRequest`, `chooseDataFolder`, and the `start` flow, which the design moves out of `runCli` into an exported module that `runCli` and the app both call (§4), bundled from the same source. (b) would port the HMAC proof to Rust or add a pipe.
5. **One engine.** The page, xterm.js, and the frames are tested in Chromium **[Inference]**.
6. **A TypeScript-only repository** (fact 12).

Costs, said plainly: the largest download (check D18 measures it); Electron's own security updates must be shipped as app releases **[Unverified]**; Windows and macOS signing work. If the reviewer's size budget fails, (b) is the fallback and the design below stays valid: the pure parts (the navigation policy, the daemon link) do not depend on Electron, and the window is the only part that changes. (c) is turned down because it does not meet the goal; (d1) because it gives a tab, not a window, and changes how the daemon and pty host start; (d2) because it needs Chrome, Edge, or Chromium installed and cannot lock navigation.

### §4 Design of (a1)

**Processes**

```
xDev AI app  (Electron main process)
  ├─ ensureDaemon ──► daemon (bundled Node, detached, 127.0.0.1:P) ──► pty host (same Node, detached, 127.0.0.1:Q)
  │                     └─ reused when one already runs (started by the app, by npx, or by `xdev-ai start`)
  └─ BrowserWindow (sandbox, no preload) ── http://127.0.0.1:P  ( / , /ws , /view/* )  ──► ws://127.0.0.1:Q/term/<id>
```

**Start (main process)**, in order:

1. `app.requestSingleInstanceLock()`; a second launch focuses the first window and exits **[Unverified]** (API names from memory).
2. Data folder: `chooseDataFolder(--data or the saved choice)`. With several candidates the app shows a native dialog listing them and keeps the choice in its own `desktop.json` under Electron's user-data folder, so it does not ask again; `--data <folder>` on the app's command line overrides.
3. `ensureDaemon({ data, spawnDaemon, env })` from the new module `src/daemon/daemon-start.ts` (below), with `spawnDaemon` starting `<resources>/node/node[.exe] <resources>/daemon/main.js --data <folder>` detached and `env` from *PATH* below. It asks `findDaemon` first; only when no proven daemon answers does it spawn, then waits as `start` does (up to 10 s). It returns `{ port, pid, key, started }`; a squatter throws `DaemonRefused`, a timeout throws `DaemonStartFailed` with the path of `daemon.log`, which the app shows in a dialog. A daemon found running is reused whatever its version (§7).
4. `daemonCode(data)`: `readInfo` then `provenRequest(port, key, 'code')`. A program on the port that cannot prove itself gets nothing (`DaemonRefused`) and the app shows its text (today `cli.ts:86`).

**The start logic moves out of `runCli` (fact 13).** A new module `src/daemon/daemon-start.ts` holds what `cli.ts` keeps private today, and exports it:

| Export | Today |
| --- | --- |
| `class DaemonRefused extends Error` | `Refused`, `cli.ts:44`, not exported |
| `class DaemonStartFailed extends Error` (has `logPath`) | the text at `cli.ts:224` |
| `readInfo(data)` | `cli.ts:67-75`, not exported |
| `provenRequest(port, key, action, timeoutMs)` | `cli.ts:81-91`; `cli.ts` re-exports it so its importers do not change |
| `findDaemon(data, timeoutMs) -> { info, key, status } \| undefined` | the closure `running()`, `cli.ts:160-169` |
| `ensureDaemon({ data, port?, spawnDaemon, env?, timeoutMs? }) -> { port, pid, key, started }` | the start loop, `cli.ts:215-226` |

`runCli` calls `findDaemon` for `stop` and `status` and `ensureDaemon` for `start`, and prints the same texts with the same exit codes as today; the existing CLI tests must pass unchanged. `daemon-start.ts` has no top-level code with effects: no `require.main` check, no spawn, no file write on import.

**The entry guard (fact 13).** The app imports `daemon-start.ts` and `paths.ts` only, never `cli.ts`, so the `require.main === module` block of `cli.ts:246-253` is not in the app's bundle. A test fails the build if it is (D20). Moving that block into a separate bin file is the other answer; it is not needed while the app does not import `cli.ts`, and it would change the npm package's `bin` target (step F, **[Unverified]**).

**PATH of the terminals (fact 15).** **[Inference]** An app started from Finder, the Dock, or a Linux desktop menu gets a short `PATH` (on macOS about `/usr/bin:/bin:/usr/sbin:/sbin`), not the one the user's shell profile builds; `npx` inherits the shell's `PATH`. Terminals started by an app-started daemon would then not find `claude`, `git` from Homebrew, or tools from `nvm`. Design: on macOS and Linux, when the app starts a daemon, the main process runs the user's login shell once (`$SHELL -l -i -c` printing the environment between two markers, 5 s timeout, no input), takes `PATH` from it (and nothing else in the first version), and passes it to `ensureDaemon` as `env`; the daemon and the pty host inherit it (fact 15). **[Unverified]** Other Electron apps do this (packages such as `shell-env` / `fix-path`). On failure or timeout the app keeps its own `PATH` and *Copy status* says so. On Windows a GUI app gets the user's `PATH` from the registry **[Inference]**, so nothing is read. A daemon that already runs (started by `npx`) keeps its own environment; the app does not change it. The parser of the shell output is pure (`src/desktop/shell-env.ts`) and tested (D21); the open question is 16.
5. Create the window and `loadURL('http://127.0.0.1:<P>/#code=<code>')` (§5).

**Closing.** Closing the last window quits the app on Windows and Linux; on macOS the app stays until Quit, as is usual. The daemon, the pty host, and every terminal keep running. The app menu has: *Sign in again* (§6), *Open in browser* (what `xdev-ai open` does), *Stop xDev AI daemon* (the `stop` command; terminals stay), *Stop daemon and terminals* (`stop --terminals`, after a dialog that says every terminal ends with reason `shutdown` and what a restore gives per provider, standalone spec part 3.5), *Show data folder*, and *Copy status*.

**If the daemon is lost** while the window is open (stopped by `xdev-ai stop` or a crash): a supervisor in the main process calls `findDaemon` (§4, the former `running()`) every 5 seconds. When none answers it shows *The xDev AI daemon stopped: Start again / Quit*. It never restarts on its own, since the user may have stopped it on purpose. On *Start again* it runs `ensureDaemon` (with the same `env`) and reloads the window with a new code, at the new port when the port changed (a busy port falls back, fact 4).

**Window security.** All of it in one pure module, `src/desktop/policy.ts`, so a test can drive it without Electron:

| Control | Setting |
| --- | --- |
| Web preferences | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity` on, no preload, `webviewTag: false`, `nodeIntegrationInSubFrames: false` **[Unverified]** (names from memory) |
| Navigation | `will-navigate` and `will-redirect` call `allowedUrl(url, origin)`; a refusal is `preventDefault` and counted. `origin` is read when needed, not at start, because the port can change |
| Every request, frames included | `session.webRequest.onBeforeRequest` allows only `http://127.0.0.1:P/…`, `ws://127.0.0.1:P/ws`, `ws://127.0.0.1:Q/term/…`, and `data:` images. Q is not cached: the daemon reads it per request (fact 14) and it changes when the pty host restarts, so the filter reads `ptyhost.json` of the data folder (through `findPtyHost`) for each `/term/` request, and refuses a Q that is no longer the live pty host's (D1) (the shell CSP allows `img-src 'self' data:`); everything else is cancelled. This also covers the sandboxed `/view/*` frames, which `will-navigate` does not **[Unverified]** |
| New windows | `setWindowOpenHandler` always answers `deny`. A link the user opens goes to the system browser through `shell.openExternal` only when `externalUrl(url)` says the scheme is `http` or `https`; text a terminal printed is untrusted, so any other scheme (`file:`, `javascript:`, a custom protocol) is dropped |
| Permissions | `setPermissionRequestHandler` and `setPermissionCheckHandler` refuse every permission, except clipboard write if check D11 shows copy needs it **[Unverified]**. Camera, microphone, geolocation, notifications, and the rest are refused |
| Downloads | The page's export of accounts is a browser download; `will-download` shows a save dialog **[Unverified]**; nothing else downloads |
| DevTools and menus | Developer tools only with `--devtools` on the command line; the default menu is replaced by the one above |
| Electron fuses | `RunAsNode` and the node CLI inspect options turned off, since (a1) does not need the app binary to act as Node **[Unverified]** |
| User agent | The app adds `XDevAIDesktop/<version>` to it **[Unverified]**, so the page can tell the host (§6) |
| CSP | The daemon's, unchanged (fact 5); the app adds none |

**Which Node, and where the files live.** The app's resources, outside the `asar` archive since a spawned script and a native module cannot live inside one **[Unverified]**: `node/node[.exe]` (the Node 24 binary of the CI runner, verified against its checksum), `daemon/` (the contents of the step F package folder `build/ai-web/` **[Unverified]**: `main.js`, `pty-host-main.js`, the page, `media/`, and `node_modules/@lydell/node-pty` for the target OS and CPU). The app's own `main.js` is built by esbuild from `desktop/src/main.ts`, which imports `src/desktop/daemon-link.ts`, and through it `src/daemon/daemon-start.ts` and `src/daemon/paths.ts`, not `src/daemon/cli.ts`: the same source, not a copy. The bundled Node is the Node major version the package's CI tests with (Node 24 today, `publish.yml:22-25`), updated with each app release that takes a Node security release (open question 15).

**The pty host outlives the app, and the app's files are under it.** The pty host runs a Node and scripts from the install folder. **[Inference]** On Windows a running program's file cannot be replaced, so an installer that replaces the app while a pty host runs fails or waits. First version: the installer and the app's update notice say that updating stops the terminals, and the app offers *Stop daemon and terminals* first; this is what standalone spec part 3.5 already says for an update that changes the pty host. Later (open question 11): run the daemon and pty host from a per-version copy under the data folder.

### §5 How the one-time code reaches the window

1. The main process runs `provenRequest(port, key, 'code')` after the daemon proved itself (cli.ts:81-91). Nothing else holds a code.
2. It loads `http://127.0.0.1:P/#code=<43 characters>`. A fragment is not sent to the server, not put in a `Referer` (the daemon sends `Referrer-Policy: no-referrer`, `http.ts:385`), and the window has no address bar.
3. The page replaces the address before it trades the code (fact 7), so the history entry holds no code. **[Inference]** The code is also in the window's navigation history in memory for a moment, and valid once for 60 seconds.
4. The code is written to no file (`launchFile` is not used) and passed on no command line (the app never starts another process with the URL).

Turned down: the main process trading the code itself and writing the secret into the page's `sessionStorage` (a preload or script injection needed, so a bridge); a custom `xdevai://` protocol (a new origin the daemon does not accept).

### §6 Sessions and signing in again

- Each app launch trades one code and makes one session; sessions expire by themselves after 12 idle hours (fact 8). `sessionStorage` is lost when the window closes **[Inference]**, so each launch gets a new code; a reload of the window keeps the secret **[Inference]**.
- Every text of the page that names `xdev-ai open` is wrong advice in the app. **Widened by the reviewer on 2026-12-15** from the first three texts of `session.ts` to all of them: in `session.ts`, not signed in, the daemon could not prove itself, and the code was not accepted; in `ui/App.tsx`, the sign-in screen's title and hint, "Your session ended" (a refused secret on HTTP or `/ws`, which is the 12-hour expiry), the unproven message of the events socket, and "Signed out" after the page's own Sign out; in `ui/SettingsPage.tsx`, the descriptions of *Sign out* and *Sign out everywhere*. The page reads the `XDevAIDesktop` marker of its user agent and, in each of them, names "Choose *Sign in again* in the app menu" instead of the command. All of them come from one helper, `sessionTexts(userAgent)` in `session.ts`, so no text is written twice. The daemon's own error texts (`http.ts`) are not changed. These texts are the only change to the page. It ships in `@xdev-asia/ai-web`, so it needs a release of that package before the app that relies on it (order of work, *Files*); an `npx` daemon of an older package shows the old texts in the app's window, which is only wrong advice, not a failure.
- *Sign in again* asks the daemon for a new code and reloads the window with it. It also runs automatically when the supervisor sees the daemon's pid or port change.
- **[Inference]** The expiry of a session while the window stays open (after 12 idle hours) shows the page's signed-out text; the menu item is the way out. A later improvement is a page-to-main signal (open question 12); it would be the first IPC and is not in this version.

### §7 The app and an `npx` daemon on one computer

- Both use `chooseDataFolder`, so with one editor's extension folder present both use it; with none, both use `%LOCALAPPDATA%\xdev-ai` and its equivalents. If the user passes `--data` to one and not the other they get two folders and two daemons; the second falls to a free port (fact 4). The app shows its data folder in *Show data folder* and *Copy status*.
- **The app's saved choice and an `npx` user's `--data`.** The folder the app saved in `desktop.json` (several editors, §4 step 2) is the app's alone: `xdev-ai start` does not read `desktop.json` and, with several candidates, refuses and asks for `--data` (`cli.ts:154-157`). A user who picks folder A in the app's dialog and passes `--data B` to `npx` gets two daemons in two folders, each with its own terminals, accounts, and quota records, and the second on a free port (fact 4). The design does not merge them: the app's dialog shows the `--data <folder>` to pass to `xdev-ai` for the chosen folder, and *Copy status* names the folder, so the user can make the two match. Whether `xdev-ai` should read the app's choice is open question 9.
- The app starts nothing when a proven daemon answers. A daemon started by `npx` first is reused, and survives the app quitting. A daemon started by the app first is reused by `xdev-ai start` (`cli.ts:215`).
- **Versions.** The window shows what the daemon serves, so the page always matches its daemon. The daemon's `/local/status` gives its version (`http.ts:272-276`); when it is older than the app's, the menu shows *The running daemon is version X, this app carries Y: Restart with this app's daemon*. Restart stops the daemon only (terminals stay, `stop`), then starts the bundled one; the pty host's protocol version decides whether it connects again (`PtyHostProtocolError`, `pty-client.ts:23`). An older app opening a newer daemon needs no handling beyond the page.
- Two operating-system users of one computer each have their own data folder and each get their own port.

### §8 Build, release, and the update channel

**Folders (all new):**

```
desktop/
  package.json            private; devDependencies: electron, electron-builder; its own lockfile
  electron-builder.yml    productName, appId, extraResources, nsis / dmg / AppImage + deb targets
  tsconfig.json
  src/main.ts             app start, single instance, window, menu, supervisor (Electron API only here)
  resources/icons/        .ico, .icns, .png made from media/icon.png
scripts/desktop-stage.cjs stages build/desktop/: the step F package folder, the Node binary, the pty binary of the target
src/desktop/policy.ts     pure: allowedUrl, externalUrl, permission table
src/desktop/daemon-link.ts over src/daemon/daemon-start.ts: daemonCode, dataFolder choice, calls ensureDaemon (no `electron` import, no cli.ts import)
src/desktop/shell-env.ts  pure: parses the login shell's output into PATH (§4)
src/daemon/daemon-start.ts moved out of cli.ts: DaemonRefused, readInfo, provenRequest, findDaemon, ensureDaemon
test/desktop-*.test.cjs   run against dist/ by `node --test`, like the daemon's
.github/workflows/desktop.yml
```

`src/desktop/` is compiled by the root `tsc` into `dist/desktop/`, so `npm test` runs its tests with no Electron installed. `desktop/` holds the only code that imports `electron`. The root `package.json` gets scripts only; its `contributes` and its dependencies do not change, so the VSIX and the root lockfile are unaffected.

**Workflow `desktop.yml`**: runs on the `v*` tag like `publish.yml` and on `workflow_dispatch` with a tag input. One matrix job per target, each running `npm ci`, `npm run build`, `node scripts/desktop-stage.cjs`, then `electron-builder` in `desktop/`:

| Runner | Artifacts |
| --- | --- |
| `windows-latest` (x64) | `xDev-AI-Setup-<version>-x64.exe` (NSIS), signed when the secrets exist |
| `macos-latest` (arm64 **[Unverified]**) | `xDev-AI-<version>-arm64.dmg`, signed and notarized when the secrets exist |
| `ubuntu-latest` (x64) | `xDev-AI-<version>-x86_64.AppImage`, `xdev-ai_<version>_amd64.deb` |

Other CPUs (macOS x64, Windows arm64, Linux arm64) are open question 2. A smoke step runs the packed app with `--smoke` (check D12). `--smoke` exists only in test builds: the workflow packs a smoke build with `XDEV_AI_DESKTOP_SMOKE=1` set at bundle time, esbuild replaces the guard with a constant, and the release build has no `--smoke` code (D12 checks this); whether a release build may keep it is open question 18. The smoke mode is read-only for the user's data: it runs `ensureDaemon` with `--data <a new temp folder>` (never the user's folder, never a running daemon), writes nothing else, opens no terminal, changes no setting, account, or `desktop.json`, stops that daemon, and exits. On macOS the step also checks, after packaging, that node-pty's `spawn-helper` in the app keeps its execute bit (`test -x`), since **[Unverified]** packaging and unpacking can drop it and terminals then fail to start. A last job uploads the artifacts to the GitHub Release of the tag with the create-or-upload pattern of `publish.yml:98-111`, plus a `SHA256SUMS` file. The workflow needs no secret to build unsigned; the signing secrets are named in open question 3.

**Version.** The app's version is the root `package.json` version, as the npm package's is (run notes: **[Unverified]**), and a tag whose name does not equal it fails the job, as `publish.yml:26-33` does.

**Update channel.** First version: notify only. At start and once a day the app asks the GitHub Releases API for the newest release that carries desktop assets, compares versions, and shows *Version X is available: Download* that opens the release page in the system browser. The request carries no data about the user or the computer, and `desktop.json` has a switch to turn it off. No installer replaces itself. Auto-update (a feed file per release, signature checks) follows once signing exists (open question 4), because **[Unverified]** macOS auto-update needs a signed app. **[Inference]** Auto-update through the repository's "latest release" would mix with the VSIX releases that share the `v*` tag; the notice avoids that by looking for desktop assets.

### §9 What is in this work and what stays in phase 4

| Here | Phase 4 of the standalone spec (parts 3.7, 3.11, 5) |
| --- | --- |
| Window, single instance, daemon reuse and start, code hand-over, menu, navigation lock, supervisor | Start at sign-in (a login item or `service install`) |
| Installers per OS, GitHub Release upload, smoke test | A tray icon, hide to tray on close |
| Notify-only update notice | The OS secret store (`secrets.json` stays until then; the app does not change it) |
| Unsigned preview build; signing wired to secrets when they exist | Auto-update |

### §10 Before the code plan: facts to check

These are the **[Unverified]** statements that decide the design; each is checked once, before the code plan, in a throwaway branch or from the vendors' own documentation: (1) the node-pty binary loads in a plain Node 24 on the three OSes from inside the app's resources, and in Electron's Node (decides whether (a2) is ever worth it); (2) `asar` and spawning scripts and `.node` files; (3) `will-navigate` and `webRequest` cover the sandboxed frames; (4) clipboard copy and paste from the page inside Electron with permissions refused; (5) installer sizes of (a1); (6) macOS signing of the nested Node and pty binaries with the hardened runtime; (7) the Windows installer replacing files while a pty host runs; (8) licence texts of Electron, electron-builder, Node, and Chromium's notices; (9) the `@lydell/node-pty` 1.2.0-beta.19 Linux x64 prebuild is installed by `npm ci` on the runner and loads and opens a terminal on at least the Linux distributions the reviewer names (open question 17), and whether arm64 needs an arm64 runner; also whether its prebuilds load in Electron's Node, which decides the (a2) claim of §2; (10) the `PATH` a GUI-launched app gets on macOS and on one Linux desktop, and that reading the login shell's environment gives the terminal's `PATH` within the timeout, with `zsh`, `bash`, and `fish`; (11) node-pty's macOS `spawn-helper` keeps its execute bit through `electron-builder` packaging and the `.dmg`.

**Results (Lead, 2026-12-15).** A throwaway spike (branch `spike/desktop`, never merged; Electron 45.7.0, electron-builder 26.18.0, `@lydell/node-pty` 1.2.0-beta.19, no signing) ran on GitHub runners: `windows-latest` (x64), `windows-11-arm`, `macos-latest` (arm64), `ubuntu-latest` (Ubuntu 26.04, x64), `ubuntu-24.04-arm`, and a Fedora 45 container; plus this Windows 11 x64 machine. "Echo" means a shell opened through the pty and printed a marker within 10 s.
- **1.** Plain Node 24 loads node-pty from the packed app's `resources/daemon/node_modules` (the (a1) layout, `extraResources`, outside the asar) and echo works on Windows x64, macOS arm64, Linux x64 and Linux arm64. On Windows arm64 it loads but **echo timed out** (PowerShell; the same with Electron as Node and with the unpacked `node_modules`): the cause is not known **[Unverified]**, so Windows arm64 stays out of the first release until it is checked on a real device. Electron's own Node (ABI 150, against Node 24's 137) loads the same prebuilds and echo works (packed app on the CI runners above, and `node_modules` on this machine): the prebuilds are not tied to Node's ABI, so this is no argument for (a2).
- **2.** Run from inside `app.asar` with Electron as Node, the check fails on every OS (exit 1). From `extraResources` (and from `app.asar.unpacked`) the `.node`, `conpty.dll`, `OpenConsole.exe` and `spawn-helper` files are real files. So (a1)'s `extraResources` layout stands; nothing of the daemon goes in the asar.
- **3.** For a main-frame navigation by `location.href`, `will-navigate` **did not fire** on any OS; `will-frame-navigate` did (main frame and sandboxed subframes), and calling `preventDefault` there kept the page on `127.0.0.1`. `window.open` was denied by the open handler. A `webRequest` filter cancelled a subframe image and a page `fetch` to another origin. So §4 uses **`will-frame-navigate`** (not `will-navigate`) plus the `webRequest` filter.
- **Linux sandbox (found, not in the list).** On Ubuntu x64 and arm64 runners the window **did not start with the Chromium sandbox on** (exit code 133); with `--no-sandbox` it ran. **[Inference]** This matches Ubuntu's AppArmor limit on unprivileged user namespaces; the release needs an answer (an AppArmor profile in the `.deb`, or the SUID `chrome-sandbox`) before Linux ships, and `--no-sandbox` is not it.
- **4.** Clipboard: not checked (needs a person at the window). Stays **[Unverified]**.
- **5.** Sizes, unsigned: Windows x64 NSIS installer 124,034,323 bytes (unpacked folder 380,022 KiB); macOS arm64 `.dmg` 120,889,890 bytes (unpacked 270,672 KiB); Linux x64 AppImage 125,785,374 bytes (unpacked 281,116 KiB). These hold no bundled Node 24 binary yet (the spike used the runner's Node), so (a1) adds the size of one Node binary to each. The budget is open question 7.
- **6, 7.** macOS signing with the hardened runtime and the Windows installer replacing files while a pty host runs: not checked (need a certificate and a person). Stay **[Unverified]**.
- **8.** The `license` field is MIT for electron, electron-builder, app-builder-lib, `@lydell/node-pty` and each platform package; Electron ships `LICENSE` and `LICENSES.chromium.html` in `dist/`. Node's licence text was not read here.
- **9.** `npm ci` installed the matching `@lydell/node-pty-<os>-<arch>` package on every runner (linux-x64, linux-arm64, darwin-arm64, win32-x64, win32-arm64). The Linux x64 prebuild loads and echoes on Ubuntu 26.04 (glibc 2.43) and Fedora 45 (glibc 2.44, Node 24 and the distribution's Node 22); the arm64 one on Ubuntu 24.04 (glibc 2.39). arm64 needs its own runner (`ubuntu-24.04-arm` worked for this public repository).
- **10.** Reading the login shell with the §4 marker command finished in 10–247 ms with `bash`, `zsh` and `fish` on every runner, markers found, no timeout. On Linux the login-shell `PATH` has no entry missing from a pty shell's `PATH`; on macOS it has 6 entries a pty shell's `PATH` lacks. So reading the login shell is needed on macOS. A GUI-launched app's `PATH` (Finder, a desktop launcher) was not measured: runners have no desktop session. Stays **[Unverified]**.
- **11.** `spawn-helper` keeps mode 755 in `resources/daemon` of the packed `.app` and inside the mounted `.dmg`.

## Files and symbols to change

- New: `desktop/` (§8), `scripts/desktop-stage.cjs`, `src/daemon/daemon-start.ts` (§4), `src/desktop/policy.ts`, `src/desktop/daemon-link.ts`, `src/desktop/shell-env.ts`, `test/daemon-start.test.cjs`, `test/desktop-policy.test.cjs`, `test/desktop-link.test.cjs`, `test/desktop-shell-env.test.cjs`, `test/desktop-stage.test.cjs`, `.github/workflows/desktop.yml`.
- `src/daemon/cli.ts`: a refactor, not a behaviour change. `Refused`, `readInfo`, `provenRequest`, the closure `running()`, and the start loop move to `daemon-start.ts` as `DaemonRefused`, `readInfo`, `provenRequest` (re-exported by `cli.ts`), `findDaemon`, and `ensureDaemon`; `runCli` calls them and keeps its texts and exit codes. The `require.main === module` block stays in `cli.ts`, which the app does not import (§4).
- `src/daemon/web/session.ts`, `src/daemon/web/ui/App.tsx`, `src/daemon/web/ui/SettingsPage.tsx`: every "xdev-ai open" text of the page (all of them, decided by the reviewer on 2026-12-15; §6) when the user agent carries `XDevAIDesktop`, through one helper `sessionTexts(userAgent)`, with jsdom tests for a browser and a desktop user agent in `test/daemon-shell.test.cjs` and `test/daemon-web-page.test.cjs` (`e2e/web-harness.cjs` gets a `userAgent` option). This ships in `@xdev-asia/ai-web`, so it needs a release of that package (§6).
- `package.json` (root): scripts only (`desktop:stage`, `desktop:pack`).
- Not changed: `src/daemon/main.ts`, `pty-client.ts`, `pty-host*.ts`, `auth.ts`, `http.ts`, `ws.ts`. The daemon process and its protocol are unchanged; `cli.ts` is refactored and the page changes its "xdev-ai open" texts (§6).
- `README.md` (install from Releases, unsigned-preview warnings, the `PATH` note), `CHANGELOG.md` under **Unreleased**.
- After approval: a pointer line in `docs/specs/2026-12-12-standalone-web-design.md` (its non-goal and part 6 rows).
- Order of work: (1) step F merges; (2) the `daemon-start.ts` refactor of `cli.ts` with its tests, and the page's "xdev-ai open" texts (`session.ts`, `App.tsx`, `SettingsPage.tsx`), released as a new `@xdev-asia/ai-web` version; (3) `src/desktop/` pure modules and their tests; (4) `desktop/`, the stage script, and `desktop.yml`, which embed that package version's folder and pty loader.

## Acceptance checks

Tests (`node --test`, no Electron, part of `npm test`):

- **D1 Navigation policy.** `allowedUrl` accepts `http://127.0.0.1:P/`, `/web/app.js`, `ws://127.0.0.1:P/ws`, `ws://127.0.0.1:Q/term/x`; refuses `http://localhost:P/`, another port, `https://127.0.0.1:P/`, `http://127.0.0.1.evil.example/`, `http://127.0.0.1:P@evil.example/`, `file:`, `javascript:`, `data:` outside images. A table test. Stale Q: with `ptyhost.json` naming port Q1, `ws://127.0.0.1:Q1/term/x` is allowed; after `ptyhost.json` is rewritten to Q2 (a pty host restart), Q1 is refused and Q2 allowed, with no restart of the policy.
- **D2 External links.** `externalUrl` accepts `http:` and `https:` only.
- **D3 Permissions.** Every permission name in Electron's list is refused except the ones the table allows.
- **D4 Reuse.** With a real daemon from `startDaemon({ ptyHost: false })` in a temp folder, `ensureDaemon` (imported from `dist/daemon/daemon-start.js`) returns its port and pid with `started: false`, and the spawn hook is never called.
- **D5 One daemon.** Two `ensureDaemon` calls at once on an empty folder, with the real `dist/daemon/main.js`: `daemon.json` names one pid, both calls return the same port and pid, and neither throws (the loser's lock refusal is not an error, since `findDaemon` then finds the winner).
- **D6 Squatter.** A server on the recorded port that answers `/local/hello` with a wrong proof makes `ensureDaemon` and `daemonCode` throw `DaemonRefused` (checked with `instanceof`, not by text); no URL is produced and the spawn hook is not called.
- **D6b CLI unchanged.** The existing `xdev-ai` tests pass with no change after the refactor: `start`, `stop`, `status`, and `open` print the same texts and return the same exit codes.
- **D7 Code hand-over.** The URL has the form `http://127.0.0.1:P/#code=` plus 43 base64url characters; `open.html` is not written; no child process is started.
- **D8 Data folder.** For the same environment, `daemon-link.ts` and `runCli` choose the same folder (both through `chooseDataFolder`); with several editors the choice is `candidates` and `ensureDaemon` is not called, so nothing is spawned.
- **D9 Stage.** On each runner, the staged folder starts with its own Node (`main.js --data <temp>`) and `/local/status` answers with the package version; its files require only Node built-ins and the pty module (as the daemon package test does).
- **D10 VSIX.** `test/vsix-files.test.cjs` still passes and lists nothing under `desktop/` or `dist/desktop/`.
- **D20 Importing starts nothing.** In a child `node` process with `process.argv` set to `['start']`, requiring `dist/daemon/daemon-start.js` and `dist/desktop/daemon-link.js` spawns no process, writes nothing to stdout or stderr, and creates no file in its temp working folder or in a temp `LOCALAPPDATA` / `HOME` given to it (`child_process.spawn` stubbed and counted). The esbuild bundle of the app's `main.js` does not contain `runCli(` (a text check in the desktop build job).
- **D21 Shell environment.** `shell-env.ts` takes `PATH` from output with noise before and after the markers (a shell profile that prints a banner), returns nothing for a timeout, a non-zero exit, or missing markers, and never returns other variables.

By a person, once per OS and on each release; D12 also as a CI smoke step (`--smoke`, under `xvfb-run -a` on Linux):

- **D11 Clean computer.** No Node.js, npm, or compiler installed: install, start, the window shows the page signed in, a terminal with the system shell opens and echoes, copy from and paste into it work.
- **D12 Smoke.** In the smoke build only (§8), `--smoke` uses a new temp data folder, opens the window, waits for the page to report signed in, injects `location.href = 'https://example.com'` and `window.open(…)`, checks the window's URL did not leave `127.0.0.1`, stops its daemon, and exits 0. The release build started with `--smoke` ignores it (the flag does nothing and the bundle has no smoke code). On macOS the job also checks after packaging that `spawn-helper` inside the app is executable.
- **D22 Terminals' PATH.** On macOS (and one Linux desktop), with `claude` installed through `nvm` or Homebrew and no daemon running, start the app from Finder (or the desktop menu), open a terminal, and run `command -v claude git`: both are found, as in a terminal started from `npx`.
- **D13 Closing keeps terminals.** Open two terminals; quit the app; `ptyhost.json` names a live process; start the app again; both terminals are listed and show their earlier screen (standalone spec part 3.5).
- **D14 Second launch.** Start the app twice: one window, focused; `daemon.json` has one pid.
- **D15 `npx` daemon first.** `xdev-ai start --no-open` (or `npx @xdev-asia/ai-web`), then the app: the pid in `daemon.json` is unchanged and the window shows the page. Quit the app: the daemon still answers. The other order: the app first, then `xdev-ai start` reports the running daemon and starts none.
- **D16 Busy port.** With another program on 8790, the daemon takes a free port, and the window loads that port. With a program that cannot prove itself on the recorded port, the app opens nothing and shows the refusal.
- **D17 Menu.** *Stop xDev AI daemon* leaves terminals running; *Stop daemon and terminals* asks first and ends them with reason `shutdown`; *Sign in again* reloads the page signed in; an older running daemon shows the version notice.
- **D18 Sizes.** The workflow prints each installer's size in the job summary. The reviewer sets a budget (open question 7); after that the job fails above it.
- **D19 Signing**, once certificates exist: Windows `signtool verify /pa`; macOS `codesign --verify --deep --strict`, `spctl -a -vv`, and `xcrun stapler validate` **[Unverified]** (command names from memory); the installer on a computer that never saw the build opens with no warning that blocks it.

## Risks

| Risk | Effect | What reduces it |
| --- | --- | --- |
| Size of an Electron app **[Unverified]** | A large download for a window over a page | Measured (D18); budget from the reviewer; (b) is the fallback |
| No signing certificates yet | Windows SmartScreen and macOS Gatekeeper may stop or warn on an unsigned build **[Unverified]** | An unsigned preview with the warnings in the README; signing wired to secrets (open question 3) |
| Electron has its own security releases **[Unverified]** | The app carries an old Chromium until a new release | A scheduled check of the Electron version in CI; the update notice |
| The pty host holds files of the install folder | An update on Windows may fail while terminals run **[Inference]** | Stop terminals first (§4); a per-version copy later (open question 11) |
| An old `npx` daemon is reused by a newer app | The page and daemon are the older pair; the menu may offer actions the old daemon lacks | The version notice and *Restart with this app's daemon* (§7) |
| A local program on the loopback | It could stand in for the daemon | The mutual proof of `provenRequest` before any code; the Origin and Host checks of the daemon; unchanged |
| A link in terminal output opens in the window or the system browser | A malicious URL printed by a program | Window deny and `externalUrl` (§4); a click by the user is still needed |
| Linux: the `@lydell/node-pty` 1.2.0-beta.19 prebuilds (step F, **[Unverified]** here) are untested on users' distributions, and a beta | Terminals fail to open on some Linux computers | §10 check 9 on the distributions the reviewer names; the installer carries the prebuild of its CPU only; the loader's error reaches `ptyhost.log` (step F) |
| esbuild bundles `cli.ts` into the app (fact 13) | `require.main === module` may be true in the bundle **[Inference]**, so `runCli` runs with Electron's arguments at app start: it may start a daemon or print usage | The app imports `daemon-start.ts`, which has no top-level effects, never `cli.ts` (§4); D20 checks that importing starts nothing and that the bundle holds no `runCli(` |
| A GUI-launched app has a short `PATH` on macOS and Linux **[Inference]** | Terminals of an app-started daemon do not find `claude`, `git`, Homebrew, or `nvm` tools, while an `npx` daemon does | Read `PATH` from the login shell once at start (§4 *PATH*); D21, D22; open question 16 |
| `PATH` read from the login shell | A slow or interactive shell profile delays the start; the profile runs once at each app start | 5 s timeout, no input, fall back to the app's `PATH` and say so in *Copy status*; only when the app starts a daemon |
| The app and `npx` use different folders (saved choice vs `--data`) | Two daemons, two sets of terminals and quota records (§7) | The dialog shows the matching `--data`; *Copy status* names the folder; open question 9 |
| The step F package changes shape before this is built | `desktop-stage` breaks | The stage script reads the package's `files` list and D9 fails first; build after step F merges |
| Three more build targets in CI | CI time and failures | Matrix with `fail-fast: false`; the smoke test is the only test that needs a display |
| Chromium's behaviour for a plain-HTTP loopback origin (storage, secure context) **[Unverified]** | `sessionStorage` or `SubtleCrypto` may behave differently from a browser tab | The smoke test D12 uses the real page and requires it to report signed in |

## Open questions

**Decided (reviewer, 2026-12-15):** the recommendation of each question below is accepted: (a1) Electron, which reverses the standalone spec's non-goal; Windows x64, macOS arm64 and Linux x64 first; an unsigned build may ship marked "preview" with a README warning; notify-only updates; installers on the `v<version>` release; "xDev AI" with the extension's icon; tray and start at sign-in in phase 4; the first-start data-folder dialog; AppImage and `.deb`; terminals stopped before an update; no page-to-app signal; the daily update check with an off switch; `appId` `asia.xdev.ai`; the bundled Node policy; `PATH` from the login shell; Ubuntu LTS and Fedora x64; no `--smoke` in the release build. Still open: who gets the signing certificates and Apple account (question 3), and the size budget (question 7), set after check D18's first numbers.

1. **Shell: Electron (a1) or Tauri (b)?** Recommended: Electron (a1), §3; Tauri if the size budget fails. This also reverses the non-goal of the standalone spec: confirm.
2. **Which operating systems and CPUs first?** Recommended: build Windows x64, macOS arm64, and Linux x64 (AppImage and `.deb`) in CI from the start; publish Windows and macOS only once signed; add macOS x64, Windows arm64, and Linux arm64 on request.
3. **Signing.** A Windows Authenticode certificate (type, who holds it, cost) and an Apple Developer Program account with a Developer ID certificate and notarization credentials, stored as GitHub secrets (names to agree). Until then, may an unsigned preview ship with a README warning? Recommended: yes, marked "preview".
4. **Auto-update or notify only?** Recommended: notify only in the first version; auto-update after signing exists.
5. **Tag and release.** Recommended: attach the installers to the same `v<version>` release as the VSIX, built by `desktop.yml` on that tag, so one version names the extension, the package, and the app. The other choice is a `desktop-v<version>` tag like `ai-web-v`, which makes a release stream of its own.
6. **App name and icon.** Recommended: product name "xDev AI", the extension's icon. The size of `media/icon.png` was not read; `.ico` and `.icns` usually need a large source **[Unverified]**, so the reviewer may need to supply one.
7. **Size budget** for each installer, to be set after check D18's first numbers.
8. **Tray and start at sign-in.** Recommended: phase 4, with `service install`, so one mechanism starts the daemon.
9. **Several editors' extension folders.** Recommended: a dialog on first start, the choice kept in `desktop.json`, and the dialog shows the `--data` to pass to `xdev-ai` (§7). The other choices: ask every start, as the CLI does by refusing; or have `xdev-ai` also read the app's saved choice, which ties the CLI to the app's user-data folder (question 14).
10. **Linux formats.** Recommended: AppImage and `.deb`; no `.rpm`, Snap, or Flatpak.
11. **The pty host and the install folder.** Recommended: first version stops terminals before an update; a per-version copy under the data folder later if updates are common.
12. **Page-to-app signal for an expired session.** Recommended: none now; *Sign in again* in the menu. A signal would be the first IPC between the page and the main process.
13. **The update notice calls the GitHub API once a day, with an off switch.** Recommended: yes. It sends no data about the user or computer.
14. **`appId`.** **[Unverified]** Electron names the user-data folder (where `desktop.json` lives) after the app's name, and electron-builder uses `appId` for the Windows installer and the macOS bundle id; changing either later moves or orphans that folder. Recommended: `asia.xdev.ai` **[Speculation]** (a reverse-domain form of the publisher), fixed before the first release.
15. **Bundled Node version policy.** Recommended: the Node major version the package's CI tests with (24 today), its latest patch at each app release, and an app release for a Node security release that affects the daemon. The other choice is to follow Node's LTS line independently of CI.
16. **Terminals' `PATH` in the app.** Recommended: read `PATH` from the login shell once at start on macOS and Linux (§4), with a 5 s timeout. Other choices: a `PATH` field in `desktop.json` the user fills in; or both, the field winning. Should variables other than `PATH` (for example `LANG`, `SSH_AUTH_SOCK`) also be taken?
17. **Which Linux distributions to test** in §10 check 9 and D11. Recommended: the current Ubuntu LTS and Fedora, x64.
18. **Does `--smoke` ship?** Recommended: no; it exists only in the smoke build that CI makes and runs (§8, D12). The other choice keeps it in the release build so a user can run it, at the cost of test-only code in the shipped app.
