# Start the daemon with the computer: design

Status: approved by the reviewer on 2026-12-23, with the recommended answer to the open question at its end. The plan is settled by Lead with the recommended options, as the reviewer allowed the same day. The reviewer asked for it on 2026-12-23 ("làm autostart luôn đi"). It is the first item of phase 4 of `docs/specs/2026-12-12-standalone-web-design.md` (part 3.11, "Start at sign-in"), brought forward, for Linux. This revision takes in an independent review of the first draft (`270e34f`).

Read from `feat/team-store` at `d2ef812`. A claim about the code cites `file:line`. "Tried" was run on this computer on 2026-12-23 (systemd 259) with a dummy process, not with the daemon. "Manual" is from the manual pages of that version and was not tried. **[Inference]** marks what was neither.

## Goal

After a server restarts, also after a power cut, the daemon runs again without anybody signing in. One command sets it up and one takes it away.

## What exists today

| What | Today | Source |
| --- | --- | --- |
| Start | `xdev-ai start` makes a detached process. Nothing starts it after a restart of the computer | `src/daemon/cli.ts:84` |
| Started in a terminal of code-server | The process belongs to the service of code-server. A program with the usual `KillMode` of systemd ends when that service restarts (tried) | `/proc/self/cgroup` of such a terminal |
| Terminals | Kept by the pty host, a detached child that outlives the daemon. A new daemon uses the one that runs | `src/daemon/pty-client.ts:144`, `:294` |
| The lock of the data folder | Holds a process number. It counts as held while any process has that number | `src/daemon/main.ts:73` |
| After a start | The projects that are sent to the operations web are opened again, without a page | `src/daemon/main.ts:143` |

**The lock is a fault for this goal.** After a power cut the lock stays, and its number can belong to another program. The daemon then says that one "already runs" and ends. Tried with a copy of the function and process 1.

## Non-goals

- macOS and Windows (the open question), and the desktop app, which starts the daemon itself.
- Going on with what the restart ended. The terminals end with the computer, and a step that was working is not started again: a person starts it.
- Starting the MCP server of a project that no page has opened and that is not sent to the operations web. It starts when a page opens the project, as today.
- Computers without systemd. They get a message that says so.
- Updates, and the secret store of the operating system: the rest of phase 4.

## Design

### Commands

| Command | What it does |
| --- | --- |
| `xdev-ai service install [--port <port>] [--data <folder>] [--dry-run]` | Writes the unit, turns it on, and starts the daemon when none runs. With `--dry-run` it prints the unit and the commands and changes nothing |
| `xdev-ai service remove` | Turns the unit off and deletes it. It needs no data folder. A daemon that runs goes on until `stop` |
| `xdev-ai status` | Gains one line about the service (below) |

One unit per person, `~/.config/systemd/user/xdev-ai.service`, mode `0600`. Installing again replaces it and says what changed.

The port is the one given; else the one of the daemon that runs on this data folder; else 8790. `install` says which it wrote.

### The lock

The daemon writes `daemon.boot` beside `daemon.lock`: its process number and the id that Linux gives each start of the computer (`/proc/sys/kernel/random/boot_id`). A lock with the same number and another id is stale and is taken. Without that file, or on another system, the lock counts as today. `daemon.lock` keeps its form, because an older version reads the whole file as a number.

The time of the file is not used: a clock that is set right after the start would make a fresh lock look old, and two daemons would run on one folder.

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
OOMPolicy=continue
Restart=on-failure
RestartSec=5
RestartPreventExitStatus=4

[Install]
WantedBy=default.target
```

- **`KillMode=process`** keeps the terminals when the daemon stops or crashes, as today. Tried: after `kill -9` of the main process the child lived on and systemd started the main process again; after `stop` the child lived on. With the usual mode the child ended.
- **`OOMPolicy=continue`**: when the computer runs out of memory and one test run is killed, the daemon and the other steps go on. The usual policy stops the whole service (manual).
- **Exit code 4** is new: "a daemon already runs for this data folder". Without it systemd would try again and again beside a daemon started by hand. Tried: one start, no second.
- **`--data` is always written**, as a full path, so an editor installed later does not make the choice unclear.
- **`PATH`** is the one of the shell that ran `install`: a service gets a short one, and `claude` or `node` from a version manager would not be found. `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` (and in small letters), `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR` go along when they are set and hold no user name or password. One that does is named and not copied, with the command to add it.
- Values are quoted for systemd (`%`, `$`, `"`, `\`); one with a line break is refused.

### Without anybody signed in

A person's services run only while that person is signed in, unless "linger" is on. **Without linger nothing is installed**: the service would end at sign-out with its terminals and steps (manual), which is worse than the detached daemon of today.

`install` therefore goes in this order:

1. No systemd on the computer, or run through `npx` (a cache that npm may clear): refused, nothing is written.
2. Linger is off: it explains and asks y/N. A yes runs `loginctl enable-linger <user>`, with the name, because a terminal of code-server has no session of its own. With a no, or with nobody to ask, it prints that command and ends.
3. It waits up to 10 seconds for the person's service manager, which linger starts, and uses `/run/user/<uid>` when `XDG_RUNTIME_DIR` is not set. A terminal of code-server has none (seen here).
4. It writes the unit and turns it on.

On this computer a person may turn linger on for themself without a password (`set-self-linger` is `yes` in `org.freedesktop.login1.policy`). Where that is refused, the message gives the command for an administrator.

The question says what a yes means: the daemon then runs while nobody is signed in, with the sign-ins and tokens in its data folder, and carries out what people approve on the operations web where that is on.

### With the unit installed

- `start` has systemd start the unit instead of making a process of its own, when the unit is for the same data folder. It first clears the count of starts (`reset-failed`), since systemd counts those by hand too (manual). `--port` with another port than the unit's is refused with the command that changes it.
- `stop` waits until the process has ended; a `start` right after it would otherwise do nothing. The daemon ends with exit code 0, so systemd leaves it off until the next `start` or restart of the computer.
- `install` never stops a daemon that runs, since a step may be working. It says that the service takes over after `xdev-ai stop --terminals` and `start`. Without `--terminals` the terminals stay in code-server's service.
- The daemon no longer has the variables of the shell that ran `start`. `SSH_AUTH_SOCK` is one: a push with a key that needs an agent can fail. `install` says so when it is set, and the README does.
- `status` says one of: starts with the computer; linger was turned off since; the program that the unit names is gone, as after an update of Node.js by a version manager; installed for another data folder; not installed. Each but the first and the last with the command that mends it.

### Turned down

- **A system service** in `/etc/systemd/system`: needs an administrator, and one more setting for each person.
- **`crontab`**: no start after a crash, and an edit of a file that is the person's.
- **`KillMode=control-group`**: every terminal would end with each restart of the daemon.
- **Reading the login shell's `PATH` at each start**, as the desktop app does: a profile that waits for input would keep the daemon from starting.

## Files and symbols to change

| File | Change |
| --- | --- |
| `src/daemon/service.ts` (new) | `unitText`, `readUnit`, `serviceState`, `installService`, `removeService`, `startService`; commands go through one injected `run(command, args)` |
| `src/daemon/main.ts`, `src/daemon/paths.ts` | `lock` with `daemon.boot`; a class of its own for "already runs"; `main` ends with code 4 for it |
| `src/daemon/cli.ts` | `commandOptions`, `usage`, `runCli`: `service install`, `service remove`, the line of `status`, `start` through the unit, `stop` that waits |
| `scripts/pack-web.cjs`, `README.md`, `CHANGELOG.md` | "On a server": how to install, and what a restart ends |
| `test/daemon-service.test.cjs` (new), `test/daemon-cli.test.cjs`, `test/daemon-start.test.cjs` | The checks below |

## Acceptance checks

`npm test` passes with tests that show:

1. `--dry-run` prints the unit and the commands; no file is written and no command is run.
2. The unit for a path with a space, `%`, `$`, `"` and `\` equals a text written by hand in the test. `systemd-analyze --user verify` accepts it where that program exists.
3. `install` goes in the order above: with linger off and a no, no file is written; with a yes, the command names the user and comes before the first `systemctl`. The unit has mode `0600`. The daemon is started only when none runs.
4. The port written is the given one, else the running daemon's, else 8790.
5. A lock with the number of a live process and another boot id is taken. With the same id it is refused, and so is one without `daemon.boot`. A real second daemon ends with code 4 and the first goes on.
6. With the unit for this data folder, `start` starts the unit and makes no process; for another folder it does as today; with another `--port` it is refused.
7. `stop` followed at once by `start` leaves a daemon that answers.
8. `PATH` is in the unit. A proxy address with a password is named and is not in it. Without `XDG_RUNTIME_DIR`, `systemctl` is run with the folder of the user.
9. `npx` and a computer without systemd are refused, and nothing is written.
10. `remove` works with several editors installed, leaves no file of xDev AI's, and does not stop the daemon.
11. `status` tells the five states apart.

By me, on this computer, with a throwaway data folder, a unit with another name and a free port. This turns linger on for your user while it runs, and off again after it:

12. Install, then `kill -9` of the daemon: it answers again and a terminal that was open still answers. `stop`: it stays off. `remove`: nothing of xDev AI's is left.

By the reviewer:

13. Restart the server without signing in: `xdev-ai status` says that the daemon runs.

## Open questions

1. **Linux only?** Recommended: yes. It is the case that was asked for, and it can be tried here. macOS (LaunchAgent) and Windows (`Run` key) stay in phase 4: neither can be tried on this computer.
