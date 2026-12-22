# W0, a daemon on a server through an SSH tunnel: the code plan

Status: approved by the reviewer on 2026-12-22, with the recommended answer to both questions at its end. T1 to T5 are done on `feat/standalone-server-w0` (2026-12-22); check 5 of the spec, by hand from another computer, is open.

Source of truth: `docs/specs/2026-12-22-standalone-server-design.md` (**the spec** below), part 2 "W0, the tunnel", part 5 "Several people on one server", and acceptance checks 1 to 6. Line numbers are of `main` at 16c87d1.

## What the code says that the spec does not

1. **No `xdevAi.web.*` setting exists yet.** The standalone design (part 3.7) names a daemon-only schema file for `scrollbackLines`, `terminalMemoryMb`, `maxTerminals` and others. Neither the file nor the keys are in the repository; the pty host runs on its defaults (`src/daemon/pty-protocol.ts:40`). This plan declares one key, `xdevAi.web.terminalPort`, and leaves the others. Question 1.
2. **A busy terminal port does not stop the daemon.** The daemon writes `daemon.json`, serves its page, and starts the pty host after that; when the pty host cannot start, the terminals API answers 503 with the reason (`src/daemon/main.ts:121-126`). Check 3 of the spec says "the start fails and names the port". Tried on 2026-12-22: the reason already names it ("listen EADDRINUSE: address already in use 127.0.0.1:<port>"). Question 2.
3. **The pty host outlives the daemon**, so a new `terminalPort` is used only after `xdev-ai stop --terminals` and `xdev-ai start`. `status` has to say so.

## Tasks

Order: T1 and T2 side by side, then T3, T4, T5. Branch: `feat/standalone-server-w0`, from the branch of the spec (`docs/standalone-server-spec`), at the reviewer's word. Workers do not commit.

| # | Role | Task | Model, effort |
| --- | --- | --- | --- |
| T1 | Implement (`parallel`) | The data folder of code-server | Haiku, medium |
| T2 | Implement (`parallel`) | The folder's mode, `xdevAi.web.terminalPort`, and what `/local/status` answers | Sonnet, medium |
| T3 | Implement | `open --print`, no display, `status`, the package's README, the changelog | Sonnet, medium |
| T4 | Tests | The cases below, and the whole suite | Sonnet, medium |
| T5 | Review | Against the spec, and the places below | Opus, high |

### T1. The data folder of code-server

Spec: `docs/specs/2026-12-22-standalone-server-design.md`, part 2, and check 4. Files: `src/daemon/paths.ts` (`extensionDataFolders`), `test/daemon-cli.test.cjs` (the `data folder` block, line 217). Change no other file.

1. In the `data folder` block add a test "the extension's folder under code-server is found". With `exists: () => true`, the last item of `extensionDataFolders` is:
   - Linux, `env: {}`, `home: 'H'`: `join('H', '.local', 'share', 'code-server', 'User', 'globalStorage', 'xdev-asia.xdev-ai')`;
   - Linux, `env: { XDG_DATA_HOME: 'X' }`: `join('X', 'code-server', 'User', 'globalStorage', 'xdev-asia.xdev-ai')`;
   - macOS, `env: {}`: the same as the first;
   - Windows: the list has 4 items and none contains `code-server`.
2. In the same test, for `platform: 'linux'`: `chooseDataFolder` with only code-server's folder there gives `source: 'extension'` and that folder; with `Code` and code-server there it gives 2 `candidates`.
3. Run `npm run build && node --test test/daemon-cli.test.cjs`. The new test fails: the last item is Cursor's folder.
4. In `extensionDataFolders`, except on `win32`, add the folder `<XDG_DATA_HOME or home/.local/share>/code-server/User/globalStorage/xdev-asia.xdev-ai` after the four editors, before the `exists` filter. Keep the order of the four: other tests read them by index. Say in the comment that code-server keeps its data under the XDG data folder on macOS too.
5. Run the command of step 3 again.

Done: `node --test test/daemon-cli.test.cjs` passes.

### T2. The folder's mode, the terminal port, and the status

Spec: the same file, part 2 (`terminalPort`), part 5 (mode `0700`), checks 3 and 6. Files: `src/daemon/main.ts`, `src/daemon/settings.ts`, `src/daemon/terminals.ts`, `src/daemon/http.ts` (`/local/status`, line 272), new `test/daemon-server.test.cjs`, `test/daemon-settings-api.test.cjs` (line 94). Do not touch `src/daemon/cli.ts`, `src/daemon/paths.ts`, `package.json` or `test/daemon-cli.test.cjs`. Mirror `test/daemon-terminals.test.cjs` for a real daemon with a pty host, with its `skip` when no pty library loads.

The folder's mode:

1. In `test/daemon-server.test.cjs`, skipped on Windows: with `process.umask(0o022)` (put back in `finally`), `startDaemon({ data: <a folder that does not exist>, port: 0, log: () => {}, ptyHost: false })` leaves the folder with mode `0o700`. A folder made before with `0o755` keeps `0o755`.
2. Run `npm run build && node --test test/daemon-server.test.cjs`. It fails with `0o755`.
3. In `src/daemon/main.ts` give both `mkdirSync(data, …)` calls (lines 76 and 148) `mode: 0o700`. Do not `chmod` a folder that exists: it can be the extension's.
4. Run again; it passes.

The setting:

5. In `test/daemon-settings-api.test.cjs:94` the expected list becomes the keys of `package.json` and then `xdevAi.web.terminalPort`. In `test/daemon-server.test.cjs`: through `DaemonSettings`, the key has scope `machine` and default 0, takes 0 and 65535, refuses 65536, -1 and `'8791'`, and a value in a project's `.vscode/settings.json` is ignored.
6. Run both files; they fail because the key is unknown.
7. In `src/daemon/settings.ts` add a constant map of daemon-only settings with this one key: `{ type: 'integer', scope: 'machine', default: 0, minimum: 0, maximum: 65535 }` and the description "The port of the terminal streams on 127.0.0.1. 0 takes a free one at each start of the terminal host. Set it to reach this daemon through an SSH tunnel. Used after `xdev-ai stop --terminals` and `xdev-ai start`." Join it to `this.scopes` in the `DaemonSettings` constructor, after `readScopes(…)`. `readScopes` itself stays as it is: `test/daemon-settings.test.cjs:33` tests it.
8. Run again; they pass.

The port:

9. In `test/daemon-server.test.cjs`, with a free port `N` (listen on 0, read the port, close) in the data folder's `settings.json`: the daemon's `terminals.port` is `N`. After the daemon and its pty host stopped and started again, twice, it is `N` each time.
10. With `N` held by a `net` server: the daemon starts, `GET /` answers 200, and `provenRequest(port, key, 'status')` (`dist/daemon/daemon-start.js`) answers `ptyPort: null`, `terminalPort: N` and a `terminalsProblem` that contains `N`. After the holder closed and a terminals request succeeded, `terminalsProblem` is `null`.
11. Run; they fail.
12. In `src/daemon/terminals.ts`: `DaemonTerminalsOptions` gets `port?(): number`; `connect()` adds `'--port', String(port)` to `args` when it is not 0; a failure is kept in a public `problem?: string`, which a successful connection clears. In `src/daemon/main.ts`: build `DaemonSettings` before `DaemonTerminals` and pass `port`, which reads the setting and gives 0 for anything that is not a whole number from 1 to 65535, since `settings.json` can be edited by hand. Keep `...(options.ptyHost ?? {})` last, for the tests that set `args`.
13. In `src/daemon/http.ts` add `ptyPort`, `terminalPort` and `terminalsProblem` to the answer of `/local/status`, after `localProof(q)` as today. `/api/status` does not change.
14. Run again; they pass.

Done: `npm run build && node --test test/daemon-server.test.cjs test/daemon-settings-api.test.cjs test/daemon-settings.test.cjs test/daemon-terminals.test.cjs test/daemon-http.test.cjs` passes.

### T3. The command, and what it says

Spec: the same file, part 2 and checks 1 and 2. Needs T1 and T2. Files: `src/daemon/cli.ts`, `test/daemon-cli.test.cjs`, `scripts/pack-web.cjs` (the README text, lines 88 to 125), `CHANGELOG.md`.

1. In `test/daemon-cli.test.cjs` the helper `io()` gets `env: { DISPLAY: ':0' }`: the tests that expect a page to open stand for a desktop. Run the file; it passes as before.
2. Test "open --print": with a daemon running, `runCli(['open', '--print', '--data', data], record)` exits 0, `record.opened` is empty, `stdout` is exactly `http://127.0.0.1:<port>/#code=<43 characters>` and a line end, and the code trades once with 200 and then 401. `stderr` says it is good once, for 60 seconds. With no daemon it exits 3.
3. Test "no display on Linux": with `platform: 'linux'` and `env: {}`, `start` and `open` exit 0, `opened` is empty, and `stdout` names `xdev-ai open --print` and `xdev-ai status` and has no `#code=`. With `WAYLAND_DISPLAY` only, and on `darwin` and `win32` with `env: {}`, the page opens.
4. Run `npm run build && node --test test/daemon-cli.test.cjs`; the new tests fail (`Unknown option --print`, and a page is opened).
5. In `src/daemon/cli.ts`: `commandOptions.open` takes `--print`; an exported `hasNoDisplay(e: PathEnvironment)` is true on `linux` without `DISPLAY` and `WAYLAND_DISPLAY`; the inner `open` asks for a code only when it prints the address or opens a page. `io.environment` is `currentEnvironment()` when it is not given. Add `open [--print]` to `usage`.
6. Test "status": after the first line, which stays as it is, `status` prints
   - `Terminals: port <Q>`, or `Terminals: not available: <reason>`, or `Terminals: starting` when there is neither;
   - with a port: `From another computer: ssh -N -L <P>:127.0.0.1:<P> -L <Q>:127.0.0.1:<Q> <user>@<server>`, with `<user>@<server>` written as it stands here;
   - with `terminalPort` 0: that the port changes when the terminal host starts again, and that `xdevAi.web.terminalPort` keeps it;
   - with a `terminalPort` other than `<Q>`: that it is used after `xdev-ai stop --terminals` and `xdev-ai start`;
   - not on Windows, when the group or others have any right on the data folder: `Other users of this computer may read the data folder. To close it: chmod 700 '<folder>'`.
7. Run; it fails. Write it. An answer without the new fields, from an older daemon that still runs, prints the first line only.
8. `import-settings` can make the data folder before a daemon does: make it with mode `0o700` first, with a test like T2's step 1.
9. In `scripts/pack-web.cjs`: the row of `open` becomes `open [--print]`; replace "so use it from a desktop session on the same computer" with a short section "On a server": `start`, set `xdevAi.web.terminalPort`, `status` for the `ssh` command, `open --print`, and that both ends of the tunnel use the same port numbers. "Without VS Code" in "Data folder" names code-server too.
10. In `CHANGELOG.md` under **Unreleased**, **Added**: the standalone daemon (preview) can be used on a server through an SSH tunnel, with what is new. Under **Changed**: a computer with both VS Code's and code-server's data folder is now asked to choose with `--data`, and a new data folder is readable by its owner only.

Done: `npm test` passes.

### T4. Tests

Add to `test/daemon-server.test.cjs` or `test/daemon-cli.test.cjs`, and report what fails instead of fixing the source:

- `settings.json` with `terminalPort` as `"8791"`, `70000`, `-1`, `1.5` and `null`: the terminals start on a free port.
- `terminalPort` equal to the daemon's own port: the daemon serves its page and `terminalsProblem` names the port.
- The code of `open --print` is in neither `daemon.log` nor `ptyhost.log`, and `open.html` is not written.
- `start` twice without a display: the second starts nothing and prints the same hint.
- `/local/status` without the proof is still refused (`test/daemon-http.test.cjs:252` covers it; check that it still does).

Then `npm test`, and on a computer with a display or `xvfb-run -a`, `npm run test:host`.

### T5. Review

Read the change against part 2 (W0) and part 5 of the spec. Look hardest at:

- any way the one-time code reaches a log, a file, or output that was not asked for;
- `/local/status`: it still needs the proof, and a page cannot read `terminalsProblem` through another route;
- the listener: still `127.0.0.1` only, and `Host` and `Origin` checks unchanged in `http.ts`, `ws.ts` and `pty-protocol.ts`;
- the desktop app, which uses `chooseDataFolder` (`src/desktop/daemon-link.ts:33`): its dialog lists code-server's folder too, on Linux and macOS;
- `args` given twice: a `--port` from a test and one from the setting.

## By hand, by the reviewer

Check 5 of the spec, from another computer. The package is not published by this plan: `npm run pack:web` on the server and `npm install -g ./build/ai-web`.

1. `xdev-ai start --no-open`, set `xdevAi.web.terminalPort` to 8791 in `settings.json` of the data folder, `xdev-ai stop --terminals`, `xdev-ai start --no-open`.
2. Run the `ssh` command that `xdev-ai status` prints; on the server run `xdev-ai open --print`; open the address on your computer within 60 seconds.
3. Open a Claude Code terminal, give it work, close the browser for 10 minutes, and open the page again: the terminal ran on.

## Questions for the reviewer

1. **Only `xdevAi.web.terminalPort`, or the design's other `xdevAi.web.*` settings too?** Recommended: only this one; W0 does not need the others.
2. **A busy terminal port.** Recommended: the daemon keeps running, the terminals say why they do not start, and `status` names the port. Check 3 of the spec is then reworded. The other choice, a `start` that fails, would also take away the page that shows the reason.
