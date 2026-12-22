# One daemon per person, on a desktop or a server, with the team's store: design

Status: **approved by the reviewer on 2026-12-22**, with the recommended answer to each open question at its end. Nothing here is built; each step gets its own plan, which the reviewer approves before code. The reviewer first asked whether to leave code-server and build one complete app that runs on a server and on a desktop, and then said who it is for: one person per daemon, with a store the whole team shares. This spec changes two decisions of the [standalone design](2026-12-12-standalone-web-design.md) (called **the design** below): "Exposing the daemon on the network" is a non-goal there, and its open question 5 puts a remote mode after phase 3. It builds on the [phase 2 plan](2026-12-18-standalone-phase-2-plan.md), approved with it.

A statement marked **[Unproven]** was not run or measured. One marked **[Inference]** follows from what was read but was not tried.

## Goal

1. One person runs xDev AI on their own computer, or on a server they reach from other computers. It is the same daemon and the same page, with terminals, Squad, the SDLC workflow and MCP.
2. Closing a tab, a browser or a laptop does not stop a terminal or a Squad worker.
3. The team shares one store: skills, memory notes, artifacts, documents and the knowledge repository. Accounts, secrets, terminals and worktrees stay with the person.
4. There is one Squad. The desktop app, the web page and the VS Code extension are windows onto the same daemon.

## Non-goals

- Several people in one daemon. Several people on one server are several operating system users, each with their own daemon (part 5).
- Merging the daemon with the operations web (`server/`). The design's part 4 stands.
- An editor. The page shows files and diffs read-only, as the design says.
- Sharing AI accounts between people.
- A hosted service.

## Why

What a VS Code window gives Squad on code-server, read on one server with code-server 1.151.0 and xDev AI 0.44.0 on 2026-12-22:

| Fact | Where it was read |
| --- | --- |
| Closing or reloading the tab ends the extension host in about 0.1 s | The server's `remoteagent.log`: "The client has disconnected gracefully", then "Extension Host Process exited" |
| When the extension host ends in order, xDev AI stops every worker | `SquadView.dispose()` (`src/squad-view.ts:1261`) calls `teamChat.cancel()`, which aborts every job |
| A window that lost its connection was ended 5 minutes after another client connected; without another client the wait is 3 hours | The same log: "will shorten the wait for reconnection 5m", and the extension host's "renderer disconnected for too long" |
| If the extension host ends without that order, a worker that writes nothing goes on without an owner, and its result is lost | A trial with the real `runClaude` and a stand-in CLI: a quiet worker still wrote to its folder 4 s later; one that writes to its output ended |

What the daemon lacks on a server today:

| Gap | Where |
| --- | --- |
| It answers only to `127.0.0.1:<port>`; another host name gets 421 | `src/daemon/http.ts:392-400`; tried with `curl` |
| `xdev-ai open` hands the one-time code to `xdg-open` and prints an address without it. On a server without a display it still says "Opened", and nobody can sign in | `openInBrowser` and `open` in `src/daemon/cli.ts`; tried |
| The port of the terminal streams is a free one, new at each start of the pty host, so a tunnel cannot name it | `src/daemon/pty-host-main.ts:21` (`--port`, else 0) |
| The extension's folder under code-server is not found, so the daemon starts with no accounts and no runs | `editors` in `src/daemon/paths.ts:25` has no code-server; `chooseDataFolder()` gave the daemon's own folder on that server |

## Design

### 1. Who runs what

| | Runs where | Belongs to |
| --- | --- | --- |
| Daemon and pty host: Squad, workers, terminals, MCP, accounts, secrets | The person's computer, or their operating system user on a server | One person |
| Web page, desktop app, VS Code extension | Wherever the person sits | The same person |
| Operations web: library, documents, approvals, value page | The team's server | The team, with roles |
| Knowledge repository, project repositories | The git host | The team |

### 2. Reaching a daemon on a server

| Option | Decision |
| --- | --- |
| (A) An SSH tunnel; the daemon stays on loopback | **Chosen, first (W0).** No new way in: whoever can open it already has a shell as that user |
| (B) A public `https` address: the person's reverse proxy ends TLS and passes to loopback | **Chosen, later (W3)**, off by default, after its own security review |
| (C) The daemon listens on the network with its own certificate | Turned down: a program with the power of a shell would face the network directly, and would have to manage certificates |
| (D) Through code-server's own port proxy (`/proxy/<port>/`) | Turned down: the page would have the same origin as the editor and every other proxied port, so a page there could read the session secret from `sessionStorage` **[Inference]** |

**W0, the tunnel.**

- `xdev-ai open --print` prints the address with the one-time code instead of starting a browser. The code stays good once, for 60 seconds.
- On Linux without `DISPLAY` and `WAYLAND_DISPLAY`, `start` and `open` start no browser. They say so and name `--print`; they do not print a code that was not asked for, since output can end in a log.
- New user-level setting `xdevAi.web.terminalPort` (default 0, a free port as today) fixes the port of the terminal streams. A busy port is an error of the terminals that names it, not a fall back, since a tunnel names the port; the daemon goes on serving its page.
- `xdev-ai status` prints the tunnel command: `ssh -N -L 8790:127.0.0.1:8790 -L 8791:127.0.0.1:8791 <user>@<server>`. The local and the remote port numbers must be equal, because `Host` and `Origin` carry them.
- The data folder of code-server, `~/.local/share/code-server/User/globalStorage/xdev-asia.xdev-ai`, is added to the folders `chooseDataFolder` looks for.

The checks of the design's part 3.10 do not change.

**W3, the public address.** Everything here is off until `xdevAi.web.publicUrl` is set, at the user level only.

- An `https` root address without a path, a user name or a query. The daemon and the pty host still listen on `127.0.0.1`.
- `Host` may be the loopback address or the host of the public address, and `Origin` must match the one the request came to. Any other gets 421 or 403, as today.
- `/local/*` answers only on the loopback `Host`, and refuses a request with a `Forwarded` or `X-Forwarded-*` header. It still needs the proof with `daemon.key`.
- The proxy sends `/term/*` to `xdevAi.web.terminalPort` and the rest to the daemon, so terminal output still does not pass through the daemon (the design's part 6 turned that down).
- Sign-in is the one-time code of `xdev-ai open --print`, which takes a shell on the server. A session that came through the public address ends after 12 idle hours or 24 hours, not 7 days.
- With a company provider (`xdevAi.web.oidc.*`), the first sign-in also needs a one-time code. It ties the daemon to that one `issuer` and `sub`; anybody else is refused. A merge, push or deploy then asks for a fresh sign-in, as the operations web does since 0.44.0. The protocol part exists in `server/oidc.cjs`.
- Sign-ins, refused sign-ins and new sessions go to the audit log with the address the proxy gives.

### 3. The extension becomes a window onto the daemon (W4)

The phase 2 plan has a page ("shell") answer the daemon's `ui` requests and show its views over `/ws`. A VS Code window can be one more shell:

- The extension looks for a daemon of the same user with `findDaemon` and proves it with `daemon.key`. On code-server both run on the same server.
- With one found, the window builds no `SquadChat` and no MCP server of its own. The Squad view and the board show the daemon's state, and `notify`, `pick`, `input`, `openFile` and `showDiff` open in VS Code.
- With none found, the extension works as today.
- Setting `xdevAi.daemon.mode`: `off` (default until measured) or `auto`.
- API profiles and links are in VS Code's secret storage, which the daemon cannot read. The extension offers to hand them over once, after the person says yes, over the proven loopback connection.

This replaces the first half of the design's open question 1 ("both may run"): two hosts on one state file stays only for a window with the mode off.

### 4. The team's store

It exists; the daemon has to join it. In the design this is part of phase 3; here it comes right after Squad (W2).

| What | Kept by | How a daemon gets it |
| --- | --- | --- |
| Skills, memory notes and artifacts of a project | The operations web's library, one shelf per project | A sync about once a minute (`src/observe-library.ts`) |
| Conventions and references for every project | The workspace's shelf, changed on the site by an Admin or a Lead | The same sync |
| The team's documents | The knowledge repository | git; workers may read it and not change it |
| Memory notes that belong with the code | The project's repository (`xdevAi.memory.folder`) | git |
| Approved stages, evidence files, runs, cost | The operations web | One way up |

The daemon connects as its own machine with its own token (the design's part 4).

**Never sent:** AI accounts and their sign-in, API keys, tokens, `daemon.key`, sessions, terminal output, code and diffs.

**Before a team relies on it.** Two lines of the roadmap's Phase T are part of W2:

- T2: today the machine that syncs a note or an artifact later wins, and the earlier text is gone. The server keeps earlier versions, and a change on both sides is kept as a copy.
- T6: today a backup is a copy of the files by hand (`server/README.md`, "What the server keeps"). One command makes a backup and one restores it.

### 5. Several people on one server

Each person has an operating system user, a daemon, a data folder and two ports. The operating system keeps them apart; xDev AI adds no roles to the daemon.

- The data folder is made with mode `0700`, and an existing one that others can read is reported by `xdev-ai status`. Today `src/daemon/main.ts` makes it without a mode, so the user's umask decides; the private files in it are `0600` already.
- `daemon.key` already stops a person's command from trusting another user's daemon on the same port.
- The default port 8790 is taken by the first person, so each person sets their own `--port` and `xdevAi.web.terminalPort`.
- The operations web can run on the same server, under its own user.

## Order

| Step | Scope | Estimate |
| --- | --- | --- |
| W0 | A daemon on a server through a tunnel: `open --print`, `terminalPort`, code-server's data folder, Linux run by hand | Not estimated |
| W1 | Phase 2 of the design, by its plan: the Squad files leave `vscode` (0b), one core per project (2A), the views (2B), its checks (2C) | 16 to 24 working days (the design, part 5) |
| W2 | The team's store in the daemon: the operations web link, the library, the knowledge repository; T2 and T6 on the server | Part of phase 3's 13 to 20 days; T2 and T6 not estimated |
| W3 | The public address, after its own security review | Not estimated |
| W4 | The extension as a window onto the daemon | Not estimated |
| Later | The rest of phase 3, and phase 4 (start at sign-in, OS secret store, updates) | As in the design |

While W1 runs, the extension gets fixes and no new Squad feature, so that the files being moved do not change under the move. The Linux installers and the Browse button, approved on 2026-12-18, touch `desktop/` and the page, not the Squad files; they can go before or beside W1.

## Acceptance checks

W0:

1. `xdev-ai open --print` prints one address with a code and starts no program. The code works once, and not after 60 seconds.
2. With `DISPLAY` and `WAYLAND_DISPLAY` unset on Linux, `start` starts no browser, says so, names `--print`, and prints no code.
3. With `xdevAi.web.terminalPort` set, the pty host listens there after two restarts; with that port held by another program, the daemon keeps running, the terminals do not start, and `status` and the page name the port (reworded with the reviewer's yes on 2026-12-22; it said that the start fails).
4. A folder of code-server with the extension's data is chosen when it is the only one, and listed when there are several.
5. By hand: from another computer, through the printed `ssh` command, sign in, open a Claude Code terminal, close the browser for 10 minutes, open it again: the terminal ran on.

6. A new data folder on Linux has mode `0700`, with a umask of `022`.

W1: checks 2.1 to 2.9 of the design, and:

7. With the stand-in CLI working on a step, every page is closed. The step ends, its result is saved, and a page opened later shows it.
8. The same with the stand-in started from a VS Code window with `xdevAi.daemon.mode` off is a known limit, and the README says so.

W2:

9. Two daemons and one real `ops-server.cjs` end with the same skills, notes and artifacts. A note changed on both sides is kept twice, and the earlier version can be read.
10. A test lists every field a daemon sends and fails on one that is not on the written list. A secret, a token and an account folder put in the state are in no request.
11. A backup restored into an empty data folder gives the same library, documents, users and audit entries.

W3:

12. With `publicUrl` unset, every check of the design's part 3.10 passes unchanged.
13. With it set: the public `Host` with the loopback `Origin`, and the reverse, get 403; a third host gets 421; `/local/hello` with an `X-Forwarded-For` header is refused.
14. A second person of the same provider is refused, and the refusal is in the audit log.

W4:

15. With a daemon running and the mode `auto`, a VS Code window starts no worker and no MCP server, shows the daemon's run, and answers its approval dialog. Closing the window leaves the step running.
16. With no daemon, `npm run test:host` passes as before.

Every step: `npm test` and `npm run test:host` green, a line under **Unreleased** in `CHANGELOG.md`, and the README.

## Files and symbols to change

- W0: `src/daemon/cli.ts` (`open`, `runCli`, usage), `src/daemon/paths.ts` (`editors`), `src/daemon/main.ts` (the folder's mode), `src/daemon/pty-client.ts` and `src/daemon/pty-host-main.ts` (the port), `src/daemon/settings.ts`; `test/daemon-start.test.cjs` and the other `test/daemon-*.test.cjs`.
- W1: as the phase 2 plan says.
- W2: `src/observe-command.ts`, `src/knowledge-command.ts` over the ports; `server/store.cjs`, `server/library.cjs`, `server/ops-server.cjs`.
- W3: `src/daemon/http.ts` (`Host`, `Origin`, `shellCsp`), `src/daemon/ws.ts`, `src/daemon/pty-protocol.ts` (`streamRequestCheck`), `src/daemon/auth.ts`, `src/daemon/web/terminal-stream.ts`.
- W4: a new shell client in `src/`, `src/extension.ts`, `src/squad-view.ts`.

## Risks

| Risk | Effect | What reduces it |
| --- | --- | --- |
| Workers are children of the daemon (the design, part 3.1), so a crash or a restart of the daemon still stops them | A step is lost, less often than with a tab | `update` waits until no step works (the design, part 3.11); **Continue** for a stopped step |
| The public address opens a program with the power of a shell | Whoever gets a session runs any command as that person | Off by default; its own security review; short sessions; the tunnel stays the recommended way |
| Moving about 4,500 lines of Squad and MCP code breaks the extension | Regressions for today's users | The risks and steps of the phase 2 plan; no new Squad feature in the extension during W1 |
| Skills and notes from the store are instructions to every member's agents | One member, or whoever takes over the server, can steer them | As today: tokens per machine, revocable; the workspace's shelf changes only on the site; versions (T2) show what changed |
| The terminal library on Linux is a beta fork | Terminals could fail on some distributions | The tests with a real pty passed on one Linux x64 computer on 2026-12-22; W0 runs it by hand |

## Open questions

The reviewer took every recommendation on 2026-12-22.

1. **What the store holds.** This spec reads "kho dùng chung" as skills, memory notes, artifacts, documents and the knowledge repository, not a shared git host for code. Recommended: yes, as in part 4.
2. **The order.** Recommended: W0, W1, W2, W3, W4. If the phone matters more than the team's store, W3 can go before W2.
3. **No new Squad feature in the extension during W1.** Recommended: yes, fixes only.
4. **Sign-in at the public address.** Recommended: the one-time code first, and the company provider when a second person sets up a server.
5. **T2 and T6 inside W2.** Recommended: yes; without them a shared store can lose a member's text with no way back.
6. **The draft plan of phase 2.** W1 is that plan, with its own eight open questions. Recommended: approve it with its recommended answers.
