# Start the daemon with the computer: design

Status: draft for the reviewer. Nothing here is built. The reviewer asked for it on 2026-12-23 ("làm autostart luôn đi"). It is the first item of phase 4 of `docs/specs/2026-12-12-standalone-web-design.md` (part 3.11, "Start at sign-in"), brought forward, for Linux.

Read from `feat/team-store` at `d2ef812`. A claim about the code cites `file:line`. "Tried" was run on this computer on 2026-12-23 (systemd 259) with a dummy process, not with the daemon. **[Inference]** and **[Unverified]** mark what was neither read nor tried.

## Goal

After a server restarts, the daemon runs again without anybody signing in. One command sets it up and one takes it away.

## What exists today

| What | Today | Source |
| --- | --- | --- |
| Start | `xdev-ai start` makes a detached process. Nothing starts it after a restart of the computer | `src/daemon/cli.ts:84` |
| Started in a terminal of code-server | The process belongs to the service of code-server. A program with the usual `KillMode` of systemd ends when that service restarts (tried with the dummy) | `/proc/self/cgroup` of such a terminal |
| Terminals | Kept by the pty host, a detached child that outlives the daemon | `src/daemon/pty-client.ts:144` |
| A second daemon on one data folder | Ends with an error, exit code 1 | `src/daemon/main.ts:73` |
| After a start | The projects that are sent to the operations web are opened again, without a page | `src/daemon/main.ts:143` |

## Non-goals

- macOS and Windows (question 1), and the desktop app, which starts the daemon itself.
- Going on with what the restart ended. The terminals end with the computer, and a step that was working is not started again: a person starts it.
- Starting the MCP server of a project that no page has opened and that is not sent to the operations web. It starts when a page opens the project, as today.
- Updates, and the secret store of the operating system: the rest of phase 4.

## Design

### Commands

| Command | What it does |
| --- | --- |
| `xdev-ai service install [--port <port>] [--data <folder>] [--dry-run]` | Writes the unit, turns it on, and starts the daemon when none runs. With `--dry-run` it prints the unit and the commands and changes nothing |
| `xdev-ai service remove` | Turns the unit off and deletes it. A daemon that runs goes on until `stop` |
| `xdev-ai status` | Gains one line: starts with the computer, only when you sign in, or not at all |

One unit per person, `~/.config/systemd/user/xdev-ai.service`, mode `0600`. Installing again replaces it and says what changed. No administrator rights are used.

### The unit

```ini
[Unit]
Description=xDev AI daemon
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
ExecStart="/path/to/node" "/path/to/dist/daemon/main.js" --data "/path/to/data" --port 8790
Environment="PATH=…"
KillMode=process
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=4

[Install]
WantedBy=default.target
```

- **`KillMode=process`** keeps the terminals when the daemon stops or crashes, as today. Tried: after `kill -9` of the main process the child lived on and systemd started the main process again; after `stop` the child lived on. With the usual mode the child ended.
- **Exit code 4** is new: "a daemon already runs for this data folder". Without it systemd would try again and again beside a daemon started by hand. Tried: one start, no second.
- **`--data` is always written**, as a full path, so an editor installed later does not make the choice unclear.
- **`PATH`** is the one of the shell that ran `install`: a service gets a short one, and `claude` or `node` from a version manager would not be found. `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (and in small letters), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR` go along when they are set and hold no user name or password. One that does is named, not copied, with the command to add it (`systemctl --user edit xdev-ai`).
- Values are quoted for systemd (`%`, `"`, `\`); one with a line break is refused.

### Without anybody signed in

A person's services run only while that person is signed in, unless "linger" is on (`loginctl enable-linger`). `install` looks at it, and when it is off explains it and asks y/N. With a no, or with nobody to ask, it prints the command and says that the daemon starts at sign-in only.

On this computer a person may turn it on for themself without a password (read in `org.freedesktop.login1.policy`: `set-self-linger` is `yes`). Where that is refused, the message gives the command for an administrator.

The question says what it means: the daemon then runs while nobody is signed in, with the sign-ins and tokens in its data folder, and carries out what people approve on the operations web where that is on.

### With the unit installed

- `start` asks systemd to start the unit instead of making a process of its own, when the unit is for the same data folder. The daemon then never belongs to code-server's service. `--port` with another port than the unit's is refused with the command that changes it.
- `stop` stays as it is. The daemon ends with exit code 0, so systemd leaves it off until the next `start` or restart of the computer.
- `install` never stops a daemon that runs, since a step may be working. It says that the service takes over after `stop` and `start`.
- `status` says when the program that the unit names is gone, as after an update of Node.js by a version manager, and gives the command to install again.
- `systemctl --user` needs `XDG_RUNTIME_DIR`. A terminal of code-server has none (seen on this computer): `/run/user/<uid>` is used when it exists.

### When it cannot be installed

- **Run through `npx`**: refused, because that folder is a cache that npm may clear. The message names `npm install -g @xdev-asia/ai-web`.
- **No systemd for the person** (a container, some WSL): exit code 1 and an `@reboot` line for `crontab` to add by hand. xDev AI does not change the crontab.

### Turned down

- **A system service** in `/etc/systemd/system`: needs an administrator, and one more setting for each person.
- **`crontab` for everybody**: no start after a crash, and an edit of a file that is the person's.
- **`KillMode=control-group`**: every terminal would end with each restart of the daemon.
- **Reading the login shell's `PATH` at each start**, as the desktop app does: a profile that waits for input would keep the daemon from starting.

## Files and symbols to change

| File | Change |
| --- | --- |
| `src/daemon/service.ts` (new) | `unitText`, `readUnit`, `serviceState`, `installService`, `removeService`, `startService`; commands go through one injected `run(command, args)` |
| `src/daemon/cli.ts` | `commandOptions`, `usage`, `runCli`: `service install`, `service remove`, the line of `status`, `start` through the unit |
| `src/daemon/main.ts` | `lock` throws a class of its own; `main` ends with code 4 for it |
| `scripts/pack-web.cjs`, `README.md`, `CHANGELOG.md` | "On a server": how to install, and what a restart ends |
| `test/daemon-service.test.cjs` (new), `test/daemon-cli.test.cjs` | The checks below |

## Acceptance checks

`npm test` passes with tests that show:

1. `--dry-run` prints the unit and the commands; no file is written and no command is run.
2. The unit of a path with a space, `%` and `"` reads back to the same path; `systemd-analyze --user verify` accepts it where that program exists.
3. `install` writes the unit with mode `0600`, turns it on, and starts it only when no daemon runs. A yes turns linger on; a no, or nobody to ask, prints the command.
4. A real second daemon on one data folder ends with code 4, and the first goes on.
5. With the unit for this data folder, `start` starts the unit and makes no process; with a unit for another folder it does as today.
6. A proxy address with a password is named and is not in the unit.
7. `npx` and a computer without systemd are refused as described, and nothing is written.
8. `remove` leaves no file of its own and does not stop the daemon.
9. `status` tells the four states apart: with the computer, at sign-in only, not installed, program gone.

By me, on this computer, with a throwaway data folder, a unit with another name and a free port:

10. Install, then `kill -9` of the daemon: it answers again and a terminal that was open still answers. `stop`: it stays off. `remove`: nothing is left.

By the reviewer:

11. Restart the server without signing in: `xdev-ai status` says that the daemon runs.

## Open questions

1. **Linux only?** Recommended: yes. It is the case that was asked for, and it can be tried here. macOS (LaunchAgent) and Windows (`Run` key) stay in phase 4: neither can be tried on this computer.
2. **Linger: ask, or only print the command?** Recommended: ask during `install`. Without it the daemon does not come back after a restart until somebody signs in, which is what this is for.
