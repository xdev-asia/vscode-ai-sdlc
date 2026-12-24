# Start the daemon with the computer: the code plan

Status: settled on 2026-12-23 with the recommended option of each choice, as the reviewer allowed the same day. Branch: `feat/service-install`, from `docs/autostart-and-folder-projects-specs`, which is on `feat/team-store`.

Source of truth: `docs/specs/2026-12-23-service-install-design.md` (**the spec**), its acceptance checks 1 to 13. Where the code asks for something the spec does not say, the choice is in the table below.

## Steps, each with its tests first

1. The lock: `daemon.boot`, the class `DaemonRuns`, exit code 4 (`src/daemon/main.ts`). Check 5.
2. The unit as text and back: `unitText`, `readUnit` (`src/daemon/service.ts`). Checks 2 and 8.
3. `installService`, `removeService`, `serviceState`, `startService`, over an injected `run`. Checks 1, 3, 4, 8, 9, 10 and 11.
4. The command line (`src/daemon/cli.ts`). Checks 1, 3, 6, 7, 9, 10 and 11 through `runCli`.
5. `README.md`, the README of the package (`scripts/pack-web.cjs`), `CHANGELOG.md`.
6. Check 12 by hand on this computer; an independent review; the whole test run.

## Choices

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 1 | A file `xdev-ai.service` that xDev AI did not write | Left alone: `install` and `remove` refuse and name it. The first line of ours says who wrote it | To write over it |
| 2 | Where the unit goes | `~/.config/systemd/user`, whatever `XDG_CONFIG_HOME` says in the shell | The shell's `XDG_CONFIG_HOME`: the service manager does not know it |
| 3 | Turning the unit on fails | The file that was written is taken away again, or the earlier one put back, and the message of `systemctl` is shown | A unit that is half installed |
| 4 | Whether linger is on | Asked of `loginctl show-user`; no answer counts as off, since that is what it says for a person who is not signed in | Reading `/var/lib/systemd/linger`, which is the inside of systemd |
| 5 | `start` when the program of the unit is gone | Refused with the command that installs again | To wait 10 seconds for a daemon that cannot come |
| 6 | `stop` | Waits for the end of the process only when the unit is for this data folder. The daemon also ends its process itself once it has stopped | To wait always: without the unit nothing depends on it |
| 7 | An unfinished `daemon.boot` | Counts as absent, so the lock counts as today | To take the lock: two daemons are worse than one that asks to be started |
| 8 | `remove` while the daemon runs | The unit is copied to the folder of units that ends with the computer (`$XDG_RUNTIME_DIR/systemd/user`). Without a file, systemd forgets `KillMode=process`, and the next stop or crash would end every terminal (run) | To delete the file only. Check 10 therefore holds once that daemon has stopped and the computer started again |
| 9 | `install` for another data folder while the service runs a daemon | Refused, with the command that stops that one: systemd does not start a unit that runs | To write the unit and start nothing |
| 10 | `install` that started the daemon | Waits until it answers, says its port, and ends with 1 when none does | To say that it works because systemd took the unit |
| 11 | `stop` when no daemon answers | Also stops the unit for this data folder: systemd starts a crashed daemon again after five seconds | To say only that none runs |
| 12 | `remove` while the person's service manager does not run | The file and its link are taken away without it | To refuse |

The independent review of 2026-12-23 found eleven faults; choices 8 to 12 come from it. Each has a test whose name starts with "review". 8 and 11 were also run with the real systemd, with a unit of another name and a throwaway data folder.
