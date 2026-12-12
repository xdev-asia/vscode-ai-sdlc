# AI terminal hang design

Status: draft for the reviewer. The human reviewer has decided to do both fixes below, with the limit at 2 terminals per account. Nothing in `src/` or `media/` is changed by this task; the code is a later task.

Read from: `main` (7b17690). A statement marked **[Unproven]** was not measured or read here; **[Inference]** is a conclusion drawn from what was measured. Measured on one Windows 11 machine (16 logical processors, 32 GB, Node 24, VS Code 1.150.0 in the e2e window) on 2026-12-12.

## Problem

The whole VS Code window hangs when many xDev AI terminals (Claude Code) are open. These facts were **reported by the lead from the user's machine and VS Code logs, not re-checked here**:

- `renderer.log` has "Extension host (LocalProcess) is unresponsive" 5 times between 12:25 and 13:05 on 2026-12-11/12, 2 to 10 seconds each. VS Code's profiler named no extension.
- The large Crashpad dumps of that day came from e2e test windows (`xdev-e2e-*`), not from the user's window.
- The workspace remembers 1 terminal, so terminal restore is not the cause.
- The MCP HTTP server (`src/mcp-transport.ts`) is stateless and light. (In this document's own harness the MCP server is not started, so it is not in the measurements.)
- One run of the quota status line cost about 107 ms on the user's machine.

## The status line and its cadence

Every Claude terminal opened by `prepareTerminal` (`src/ai-terminal.ts`) gets `--settings media/claude-quota-settings.json`, a `statusLine` that runs `node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"` (`media/claude-quota.cjs`), which writes `.xdev-quota.json` in `CLAUDE_CONFIG_DIR`.

Source: <https://code.claude.com/docs/en/statusline> (`docs.claude.com/en/docs/claude-code/statusline` redirects there), read 2026-12-12. Section "When the status line updates":

> Your script runs once when a session starts, including when you resume one. After that, it runs again when: A new assistant message arrives; `/compact` finishes; The permission mode changes; Vim mode toggles; You change the `command` in your `statusLine` settings; A `refreshInterval` timer elapses, if you set one; A rate-limit window in the data your script last received reaches its `resets_at` time; A warm prompt cache in the data your script last received reaches its `expires_at` time.

> Claude Code debounces updates at 300ms, so rapid changes batch together and your script runs once after the changes stop. [...] If a new update triggers while your script is still running, Claude Code cancels the in-flight script.

Section "Windows configuration": "On Windows, Claude Code runs status line commands through Git Bash when Git Bash is installed, or through PowerShell when Git Bash is absent." The page also says "Your status line script runs frequently during active sessions."

So the runs are event driven, not on a fixed rate. How many events a real busy session has per second is **[Unproven]**: the harness assumes a mean (below) and reports two.

## The load harness

`node e2e/run.cjs load` (suite `e2e/suite-load.cjs`, stand-in `e2e/fake-claude.cjs` under `XDEV_E2E_LOAD`) opens N AI terminals through `xdevAi.openTerminal`, as the other suites do, and measures 60 s after a 5 s settling time. One VS Code window per run, modes in turn (`XDEV_E2E_LOAD_MODE=quota,off,...` repeats or alternates them).

The stand-in:

- redraws a 40-line coloured screen every 100 ms (the same in every mode);
- has simulated assistant-message events at random times, on average every `XDEV_E2E_LOAD_EVENT_MS` (1000 ms by default, 400 ms for the faster runs), each uniform between 0.5 and 1.5 times the mean. This rate is an assumption: **[Unproven]**;
- after each event, waits 300 ms (a new event restarts the wait, the documented debounce), then runs the status line command of its `--settings` file with `bash -c` (Git Bash, as Claude Code does on Windows) with a `rate_limits` JSON on standard input;
- when a new run is due while one is still going, kills the earlier one (`child.kill()`, which ends `bash.exe`; whether its `node` child survives, and whether Claude Code ends the process tree, was not checked). That is the documented cancel.

Modes:

| Mode | What the stand-ins run |
| --- | --- |
| `quota` | As shipped: every terminal has the status line. |
| `off` | No status line. The project folder holds its own `.claude/settings.json` `statusLine`, so `canCaptureClaudeQuota` returns false and no terminal gets `--settings`. The screen output stays. |
| `precheck` | Fix (a), applied by the stand-in only: the command is wrapped in the pre-check below. The stand-in also writes the stamp and text files after a good run, as the changed hook would. |
| `cap2` | Fix (b), applied by the stand-in only: all 10 terminals still get `--settings`, but only the first 2 sessions to start run the status line. |
| `both` | `precheck` and `cap2`. |

The e2e window has only xDev AI loaded; it is started with `--disable-gpu` (`e2e/run.cjs` line 135) and no MCP server. The user's window has other extensions, in particular the Claude Code extension, and a GPU renderer. See the open suspects.

### Results: 10 terminals, events every 1000 ms on average

Count of runs is **started** runs (the stand-in logs a line when it spawns, and another when the run ends; runs that ended after the window are in "started" only). Ended runs are split into finished and cancelled.

| Run | Mode | Started in 60 s | Finished / cancelled | Machine CPU busy | Ext host loop delay p50 / p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | quota | 598 | 442 / 155 | 15.3 % | 15.58 / 22.95 / 28.84 | 172 |
| 2 | off | 0 | none | 4.5 % | 15.59 / 24.48 / 29.93 | 250 |
| 3 | quota | 597 | 546 / 51 | 15.3 % | 15.56 / 20.84 / 25.61 | 250 |
| 4 | off | 0 | none | 4.8 % | 15.61 / 24.87 / 25.85 | 297 |
| 5 | precheck | 600 | 455 / 145 | 9.8 % | 15.57 / 22.04 / 25.23 | 187 |
| 6 | cap2 (2 of 10 sessions) | 117 | 90 / 27 | 6.6 % | 15.58 / 23.33 / 25.66 | 141 |
| 7 | both | 119 | 91 / 28 | 5.4 % | 15.61 / 24.84 / 31.06 | 203 |

### Results: events every 400 ms on average (a busier session)

| Mode | Started in 60 s | Finished / cancelled | Machine CPU busy | Ext host loop delay p50 / p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- | --- |
| quota | 1084 | 764 / 310 | 23.6 % | 15.58 / 19.25 / 25.15 | 125 |
| both | 229 | 173 / 54 | 6.8 % | 15.56 / 22.25 / 25.79 | 125 |

### Results: 20 terminals, events every 1000 ms

| Mode | Started in 60 s | Finished / cancelled | Machine CPU busy | Ext host loop delay p50 / p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- | --- |
| quota | 1187 | 850 / 336 | 24.8 % | 15.57 / 19.60 / 26.92 | 173 |
| off | 0 | none | 5.3 % | 15.59 / 23.17 / 25.54 | 141 |

### Cost of one run, by form of the command

Measured in a window with nothing else running: 60 runs one after the other per form, three rounds, an idle stretch before each, the machine's busy CPU minus the idle rate, median of the rounds (`XDEV_E2E_LOAD_CALIBRATE=1`). The CPU counts every process on the machine in that time, so `bash.exe`, `node.exe`, and anything else (antivirus, console host). It is noisy: the rounds are shown.

| Form | Wall time per run | Machine CPU per run (median; the three rounds) |
| --- | --- | --- |
| `bash -c true` (the shell alone) | 39 ms | 43 ms (42, 63, 43) |
| shipped: bash + `node -e` hook | 86 ms | 107 ms (101, 107, 116) |
| pre-check skips (bash built-ins only) | 43 ms | 57 ms (65, 57, 32) |
| pre-check runs the hook (bash + node) | 98 ms | 75 ms (75, 138, 56) |

Earlier on the same machine, node alone cost 59 to 63 ms of processor time per hook run (PowerShell `TotalProcessorTime`, resolution about 15 ms). So node is a little over half of one run, and `bash.exe` (and the rest) the other part. The CPU split between them is **[Inference]** from the difference between rows; it was not measured per process.

### What the tables show, and how far to trust it

- **The status line is the load.** Same screen output in both modes; the machine goes from 4.5 to 4.8 % busy (`off`) to 15.3 % (`quota`), twice, with 598 and 597 runs. At 400 ms events it is 23.6 %, at 20 terminals 24.8 %. Per started run the machine delta is about 0.17 s of CPU (`(15.3 - 4.65) % x 16 threads x 60 s / 598`), above the 0.10 s of the calibration. The difference is not explained: **[Unproven]** (killed runs, antivirus, console host are candidates).
- **Both fixes help, as the harness models them.** `precheck` took the machine to 9.8 %, `cap2` to 6.6 %, `both` to 5.4 % at 1000 ms events and 6.8 % at 400 ms events (against 15.3 % and 23.6 %). `precheck` does not lower the number of runs (600), only their cost; `cap2` lowers the number (117). The `precheck` row has 145 cancelled runs, against 51 in run 3; the cancelled counts of the two `quota` runs (155 and 51) differ by a factor of 3 with the same run count, so the cancelled count is not a stable figure here.
- **Each row is one 60 s run**, except `quota` and `off`, which were run twice, in turn. The pairs agree closely on run count and machine CPU (15.3 / 15.3 %; 4.5 / 4.8 %). The other rows have no repeat.
- **The extension host did not slow down in any mode.** The loop delay p50 is 15.6 ms and the p99 is 19 to 25 ms in every row, `off` included. The p50 of 15.6 ms is the resolution of the measure in this setup (10 ms timer on Windows), the same in the idle probe; the usual Windows timer tick is 15.625 ms **[Inference, not looked up]**.
- **The 20-terminal extension host CPU difference of the first report (250 ms against 94 ms) was noise.** In this matrix the `off` runs have 250, 297, and 141 ms, and the `quota` runs 172, 250, 125, and 173 ms; the host CPU does not follow the mode. It is also coarse: `process.cpuUsage` moved in steps of about 15 to 125 ms here. The first report's higher `quota` figure was not repeated.
- **An earlier version of the harness ran the status line every 300 ms without pause** (1906 runs and 36 % machine CPU at 10 terminals, 2651 runs and 83 % at 20). That was not the documented behaviour, which is event driven, debounced, and cancelling; those numbers are superseded and are not used. This is also why the machine CPU figures above are much lower.

### Other suspects, measured in the extension host (10 terminals, status line off, 10 s measure)

Each line is the loop delay of the extension host during the action, with the host CPU. These ran in one window, once.

| Probe | Duration | Loop delay p50 / p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- |
| Idle, 10 terminals | 20 s | 15.61 / 23.90 / 25.61 | 125 |
| The Accounts view shown and the sidebar closed, 20 times (fires `accountsChanged`, as the focus listener does when the view is visible) | 9 s | 15.65 / 24.92 / 27.82 | 422 |
| `xdevAi.refreshUsage` 10 times (forced: `claude auth status` for each account via `execFile`) | 4.6 s | 15.56 / 24.18 / 25.53 | 125 |
| Overview panel open with its 5 s timer (`src/overview-command.ts`, `refreshMs = 5_000`, `post()` only while the panel is visible) | 30 s | 15.61 / 24.69 / 30.64 | 0 |
| Overview open, 5 terminals closed and 5 opened (`post()` on each open and close) | 10 s | 15.61 / 24.90 / 25.61 | 125 |

- **Window focus changes cannot be made from an extension host** (VS Code's `onDidChangeWindowState` fires from the real window). The view probe runs the same listener work while the view is visible; the real focus event was not tested: **[Unproven]**.
- `src/usage-status.ts` refreshes on focus and every 15 s while focused (`setInterval`, only when no read runs), but the code runs `claude auth status` (`readAccountUsage` in `src/account-usage.ts`, `execFile`, 8 s timeout) only for accounts that are due: `refreshInterval = 5 * 60_000` (30 s for a signed-out account), or when forced. A focus event on its own reads the `.xdev-quota.json` files and, when due, starts one `claude auth status` per due account. The forced probe above started them for all accounts 10 times without a visible effect on the loop.
- **None of these showed lag.** The forced refresh ran `claude auth status` of the stand-in, not of Claude Code, which may take longer: **[Unproven]**. The host CPU numbers are too coarse to say more than that no probe took seconds.

## What the evidence supports

| Suspect | Verdict | Why |
| --- | --- | --- |
| 1. The quota status line starts many processes | Supported as a load, not shown to freeze the host | With events every second, 10 terminals start about 10 runs a second and the machine goes from 4.5 % to 15 % busy; 23 % with events every 400 ms; the cost grows with the number of busy terminals. The extension host loop was not slowed even then. |
| 2. Listeners that scale with terminals or focus (`src/ai-terminal.ts`, `src/usage-status.ts`, `src/overview-command.ts`) | No sign in the probes | See the probe table. Real focus events were not tested. |
| 3. VS Code's own rendering of many TUIs | Not tested | The `off` rows carry the same screen output with the machine at 4.5 to 5.3 % CPU; the window had no GPU, the output is not Claude Code's, and the renderer process was not measured: **[Unproven]**. |
| 4. Other extensions in the user's extension host (open) | Not represented | The e2e host runs only xDev AI. The user's host also runs other extensions, for example the Claude Code extension, which was not measured. The profiler named none: **[Unproven]** either way. |

Plain summary: the harness shows the status line is a heavy, avoidable load on the machine that scales with busy terminals. It does not reproduce an unresponsive extension host and found no sign in xDev's listeners, so the cause of the five events is **not established**. The fixes lower a measured load; they are not proven to remove the hang.

Related: `docs/specs/2026-12-10-git-bash-holder-design.md` records that Claude Code ends an in-flight status line run and that ended Git Bash starts can break the shared table. Fewer and cheaper runs also lower that exposure.

## Goal

With many AI terminals open, the quota status line costs a bounded number of process starts per second, whatever the number of terminals, each start is cheaper, and the quota of each account is still captured.

## Non-goals

- A fix of Claude Code's status line cadence, of VS Code's terminal rendering, or of other extensions.
- Changing terminal restore, the MCP server, or the polling in `src/usage-status.ts`; they showed no cost here.
- Removing the live quota reading (`.xdev-quota.json`).
- Reopening the limit of 2 per account, which the human reviewer decided.

## Fix (a): a pre-check before node

The status line command skips `node` when the last run was recent. Most runs then cost the shell only.

**The files.** `media/claude-quota.cjs` also writes two small files in `CLAUDE_CONFIG_DIR`, next to `.xdev-quota.json` and with the same temporary-file-and-rename and `0600` mode:

- `.xdev-quota.stamp`: one line, the Unix seconds of the run (`Math.floor(observedAt / 1000)`).
- `.xdev-quota.txt`: one line, the text the hook prints today (`5h 10% · 7d 20%`), so a skipped run still shows the quota in the status line.

A run that finds no usable `rate_limits` writes neither and prints nothing, as today.

**Why a stamp file and not the file's modification time.** The first form measured used `find -mmin`; it was close to node's own cost (about 79 ms of machine CPU per run against 101, one measurement). Reading the stamp with bash built-ins only (`read`, `printf -v`, no `find`, no `cat`, no `$(...)`) measured 43 ms wall and about 57 ms of machine CPU, against 39 ms and 43 ms for the shell alone and 86 ms and 107 ms shipped (table above).

**The time N = 30 s.** The quota windows are 5 hours and 7 days long (`five_hour`, `seven_day` in `media/claude-quota.cjs`); one percent of the 5-hour window is 3 minutes, so a reading up to 30 s old is under 0.2 % of the window stale. The usage status polls the files every 15 s, so a shorter N would not be seen. With N = 30 s one terminal starts `node` at most twice a minute, whatever the number of events. A longer N (60 s) saves little more: the runs cost the shell anyway. The alert at the threshold (`quotaAlertPercent`) can be at most 30 s late once Claude reports it, **[Inference]** since the run that crosses the threshold may itself be skipped.

**Git Bash form** (`media/claude-quota-settings.json`; the stamp is the seconds, the same units as `printf '%(%s)T'`):

```
d="$CLAUDE_CONFIG_DIR"; if read -r t 2>/dev/null < "$d/.xdev-quota.stamp" && printf -v n '%(%s)T' -1 && [ $((n - t)) -lt 30 ]; then read -r x 2>/dev/null < "$d/.xdev-quota.txt"; printf %s "$x"; else node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"; fi
```

This is the form the harness's `precheck` mode and the calibration run. A missing, empty, or unreadable stamp makes `read` or the arithmetic fail, and the `else` branch runs the hook: the check never skips by mistake.

**PowerShell form** (for when Git Bash is absent; tested here only for its logic, in `powershell -NoProfile`, with a fresh and a stale stamp, not under Claude Code):

```
$d=$env:CLAUDE_CONFIG_DIR; $s="$d/.xdev-quota.stamp"; if ((Test-Path $s) -and ([long](Get-Content -TotalCount 1 $s) -gt [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()-30)) { Get-Content -TotalCount 1 "$d/.xdev-quota.txt" } else { node -e "require(process.env.XDEV_AI_QUOTA_HOOK)" }
```

On this machine `powershell -NoProfile` alone takes about 146 ms wall, against 39 ms for `bash -c true`. In the PowerShell case the shell is already more than twice the cost of node, so the pre-check saves a smaller share there; this was not measured under load. cmd is not a shell the documentation names for the status line ("Git Bash ... or PowerShell"); a cmd form is not proposed: **[Unproven]** that Claude Code never uses it.

**How the shell is chosen and verified.**

- The documented rule is "Git Bash when Git Bash is installed, or PowerShell when it is absent". xDev AI already has the Git Bash path that workers use (`workerBash(process.env)` in `src/squad-worker.ts`). The proposal: write `media/claude-quota-settings.json` (the Git Bash form, which is also right for macOS and Linux with `sh`/`bash`: `printf -v` and `%()T` are bash features; on a `sh` that is not bash the `printf -v` fails and the `else` branch runs the hook, so it is safe) and `media/claude-quota-settings-powershell.json`, and pass the second one only on Windows when `workerBash` finds no Git Bash.
- That `workerBash` agrees with the choice Claude Code makes (for example for `CLAUDE_CODE_GIT_BASH_PATH`) is **[Unproven]**.
- A check on a real machine, once, written into the pull request: a temporary `statusLine` command `echo "bash=$BASH_VERSION ps=$($PSVersionTable.PSVersion)"`. Git Bash prints a bash version and an empty `ps`; PowerShell prints an empty `bash` and the PowerShell version. The result tells which form the machine needs.
- A wrong form fails soft: the command ends with an error, the status line is blank, and no quota is captured; the usage tooltip then says "Waiting for a quota sample from Claude Code".

**Sign-in.** A sign-in unlinks `.xdev-quota.json` (`claudeQuotaFile`, `src/ai-terminal.ts`); it must unlink the stamp and the text file too, or a stale stamp keeps the old account's text on the status line for up to 30 s.

## Fix (b): at most 2 capturing terminals per account

The setting `xdevAi.quotaCapture.terminalsPerAccount` (number, default 2; `0` = no status line for any terminal; `-1` = every terminal, as today; application scope, like `xdevAi.gitBashHolder` in the holder spec, so a workspace file cannot change it) limits how many Claude terminals of one account (`profile.configDir`) get the quota status line.

**The slot.** A capturing terminal is one that gets `--settings` with the quota status line. It is marked with its own environment variable, `XDEV_AI_QUOTA_SLOT=<random id>`, set in `prepareTerminal` wherever the capture is decided. This does not depend on `terminalIdVariable`: that variable is set only when `!signIn && !extra && restoreEnabled()` (`src/ai-terminal.ts` around line 367), and `onDidCloseTerminal` returns early when `terminalId(terminal)` is empty. Terminals opened for a sign-in, with `extra` (Squad, remote review, `terminalLaunch`), or with `xdevAi.restoreTerminals` off have no terminal id but do get a slot id when they capture. They are counted and released by the slot id alone.

**The registry.** `captureSlots: Map<configDir, Map<slotId, { reservedAt: number; terminal?: vscode.Terminal }>>`, in `registerTerminalAccounts` next to `openTerminals`.

- **Reserve synchronously.** `prepareTerminal` has many awaits, and `reopenTerminals` opens in a loop. The reservation is one synchronous function, `reserveSlot(configDir, limit)`, called right after the `await canCaptureClaudeQuota(...)` and before any further await: it counts, compares with the limit, and adds in one step, so two interleaved calls cannot both take the last slot. The function returns the slot id or `undefined`; with `undefined` no `--settings` quota, no `XDEV_AI_QUOTA_HOOK`, no slot variable.
- **Confirm.** `onDidOpenTerminal` reads `XDEV_AI_QUOTA_SLOT` from `terminal.creationOptions.env` and attaches the terminal to its slot.
- **Release.** `onDidCloseTerminal` reads the same variable and deletes the slot, whatever the exit reason (a terminal that VS Code closes on shutdown matters not: the registry lives in memory).
- **A terminal that is never created** (`provideTerminalProfile` cancelled, an error after the reservation, the user closing the profile picker): a reserved slot with no terminal after 30 s is dropped. This is done lazily in `reserveSlot`, with no timer: a slot is dropped when it has no terminal and `Date.now() - reservedAt > 30_000`. The same function also drops a confirmed slot whose terminal is no longer in `vscode.window.terminals`, so a missed close event cannot leak a slot for good.
- `prepareTerminal` is also called from `perform` and `reopenTerminals`; both go through the same reservation.

**The two `--settings` files.** A non-capturing terminal with `extra.settings` is built from an empty base: the existing code reads `media/claude-quota-settings.json` only `settingsFile ? ... : {}`, so with no capture the launch-settings file holds only `extra.settings`. The launch-settings file name today is the hash of `configDir` alone, shared by every terminal of the account and rewritten on each open. A non-capturing open would overwrite the file a capturing terminal was started with. Whether Claude Code reads the `--settings` file again while running is **[Unproven]**. The file name therefore gets the capture state: `<hash>-capture.json` and `<hash>-plain.json`.

**The non-Windows sign-in path.** On macOS and Linux a sign-in terminal runs `claudeLoginScript` (`src/claude-login.ts`), which after a good login runs `exec claude --settings "$XDEV_AI_CLAUDE_QUOTA_SETTINGS"` when that variable is set (`src/ai-terminal.ts` line 354). With the cap: the sign-in terminal reserves a slot and sets `XDEV_AI_CLAUDE_QUOTA_SETTINGS` only when `reserveSlot` gives one; otherwise it execs plain `claude`, with no status line. On Windows the sign-in terminal gets no `--settings` today (`!signIn && settingsFile`), so it takes no slot there. A sign-in terminal that never logs in holds its slot until it is closed.

**Known limit, stated plainly.** `--settings` is fixed when Claude Code starts. When both capturing terminals of an account are closed while other terminals of that account stay open, those others never capture: their status line is not there, and nothing starts it. The quota of the account then stops updating until the next terminal of that account is opened, which takes the free slot. The human reviewer accepted this limit.

What the person sees then: the quota windows keep the last values, with "Updated <date and time>" (`src/usage-status.ts` `render`), and a window whose reset time has passed is dropped, after which the tooltip says "Waiting for a quota sample from Claude Code". The age is only shown as an absolute time, not as "stale".

Mitigation, small: when the account has open Claude terminals but no open capturing terminal and the snapshot is older than 10 minutes, the tooltip adds one line ("No open terminal of this account reports quota; open a new terminal to refresh it"). The registry gives the first condition (`captureSlots.get(configDir)?.size`); the second is `usage.observedAt`. A terminal that Claude Code ends and the user reopens (the usual way) takes the slot at once.

## Effect, as measured

In the harness (10 terminals, events every second on average; the stand-in applies the fixes), machine CPU busy: 15.3 % as shipped, 9.8 % with the pre-check, 6.6 % with 2 capturing terminals, 5.4 % with both, against 4.5 to 4.8 % without the status line. With events every 400 ms: 23.6 % as shipped, 6.8 % with both (the stand-in) against about 4.7 % off. Whether this removes the hang on the user's machine is **[Unproven]**.

## Options turned down

| Option | Why not |
| --- | --- |
| A shell-only hook that writes the raw input (`cat > file`) | The raw input holds more than the rate limits (session data), where `media/claude-quota.cjs` keeps only the three windows. The pre-check keeps node and the filter for the runs that need them. |
| Skip the write when nothing changed, inside the hook | The process is already started by then; the cost is the start. |
| `refreshInterval` or another statusLine command | Claude Code runs the command on its own events; the field adds runs. |
| Read the quota from another source than the status line | None is known to be public and stable. **[Unproven]** whether Claude Code offers one. |
| Drop the status line on Windows | The live quota is read from it, as in the holder spec. |
| Pre-check with `find -mmin` | Measured at about 79 ms of machine CPU per run against 101 for the shipped form (one measurement): most of the saving is lost to `find`. |
| Do nothing and wait for the cause of the unresponsive host | The load is measured and avoidable now. |

## Files and symbols to change (the later code task)

- `media/claude-quota.cjs`: write `.xdev-quota.stamp` and `.xdev-quota.txt` (atomic, `0600`).
- `media/claude-quota-settings.json`: the Git Bash form. New `media/claude-quota-settings-powershell.json`: the PowerShell form.
- `src/account-usage.ts`: a pure `reserveSlot`-style rule (`captureAllowed(slots, limit)`) next to `canCaptureClaudeQuota`, and the stamp and text file names next to `claudeQuotaFile`.
- `src/ai-terminal.ts`: `prepareTerminal` (the `settingsFile` block: reservation, `XDEV_AI_QUOTA_SLOT`, `XDEV_AI_CLAUDE_QUOTA_SETTINGS` only with a slot, the shell form, the two launch-settings file names), the `claudeQuotaFile` unlink on sign-in (also the stamp and text), the registry `captureSlots`, the `onDidOpenTerminal` and `onDidCloseTerminal` listeners, `reopenTerminals`.
- `src/usage-status.ts`: the tooltip line for the known limit.
- `package.json`: `xdevAi.quotaCapture.terminalsPerAccount`.
- `test/*.test.cjs`: unit tests (below).
- `e2e/suite-load.cjs`: the assertions below.
- `CHANGELOG.md`: a line under Unreleased, for example "Claude Code terminals: the quota status line runs in at most two terminals per account (`xdevAi.quotaCapture.terminalsPerAccount`) and skips starting node when its last reading is under 30 seconds old."

## Acceptance checks

Unit tests in `npm test` (no VS Code window):

1. The slot rule: with limit 2 and five reservations in a row on one account, two get a slot and three do not; two accounts do not share slots; `0` gives none; `-1` gives every one.
2. Reservations made without an await between them (a `reopenTerminals` loop) never exceed the limit.
3. A close releases the slot by the slot id, for a terminal with no terminal id (sign-in, `extra`, `restoreTerminals` off).
4. A reserved slot with no terminal after 30 s is released; one younger is not; a confirmed slot whose terminal is gone from `vscode.window.terminals` is released at the next reservation.
5. A non-capturing terminal with `extra.settings` writes a launch-settings file with no `statusLine`, under a different file name than a capturing one of the same account.
6. The non-Windows sign-in terminal gets `XDEV_AI_CLAUDE_QUOTA_SETTINGS` only with a slot; on Windows a sign-in terminal takes no slot.
7. The hook writes the stamp and the text file with `0600`, writes neither when there are no usable windows, and a sign-in removes both.
8. The Git Bash command, run with `bash -c` in a temporary `CLAUDE_CONFIG_DIR`: fresh stamp prints the text and does not start node (a stand-in `node` on the `PATH` that records its start); stale, missing, empty, and non-numeric stamps run the hook. Skipped where there is no bash.
9. The usage tooltip adds the known-limit line only when there are open terminals without a capturing one and the snapshot is older than 10 minutes.

`node e2e/run.cjs load` (the later task changes the stand-in so it takes the real command and the real slot rule from the extension, instead of applying the fixes itself; these checks are for that version):

10. 10 terminals, one account, default settings, events every 1000 ms, 60 s: at most 2 sessions have a status line, and at most 130 runs are started (the harness measured 117 to 119 with the fixes applied by the stand-in, and 598 as shipped).
11. In the same run, at most 15 runs are not skipped by the pre-check (a count of `node` starts; the harness needs a counter for this), and `.xdev-quota.json` of the account is written during the run.
12. Machine CPU busy in the same run is under 8 %, against 15.3 % shipped and 4.5 to 4.8 % without a status line on the machine of this report. This number depends on the machine; the reviewer sets it.
13. `node e2e/run.cjs`, `views`, and `restore` are unchanged: the stand-in starts its load behaviour only under `XDEV_E2E_LOAD`. (On the machine of this report the default suite and `views` fail the MCP-client steps with "Connecting to the MCP server did not happen in 15s" with and without these changes; for `views` this was confirmed on the unchanged code of `main`, for the default suite it was not re-run there.)

By hand, in the pull request:

14. The shell check above (`echo "bash=$BASH_VERSION ..."`), and the quota shown in the usage tooltip after a Claude session of a few minutes.
15. With the usual terminals open for an afternoon, the count of "Extension host ... is unresponsive" lines in `renderer.log`, against the 5 of 2026-12-11/12. One afternoon is weak evidence either way.

## Open questions for the reviewer

1. The harness did not reproduce an unresponsive extension host, and the user's other extensions (the Claude Code extension) are not in it. Should the user take an extension host profile while the window hangs (Developer: Show Running Extensions, then Start Extension Host Profile), so a second fix is not chased blind?
2. Is the choice of the PowerShell form by `workerBash` acceptable, or should a first-run check (a test command that reports which shell ran it) decide?
3. Should the tooltip hint for the known limit be in the first change, or later?
4. The event rate of a real busy Claude session is not known. A count of real status line starts on the user's machine over an hour (a counter in a temporary copy of `claude-quota.cjs`) would replace the assumed 1000 and 400 ms.
5. Does Claude Code end the `node` child when it cancels a run, or only the shell? If only the shell, cancelled runs leave `node` processes running. The harness does not tell.
6. The e2e `load` mode measures and does not fail. Should checks 10 to 12 become assertions once the code exists?
7. Real window focus changes and Claude Code's own terminal output were not tested; is a second part of the harness wanted?
