# AI terminal hang design

Status: approved by the human reviewer at d8a86e5 (both fixes, the limit at 2 terminals per account), and implemented on this branch. Sections or sentences marked **(as built)** record what the code does and what was measured with it; the rest is the approved design.

Read from: `main` (7b17690). A statement marked **[Unproven]** was not measured or read here; **[Inference]** is a conclusion drawn from what was measured. Measured on one Windows 11 machine (16 logical processors, 32 GB, Node 24, VS Code 1.150.0 in the e2e window) on 2026-12-12.

## Problem

The whole VS Code window hangs when many xDev AI terminals (Claude Code) are open. These facts were **reported by the lead from the user's machine and VS Code logs, not re-checked here**:

- `renderer.log` has "Extension host (LocalProcess) is unresponsive" 5 times between 12:25 and 13:05 on 2026-12-11/12, 2 to 10 seconds each. VS Code's profiler named no extension.
- The large Crashpad dumps of that day came from e2e test windows (`xdev-e2e-*`), not from the user's window.
- The workspace remembers 1 terminal, so terminal restore is not the cause.
- The MCP HTTP server (`src/mcp-transport.ts`) is stateless and light. (In this document's own harness the MCP server is not started, so it is not in the measurements.)
- One run of the quota status line cost about 107 ms on the user's machine (the lead's figure; the harness machine of this report measured 85 to 93 ms wall per run, below).

## The status line and its cadence

Every Claude terminal opened by `prepareTerminal` (`src/ai-terminal.ts`) gets `--settings media/claude-quota-settings.json`, a `statusLine` that runs `node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"` (`media/claude-quota.cjs`), which writes `.xdev-quota.json` in `CLAUDE_CONFIG_DIR`.

Source: <https://code.claude.com/docs/en/statusline> (`docs.claude.com/en/docs/claude-code/statusline` redirects there), read 2026-12-12. Section "When the status line updates":

> Your script runs once when a session starts, including when you resume one. After that, it runs again when: A new assistant message arrives; `/compact` finishes; The permission mode changes; Vim mode toggles; You change the `command` in your `statusLine` settings; A `refreshInterval` timer elapses, if you set one; A rate-limit window in the data your script last received reaches its `resets_at` time; A warm prompt cache in the data your script last received reaches its `expires_at` time.

> Claude Code debounces updates at 300ms, so rapid changes batch together and your script runs once after the changes stop. [...] If a new update triggers while your script is still running, Claude Code cancels the in-flight script.

Section "Windows configuration": "On Windows, Claude Code runs status line commands through Git Bash when Git Bash is installed, or through PowerShell when Git Bash is absent." The page also says "Your status line script runs frequently during active sessions."

So the runs are event driven, not on a fixed rate. How many events a real busy session has per second is **[Unproven]**: the harness assumes a mean (below) and reports two.

## The load harness

`node e2e/run.cjs load` (suite `e2e/suite-load.cjs`, stand-in `e2e/fake-claude.cjs` under `XDEV_E2E_LOAD`) opens N AI terminals through `xdevAi.openTerminal`, as the other suites do, and measures 60 s after a 5 s settling time. One VS Code window per run, modes in turn (`XDEV_E2E_LOAD_MODE=quota,off,...` repeats or alternates them; `status ||=` in `e2e/run.cjs` keeps the first failure and skips the modes after it).

The stand-in:

- redraws a 40-line coloured screen every 100 ms (the same in every mode);
- has simulated assistant-message events at random times, on average every `XDEV_E2E_LOAD_EVENT_MS` (1000 ms by default, 400 ms for the faster runs), each uniform between 0.5 and 1.5 times the mean. This rate is an assumption: **[Unproven]**;
- after each event, waits 300 ms (a new event restarts the wait, the documented debounce), then runs the status line command of its `--settings` file with `bash -c` (Git Bash, as Claude Code does on Windows) with a `rate_limits` JSON on standard input;
- when a new run is due while one is still going, kills the earlier one (`child.kill()`, which ends `bash.exe`; whether its `node` child survives, and whether Claude Code ends the process tree, was not checked). That is the documented cancel;
- logs a line when it starts a run and another when the run ends (finished with an exit code, or cancelled), and, in every mode, a line just before node starts (the shell appends it with a built-in, no extra process), so "started" and "node started" are counted separately.

Modes (as built). The extension decides which terminals get `--settings`; the stand-in only runs the status line command it is given. `e2e/run.cjs` sets the limit `xdevAi.quotaCapture.terminalsPerAccount` of the window by mode:

| Mode | Limit | Command the stand-ins run |
| --- | --- | --- |
| `both` (the default) | 2 (the default) | The command of the settings file the extension gave (the pre-check). This is the extension as it is. |
| `off` | 2 | None. The project folder holds its own `.claude/settings.json` `statusLine`, so `canCaptureClaudeQuota` returns false and no terminal gets `--settings`. The screen output stays. |
| `shipped` | -1 (every terminal) | The command of before the change (`node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"` alone), put in place by the stand-in. |
| `precheck` | -1 | The command of the settings file (the pre-check), on every terminal. |
| `cap2` | 2 | The command of before the change, on the 2 terminals that get `--settings`. |

Node starts are counted by a `node` shim that comes first on the PATH of each status line run (`e2e/run.cjs` writes it, `e2e/fake-claude.cjs` puts it first): it appends a line to the load log and runs the real node. This replaced the earlier count line in the command itself, so the command under test is the real one. The shim is a shell script, so it adds one shell start to each node run (the same in every mode that starts node).

**The load mode runs on Windows with Git Bash only.** It measures the Git Bash starts of the status line, as Claude Code does on Windows. On another system, or with no Git Bash, `node e2e/run.cjs load` prints a line saying it was skipped and ends with exit code 0 (`e2e/run.cjs`).

`XDEV_E2E_LOAD_CAPTURE_CHECK=1` runs the checks of the cap instead of the measure: acceptance checks 15 and 21.

The e2e window has only xDev AI loaded; it is started with `--disable-gpu` (`e2e/run.cjs` line 135) and no MCP server. The user's window has other extensions, in particular the Claude Code extension, and a GPU renderer. See the open suspects.

### Results before the code existed (the stand-in applied the fixes): 10 terminals, events every 1000 ms on average

"Started" is the runs the stand-in spawned in the 60 s (logged at start). "Node started" is the runs that reached node. Wall time is the mean of the runs that finished; a cancelled run's age is how long it had been going when it was killed. The rows are in the order they were run; batch 1 and batch 2 are two runs of the matrix on the same afternoon, batch 2 with the final pre-check.

| Batch | Mode | Started | Node started | Finished: mean wall | Cancelled: count, mean age | Machine CPU busy | Loop delay p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | quota | 585 | 563 | 120 ms | 135, 1030 ms | 16.2 % | 19.12 / 25.15 | 375 |
| 1 | precheck, with a stdin read (dropped) | 600 | 3 | 57 ms | 147, 999 ms | 11.4 % | 20.66 / 25.46 | 188 |
| 1 | cap2 | 116 | 116 | 107 ms | 0 | 6.8 % | 24.18 / 29.00 | 155 |
| 1 | both, with a stdin read (dropped) | 124 | 2 | 63 ms | 27, 998 ms | 6.2 % | 24.87 / 30.93 | 157 |
| 1 | off | 0 | 0 | none | none | 4.1 % | 23.13 / 25.72 | 141 |
| 1 | quota | 602 | 593 | 117 ms | 156, 1008 ms | 15.4 % | 21.32 / 25.43 | 140 |
| 1 | precheck, with a stdin read (dropped) | 592 | 9 | 63 ms | 140, 1019 ms | 8.7 % | 21.81 / 25.59 | 78 |
| 2 | precheck | 596 | 3 | 60 ms | 129, 1051 ms | 9.6 % | 21.41 / 25.51 | 172 |
| 2 | both | 122 | 33 | 67 ms | 30, 967 ms | 5.2 % | 24.28 / 25.72 | 141 |
| 2 | quota | 595 | 594 | 117 ms | 146, 1074 ms | 13.9 % | 20.22 / 29.11 | 125 |
| 2 | precheck | 591 | 154 | 61 ms | 150, 1033 ms | 10.8 % | 22.02 / 25.79 | 156 |

An earlier revision of this harness (a37f156; the same model, but a pre-check that rewrote the stamp after every exit 0, and no node count) measured `quota` 598 and 597 runs at 15.3 % and 15.3 %, and `off` 4.5 % and 4.8 %. Its `precheck`, `cap2`, and `both` rows (9.8 %, 6.6 %, 5.4 %) are superseded by the rows above.

### Results before the code existed: events every 400 ms on average (a busier session)

| Batch | Mode | Started | Node started | Finished: mean wall | Cancelled: count, mean age | Machine CPU busy | Loop delay p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | quota | 1090 | 1083 | 110 ms | 312, 579 ms | 22.5 % | 19.14 / 25.95 | 187 |
| 1 | both, with a stdin read (dropped) | 227 | 3 | 55 ms | 58, 524 ms | 5.9 % | 23.64 / 30.33 | 250 |
| 2 | both | 221 | 2 | 56 ms | 54, 551 ms | 5.4 % | 22.89 / 25.62 | 188 |

### Results before the code existed: 20 terminals, events every 1000 ms (previous revision of the harness)

| Mode | Started | Machine CPU busy | Loop delay p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- |
| quota | 1187 | 24.8 % | 19.60 / 26.92 | 173 |
| off | 0 | 5.3 % | 23.17 / 25.54 | 141 |

### Results with the code of this branch (as built)

The same model (10 terminals, events every 1000 ms on average, 400 ms in the last rows), the real extension, the real hook, and the real command. "Node started" is counted by the shim. One run per row unless it says so; the rows are in the order they were run, on one afternoon.

| Mode | Started | Node started | Finished: mean wall | Cancelled: count, mean age | Machine CPU busy | Loop delay p99 / max (ms) | Ext host CPU (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| shipped (every terminal, old command) | 600 | 599 | 140 ms | 168, 1012 ms | 20.9 % | 19.91 / 25.15 | 266 |
| off | 0 | 0 | none | none | 10.2 % | 22.00 / 25.58 | 187 |
| precheck (every terminal) | 593 | 153 | 74 ms | 153, 1032 ms | 14.5 % | 20.35 / 25.31 | 266 |
| cap2 (2 terminals, old command) | 118 | 118 | 142 ms | 28, 1047 ms | 8.6 % | 23.69 / 25.64 | 188 |
| both, run 1 | 118 | 22 | 62 ms | 25, 1024 ms | 6.1 % | 23.92 / 30.10 | 156 |
| both, run 2 | 120 | 3 | 71 ms | 29, 996 ms | 6.3 % | 24.66 / 30.97 | 265 |
| both, run 3 | 121 | 32 | 55 ms | 32, 971 ms | 9.0 % | 23.28 / 29.79 | 298 |
| shipped, events every 400 ms | 1072 | 1060 | 142 ms | 320, 605 ms | 31.6 % | 17.92 / 25.54 | 468 |
| both, events every 400 ms | 223 | 3 | 67 ms | 49, 546 ms | 12.3 % | 25.53 / 32.88 | 578 |

**These machine CPU figures are not comparable with the earlier tables.** The `off` row is 10.2 % here, against 4.1 to 4.8 % in all earlier runs of the same mode, and it is above two of the three `both` rows: something else was running on the machine during part of this batch. Compare the started and node counts, which do not depend on it, and use the CPU only within the rows of this batch, and with that doubt.

- **The cap holds.** In every `both`, `cap2` run exactly 2 of 10 sessions run the status line, and the runs started are 118 to 121 (the limit of check 12 is 150); `shipped` and `precheck` have 10 sessions and about 590 to 600 runs.
- **The snapshot is written** in every run with a status line (`.xdev-quota.json` of the account has an `observedAt` inside the window); in `off` it is not, as it should be.
- **Node starts of `both`: 22, 3, 32** in three runs, and 3 in the 400 ms run (check 13 limits it to 15). The first batch of this branch's work saw 2 and 32 in two more runs. So in about two runs in five the count is above 15 on this machine. The cause is the one found with the stand-in model (the next section): a node run that is cancelled before it has written the stamp leaves the stamp stale, and the next runs start node again. `precheck` on every terminal shows it at its worst, 153. Check 13 and the CPU limit of check 14 are therefore reported as a warning by the suite (`LOAD-WARNING`) and fail it only with `XDEV_E2E_LOAD_STRICT=1`.
- **The CPU of `both` against `shipped`:** 6.1 to 9.0 % against 20.9 %, and 12.3 % against 31.6 % at 400 ms events, within the doubt above. The cost per run: finished runs take 55 to 71 ms in `both` and `precheck` (74), and 140 to 142 ms in `shipped` and `cap2` (the shim and the heavier machine included).
- **With the stamp claimed first (as built, after the reviewer's decision of 2026-12-12), `both`, three runs: node started 2, 2, 2 times in 60 s** (the three runs before the change: 22, 3, 32), 119 to 125 status line runs, finished runs 68 to 73 ms. Machine CPU busy was 13 %, 50.4 % and 11.4 % in those runs, so it is not comparable and above check 14's limit; another load was on the machine (the `off` baseline was not run in this batch), and check 14 stays a warning. Cancelled runs were 29, 0 and 28 of about 120, so the cancelled share is still unexplained; the node count no longer follows it. Three runs show the count at 2 where five runs before did not; more runs would be needed to say it never exceeds 15, which is **[Unproven]**.
- **The cancelled share is 21 to 28 % in every mode that starts a status line**, `cap2` and `both` included (28 of 118; 25, 29, 32 of about 120). The note on `cap2` in the earlier tables (0 cancelled in 116 runs) was one run; this one has 28. The earlier contrast between `cap2` and `both` is not repeated.

### Cost of one run, by form of the command

Measured in a window with nothing else running: 60 runs one after the other per form, three rounds, an idle stretch before each, the machine's busy CPU minus the idle rate, median of the rounds (`XDEV_E2E_LOAD_CALIBRATE=1`). The CPU counts every process on the machine in that time, so `bash.exe`, `node.exe`, and anything else (antivirus, console host). The wall time is stable; the CPU figure is not. This is the latest pass; the table and the text use it only.

| Form | Wall time per run | Machine CPU per run (median; the three rounds) |
| --- | --- | --- |
| `bash -c true` (the shell alone) | 40 ms | 77 ms (24, 77, 78) |
| shipped: bash + `node -e` hook | 85 ms | 81 ms (114, 79, 81) |
| pre-check skips (bash built-ins only, no read of standard input) | 37 ms | 54 ms (41, 54, 57) |
| pre-check runs the hook (bash + node) | 100 ms | 139 ms (139, 121, 162) |

The CPU column is too noisy to rank the forms: the shell alone comes out at 77 ms and shipped at 81 ms, which cannot be right, and two earlier passes of the same measure gave shipped medians of 107 and 128 ms and skip medians of 57 and 64 ms (one round of 64 was negative, minus 174). Wall time is steady across the passes (shipped 85 to 93 ms, skip 37 to 44 ms, shell alone 39 to 42 ms, the stale form 98 to 112 ms) and is the figure to use: a skipped run costs about the shell alone, and a run of the shipped hook costs the shell plus about 45 to 50 ms for node. Node alone measured 59 to 63 ms of processor time per hook run earlier (PowerShell `TotalProcessorTime`, resolution about 15 ms). Which share of the machine CPU is `bash.exe` was not measured per process.

### What the tables show, and how far to trust it

- **The status line is the load.** Same screen output in every mode; the machine goes from 4.1 to 4.8 % busy (`off`) to 13.9 to 16.2 % (`quota`, three runs), with 585 to 602 runs started. At 400 ms events it is 22.5 %. Per started run the machine delta is about 0.15 to 0.19 s of CPU (`(13.9 to 16.2 - 4.4) % x 16 threads x 60 s / 585 to 602`), against the 0.08 to 0.13 s of the calibration passes. The difference is not explained: **[Unproven]**.
- **The pre-check lowers the cost of a run, not the number of runs.** `precheck` took the machine to 8.7 to 11.4 % (against 14 to 16 %), with the mean finished wall time down from 117 to 120 ms to 57 to 63 ms, about the shell alone. Node starts fell from about 590 to 3, 9, 154, and 3 in four runs. **The 154 is a failure of the harness model, not a fluke:** when a node run is cancelled before it writes the stamp, the next run finds no fresh stamp and starts node again; with about a quarter of the runs cancelled (below) the stamp is sometimes never refreshed for long stretches. A real hook writes the files inside node, so a kill of the shell has the same effect there if it comes before the write. That Claude Code's cancel behaves like this is **[Unproven]**; the safe reading is that the pre-check saves node on most runs but not on all.
- **`cap2` lowers the number of runs.** 116 against about 590, and 6.8 % against 14 to 16 %; with the pre-check on top (`both`) 5.2 to 6.2 %, within 1 to 2 points of `off`; at 400 ms events 5.4 to 5.9 % against 22.5 %.
- **The cancelled counts are not explained.** Of the started runs, 21 to 28 % ended cancelled in every mode that starts a status line (`quota`/`shipped`, `precheck`, `both`, and, in the later runs, `cap2`: 28 of 118). The first `cap2` run had none (116 runs); that was one run, and it is not repeated. The mean age at cancel is about the gap between two events (1000 ms at 1000 ms events, about 550 ms at 400 ms events), so these runs were still going when the next one was due. The runs that finished took 57 to 120 ms. Facts that bear on it: (1) in a stand-alone script with no VS Code window (`spawn` of the same `bash -c` forms, input written and closed, 60 runs per form, four forms, three input sizes), no run took over 500 ms except 5 of 60 for a `cat > /dev/null` form with 12 KB of input; (2) spawning took about 12 ms on average in the stand-in (`spawn` event), so the wait is after the start; (3) no cancelled run's standard error could be read, but none of the finished or cancelled runs that could report showed `add_item` (the Git Bash fault of the holder spec: 0 runs); (4) the share is the same for the shipped command and the pre-check, where the work is very different, and `both` has 2 sessions only while `shipped` has 10, with the same share. **Candidate, untested: the stand-in's own event loop is blocked by its screen output to the terminal, so a run's `exit` event is delivered late and the stand-in kills a process that has already ended. [Inference]** If so, the cancelled counts say little about Claude Code, and the started counts and the machine CPU are the figures to use. The same holds for the cancel-and-no-stamp loop above.
- **Repeats.** `quota` was run five times: 585, 602, 595, and (previous revision) 598 and 597 runs started; machine CPU 16.2, 15.4, 13.9, 15.3, and 15.3 %. `off` was run three times: 4.1, 4.5, 4.8 %. The other rows were run once or twice and the node counts of `precheck` and `both` varied (3 to 154; 2 to 33), so those two rows are not stable.
- **The extension host did not slow down in any mode.** The loop delay p99 is 19 to 25 ms in every row, `off` included. The p50 of 15.6 ms (not in the tables) is the resolution of the measure in this setup (a 10 ms timer on Windows), the same in the idle probe; the usual Windows timer tick is 15.625 ms **[Inference, not looked up]**.
- **The extension host CPU is noise.** `off` rows have 141 to 297 ms, `quota` rows 125 to 375 ms, with no order by mode. The 250 against 94 ms of the first report was the same noise. The measure is also coarse: `process.cpuUsage` moved in steps of about 15 to 125 ms here.
- **An earlier version of the harness ran the status line every 300 ms without pause** (1906 runs and 36 % machine CPU at 10 terminals, 2651 runs and 83 % at 20). That was not the documented behaviour, which is event driven, debounced, and cancelling; those numbers are superseded and are not used.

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
| 1. The quota status line starts many processes | Supported as a load, not shown to freeze the host | With events every second, 10 terminals start about 10 runs a second and the machine goes from 4 to 5 % to 14 to 16 % busy; 22.5 % with events every 400 ms; the cost grows with the number of busy terminals. The extension host loop was not slowed even then. |
| 2. Listeners that scale with terminals or focus (`src/ai-terminal.ts`, `src/usage-status.ts`, `src/overview-command.ts`) | No sign in the probes | See the probe table. Real focus events were not tested. |
| 3. VS Code's own rendering of many TUIs | Not tested | The `off` rows carry the same screen output with the machine at 4.1 to 5.3 % CPU; the window had no GPU, the output is not Claude Code's, and the renderer process was not measured: **[Unproven]**. |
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

**The files.** `media/claude-quota.cjs` also writes two small files in `CLAUDE_CONFIG_DIR`, next to `.xdev-quota.json`, each with the same temporary file and rename and `0600` mode as that one:

- `.xdev-quota.txt`: one line ending in a newline, the text the hook prints today (`5h 10% · 7d 20%`), so a skipped run still shows the quota in the status line.
- `.xdev-quota.stamp`: one line ending in a newline, the Unix seconds at which the run started (`Math.floor(Date.now() / 1000)`, written before standard input is read).

**Write order: the stamp first, then `.xdev-quota.json`, then the text, each by its own temporary file and rename. Approved by the human reviewer on 2026-12-12, in place of the earlier order (json, text, stamp), which is dropped.** The hook claims the stamp (the time the run started) before it reads standard input. Reason: Claude Code cancels a status line run when a new one starts, and 21 to 28 % of the runs measured ended cancelled; with the stamp written last, a run cancelled before it finished left the stamp stale and the next runs started node again (22 to 32 node starts in 60 s in two runs of five). With the stamp first, a cancelled run still keeps the next 30 s quiet. What the pre-check shows after the change, in the 30 s after a claim:
- **The stamp is fresh and the text of the run before is there** (the usual case once any run completed): the command prints that text. It is the previous run's reading, at most as old as that run plus the 30 s; the run that claimed the stamp replaces it with its own as soon as it has read its input (some tens of ms), unless it was cancelled, in which case the old text stays until the next run after the 30 s. So the line can show a reading older than 30 s after a cancelled run (about one status line update older, in practice): that is the cost, and it is bounded by the next completed hook run.
- **The stamp is fresh and the text is missing** (the first run of an account, or after a sign-in): the command starts the hook, as before (`read` of the text fails, and an empty text also starts it); it never prints a blank line. This happens at every run until one run completes and writes the text, so a cancelled first run is not quiet for 30 s; the text file is what ends the storm.
- **The text is old and the stamp is fresh:** as the first case: it prints the old text. How old it can be is not limited by the hook: after a cancelled run it is the text of the last run that completed, whenever that was. The old claim, "a fresh stamp means the text is at least as new", is therefore no longer true; the pre-check never relied on it for correctness, only for the age of what it prints. A sign-in deletes the text and the stamp, so one account's text is not shown for another.
- **The hook cancelled before it wrote json or text:** the stamp is there, nothing else changed, no temporary file is left (tested); the json keeps its older `observedAt`, so the tooltip's "Updated" time and the 10 minute hint are about the last completed run, not the last started one.
A run that finds no usable `rate_limits` writes no json and no text, prints nothing, and gives the stamp back **(changed on 2026-12-23)**. Until then it kept the stamp. A session has no `rate_limits` before its first reply, and Claude Code runs the status line at the start of a session, so the kept stamp made the runs of the next 30 s print the old text, the one of the first reply included, and its reading was not saved. The cost: an account that has a text file and whose runs carry no `rate_limits` starts node at every run, as an account without a text file always did. A stamp that cannot be claimed (refused renames) does not stop the reading: json, text and the print follow, and the next run starts the hook again.

**The Node that runs the hook (added on 2026-12-23).** The command runs `node` from the PATH of the terminal. Where that has none, as in a code-server that systemd starts, it runs `XDEV_AI_QUOTA_NODE` with `ELECTRON_RUN_AS_NODE=1`: the program of the process that opened the terminal (`process.execPath`), which is VS Code's own, the Node of a remote host or of code-server, or the daemon's Node. `node` comes first because it starts faster: 20 ms against 46 ms for VS Code's program (snap, Linux). The PowerShell command is unchanged and needs `node` on the PATH; whether Windows PowerShell waits for a program without a console, such as `Code.exe`, was not tried.

**The shell on Linux (measured on 2026-12-23, Claude Code 2.1.357, Ubuntu).** Claude Code runs the status line with `/bin/sh`. Where that is dash, `[[` and `printf -v` fail, so the pre-check never skips: every run starts the hook and reads the quota. There fix (a) saves nothing, and fix (b) is the only limit. A new session ran the status line twice before the first reply (at 0.2 s and 0.8 s, both without `rate_limits`, neither cancelled) and once after it.

**Printing (as built).** The text is printed after the json and the text file are written. **Rename retry (as built).** On Windows a rename onto a file that another process has open is refused with `EPERM`; the status line command opens the stamp and the text file (`read`) at every run. Measured here: with a Git Bash loop reading the stamp as fast as it can, 3,326 of 7,719 renames onto it failed with `EPERM` (and 4,801 of 9,709 with a node reader). With the usual rate of reads the chance is far smaller, but a refused rename of the stamp leaves it stale and starts node again. The hook therefore tries a refused rename (`EPERM`, `EBUSY`, `EACCES`) again, up to 5 attempts 20 ms apart, and when it still fails it writes nothing after that file (a text that cannot be written is not printed as saved), and the temporary files are removed. This is not in the approved design; it is a robustness addition, tested with a preload that refuses the first two renames of each file (`test/quota-precheck.test.cjs`).

**Why a stamp and not the file's modification time.** A first form used `find -mmin`; in an earlier calibration pass it came close to node's own cost, so it was dropped. The stamp is read with bash built-ins only (no `find`, no `cat`, no `$(...)`); see the cost table.

**The time N = 30 s.** The quota windows are 5 hours and 7 days long (`five_hour`, `seven_day` in `media/claude-quota.cjs`); one percent of the 5-hour window is 3 minutes, so a reading up to 30 s old is under 0.2 % of the window stale. The usage status polls the files every 15 s, so a shorter N would not be seen. With N = 30 s one terminal starts `node` at most twice a minute, whatever the number of events. A longer N saves little more, because the runs cost the shell anyway. The alert at `quotaAlertPercent` can be up to 30 s late once Claude reports the value **[Inference]**: the run that crosses the threshold may itself be skipped.

**Git Bash form** (the value of `statusLine.command` in `media/claude-quota-settings.json`):

```
d="$CLAUDE_CONFIG_DIR"; if read -r t 2>/dev/null < "$d/.xdev-quota.stamp" && read -r x 2>/dev/null < "$d/.xdev-quota.txt" && [ -n "$x" ] && printf -v n '%(%s)T' -1 && [[ $t =~ ^[0-9]{1,10}$ ]] && [ "$t" -gt "$((n - 30))" ] && [ "$t" -le "$n" ]; then printf %s "$x"; else node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"; fi
```

The first form of this document used `$((n - t))`, which evaluates the stamp as arithmetic. A review reproduced in Git Bash 5.3 that a future or overflowing stamp skipped node, that `12abc` or `1 2` aborted the command with an arithmetic error (node never ran and the stamp never recovered), and that `a[$(cmd)]` ran `cmd`. That form is dropped. In this form the stamp is first checked by a regular expression (`[[ ... =~ ... ]]`, no evaluation): one to ten digits and nothing else. Only then is it compared, with `[ -gt ]` and `[ -le ]`, which see a plain decimal number, against `n - 30` and `n` (`n` comes from `printf`, not from a file). The text is read in the same `&&` chain, and `[ -n "$x" ]` requires it to be non-empty, so a missing, empty, or newline-only text file also starts the hook (`read` returns 0 for a file that holds only a newline, so without that test the command would print an empty line and skip node).

Tested (as built) by `test/quota-precheck.test.cjs`, which reads the command from `media/claude-quota-settings.json`, runs it with `bash -c` in a temporary `CLAUDE_CONFIG_DIR`, with a stand-in `node` first on the `PATH` that records its start and prints `HOOK`, a fresh `.xdev-quota.txt` of `5h 10%`, and stdin `{"rate_limits":{}}`. The output is the text, or `HOOK` when node starts. All 23 cases below pass on this machine (Git Bash 5.x); every case exits 0 with nothing on standard error. (The first version of the table was run by hand with `echo HOOK` for node; the cases marked new were added by the third review.)

| Stamp file | Result | Right? |
| --- | --- | --- |
| now - 5 s | text | skips, as it should |
| now | text | skips |
| now - 27 s (inside 30 s even after 2 s of test time) | text | skips |
| now - 33 s | HOOK | runs |
| now - 100 s | HOOK | runs |
| now + 1000 s (future) | HOOK | runs |
| 23 digits (overflow) | HOOK | runs |
| `12abc` | HOOK | runs |
| `1 2` | HOOK | runs |
| `a[$(echo x > INJECTED)]` | HOOK; the file `INJECTED` was not created | runs, nothing executed |
| `abc` | HOOK | runs |
| empty line | HOOK | runs |
| empty file | HOOK | runs |
| `-5` | HOOK | runs |
| `0x10` | HOOK | runs |
| now with a leading `0` (11 digits) | HOOK | runs |
| now without a trailing newline | HOOK | runs (`read` returns 1 at the end of a file with no newline; the hook always writes one) |
| no stamp file | HOOK | runs |
| fresh stamp, no text file | HOOK | runs |
| fresh stamp, text file holding only a newline (new) | HOOK | runs (without `[ -n "$x" ]` it printed an empty line) |
| fresh stamp, empty text file (new) | HOOK | runs |
| `+5` (new) | HOOK | runs |
| exactly 30 s old (new) | HOOK | runs (the comparison is strict) |
| fresh stamp with a CRLF line end (new) | HOOK | runs (`read -r` keeps the `\r`, so the digits test fails) |

So, in Git Bash 5.x on this machine, for every stamp in this list the check either skips because the stamp is a number of at most ten digits within 30 s of now and not in the future, or starts the hook. The list is not a proof for every possible file content, and another shell or bash version is not covered (below). Acceptance check 8 is this test.

**Stdin: the skip branch does not read it (decision).** The hook reads standard input to the end today (`media/claude-quota.cjs` waits for `end`); the skip branch ends without reading it. Reading it with a bash built-in (`read -r -d '' _` before the `printf`) was measured and costs more than it is worth: `bash -c` runs of the skip branch, 60 runs per row, spawned from node with the input written and closed (median wall time; a 47-byte, a 3,027-byte, and a 12,027-byte input): without the read 36, 37, and 37 ms (the same as `bash -c true`: 36, 36, 35 ms); with the read 49, 46, and 60 ms. The built-in reads a pipe byte by byte, so the cost grows with the size of the input: about 10 to 25 ms on a skip that otherwise costs the shell only. `cat > /dev/null` is no better (52 to 53 ms, and 5 of 60 runs with the 12 KB input took over 500 ms, up to 3 s). The size of the JSON that Claude Code writes is **[Unproven]**. The risk of not reading: a writer such as Claude Code could get a write error on a pipe that closed early. **[Unproven]**: the page cited above does not say how Claude Code treats a status line that ends without reading its input. Status line commands that ignore their input (a plain `echo`) are an ordinary use **[Inference]**, so the proposal does not read it, and by-hand check 17 runs a Claude Code session with the skip branch and looks for an error. If that fails, the built-in read is the fallback, at the cost above. If Claude Code keeps standard input open until the command ends, the unchanged hook already waits for it; the harness closes standard input after writing, so it does not show this: **[Unproven]**.

**JSON quoting.** The command is a value in `media/claude-quota-settings.json`, so every `"` in it becomes `\"` (18 of them); the command has no backslash and no tab. A unit test parses the JSON file and runs the parsed command (check 10). Checked here once: JSON built from the command, parsed back, and run with `bash -c` with a stand-in `node` on the `PATH` that records its start: with no stamp the stand-in ran (1 start); with a fresh stamp and text it did not (still 1 start) and the text was printed.

**PowerShell form** (for when Git Bash is absent; Claude Code runs the command "through PowerShell when Git Bash is absent", page cited above):

```
$d=$env:CLAUDE_CONFIG_DIR; $n=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); $s=Get-Content -TotalCount 1 "$d/.xdev-quota.stamp" -ErrorAction SilentlyContinue; $x=Get-Content -TotalCount 1 "$d/.xdev-quota.txt" -ErrorAction SilentlyContinue; if ($s -match '^[0-9]{1,10}$' -and $x -and [long]$s -gt ($n - 30) -and [long]$s -le $n) { [Console]::Out.Write($x) } else { node -e "require(process.env.XDEV_AI_QUOTA_HOOK)" }
```

The stamp is matched against digits before `[long]` sees it, so a garbled stamp does not throw, and a future stamp does not skip. Tested by hand with `powershell -NoProfile -EncodedCommand` (Windows PowerShell 5.1), with `'HOOK'` in place of node: now - 5 s and now - 27 s give the text; now - 33 s, now - 100 s, now + 1000 s, 23 digits, `12abc`, `1 2`, `$(1+1)`, `abc`, an empty file, `-5`, no stamp file, and a fresh stamp with no text file give `HOOK`. All exited 0. Standard input reaches node through this form: the real hook, run through it with a piped `rate_limits` JSON, wrote `.xdev-quota.json` and printed `5h 12%`. That was run by `spawnSync` with `-EncodedCommand`, not by Claude Code: **[Unproven]** under Claude Code. `powershell -NoProfile` alone takes about 146 ms wall here, against 39 ms for `bash -c true`, so on this path the shell is more than twice the cost of node and the pre-check saves a smaller share; not measured under load. cmd is not a shell the page names for the status line; no cmd form is proposed, and that Claude Code never uses it is **[Unproven]**.

The skip branch prints with `[Console]::Out.Write($x)`, so it has no trailing line end, like `printf %s` in Git Bash. Run by hand after the review with `powershell -NoProfile -NonInteractive -EncodedCommand` and a `node.cmd` that prints `HOOK-NODE`: fresh stamp (now - 5 s) printed exactly `5h 10%` (no line end), exit 0; stamp now - 100 s, stamp `12abc`, and a fresh stamp with no text file each printed `HOOK-NODE`, exit 0. (Standard error held only PowerShell's progress record, `Preparing modules for first use.`, which `-NonInteractive` with a pipe writes as CLIXML; it is not an error.) `test/quota-precheck.test.cjs` now asserts the exact text.

**Which form, and what happens when it is the wrong one.** The documented rule is "Git Bash when Git Bash is installed, or PowerShell when it is absent". xDev AI already finds the Git Bash that workers use (`workerBash(process.env)` in `src/squad-worker.ts`). The proposal: Windows with `workerBash` finding Git Bash gets the Git Bash form; Windows without gets `media/claude-quota-settings-powershell.json`; macOS and Linux get the Git Bash form. **If `workerBash` disagrees with the shell Claude Code uses (for example because of `CLAUDE_CODE_GIT_BASH_PATH`), the command is run by the wrong shell and, in most cases, fails: the status line is blank and quota capture stops silently.** The usage tooltip then says "Waiting for a quota sample from Claude Code", which is also what it says for a new account. That `workerBash` agrees with Claude Code is **[Unproven]**. A check on a real machine, once, written into the pull request: a temporary `statusLine` command `echo "bash=$BASH_VERSION ps=$($PSVersionTable.PSVersion)"`. Git Bash prints a bash version and an empty `ps`; PowerShell prints an empty `bash` and a version.

**Other shells and bash versions: [Unproven].** Only Git Bash 5.x on Windows and Windows PowerShell 5.1 were run. The form needs bash 4.2 or later for `printf -v n '%(%s)T' -1`. On macOS's system bash 3.2 `printf` does not know `%(...)T`, so the chain fails at that step and the hook runs: the pre-check does nothing there, and does no harm **[Inference, not run: no bash 3.2 was available]**. `[[ =~ ]]` is in bash 3.2. For `dash`, `zsh`, and other `sh` the same reasoning applies (`[[`, `printf -v`, or `%()T` is missing, the chain fails, the hook runs), but a shell that stops on a syntax error instead of failing a command would not run the hook. Which shell Claude Code uses on macOS and Linux is not stated on the page cited above and was not checked.

**Sign-in.** A sign-in unlinks `.xdev-quota.json` (`claudeQuotaFile`, `src/ai-terminal.ts`); it must unlink the text file and the stamp too, or the old account's text stays on the status line for up to 30 s.

## Fix (b): at most 2 capturing terminals per account

The setting `xdevAi.quotaCapture.terminalsPerAccount` (number, default 2; `0` = no status line for any terminal; `-1` = every terminal, as today; application scope, like `xdevAi.gitBashHolder` in the holder spec, so a workspace file cannot change it) limits how many Claude terminals of one account (`profile.configDir`) get the quota status line.

**A module without VS Code.** The registry and the rules around it are in a new `src/quota-slots.ts`, which does not import `vscode`, so they run in `npm test`:

- `class QuotaSlots`, built with `{ now: () => number, live: () => Iterable<{ slot?: string; configDir?: string }> }`: the clock and the live terminals are passed in. In the extension, `live` maps `vscode.window.terminals` to the `XDEV_AI_QUOTA_SLOT` and `CLAUDE_CONFIG_DIR` of `terminal.creationOptions.env` (`slotOf`). The directory is compared exactly as `terminalProfileEnv` sets it (`CLAUDE_CONFIG_DIR` is `profile.configDir`, no normalisation), and so is `profile.configDir` in `reserve`; two spellings of one path would count as two accounts. Methods: `reserve(configDir, limit): string | undefined`, `adopt(slot, configDir)` (a terminal opened), `release(slot)`, `rebuild()` (from `live`), `size(configDir)`.
- `captureDecision({ provider, trusted, canCapture, signIn, platform, limit, reserve })`: the decision that `prepareTerminal` takes today in its `settingsFile` block, as a pure function. It returns whether the terminal gets `--settings` with the quota status line, `XDEV_AI_QUOTA_HOOK`, and `XDEV_AI_CLAUDE_QUOTA_SETTINGS`, and calls `reserve` only when a slot is needed.
- `launchSettingsName(configDir, capturing)`: the name of the launch-settings file.
- `quotaHint({ openClaudeTerminals, limit, observedAt, now })`: whether the tooltip adds the hint. Also vscode-free and tested: `reserveCapture` (the await for the project settings, then `captureDecision`), `holdSlot` (release on a throw or a cancelled request), `captureEnvironment`, `liveSlots`, `terminalOpened`, `terminalClosed`.

**The slot.** A capturing terminal is one that gets `--settings` with the quota status line. It carries its own environment variable, `XDEV_AI_QUOTA_SLOT=<random id>`, set in `prepareTerminal` where the capture is decided. This does not depend on `terminalIdVariable`: that variable is set only when `!signIn && !extra && restoreEnabled()` (`src/ai-terminal.ts` around line 367), and `onDidCloseTerminal` returns early when `terminalId(terminal)` is empty. Terminals opened for a sign-in, with `extra` (Squad, remote review), or with `xdevAi.restoreTerminals` off have no terminal id but do get a slot id when they capture. They are counted and released by the slot id alone.

- **Reserve synchronously.** `prepareTerminal` has many awaits, and `reopenTerminals` opens in a loop. `reserve` is one synchronous call, made right after the `await canCaptureClaudeQuota(...)` and before any further await: it counts, compares with the limit, and adds in one step, so two interleaved calls cannot both take the last slot. With `undefined` the terminal gets no quota `--settings`, no `XDEV_AI_QUOTA_HOOK`, and no slot variable.
- **Adopt.** `onDidOpenTerminal` reads `XDEV_AI_QUOTA_SLOT` and `CLAUDE_CONFIG_DIR` from `terminal.creationOptions.env` and calls `adopt`. If the slot is unknown, because the reservation was dropped after 30 s and the terminal appeared late, it is added again: the terminal exists and runs the status line, so it must be counted. The count may then be above the limit until one closes; no terminal is ended for it.
- **Release.** `onDidCloseTerminal` reads the same variable and calls `release`, whatever the exit reason.
- **A terminal that is never created** (`provideTerminalProfile` cancelled, an error after the reservation): a reserved slot with no terminal after 30 s is dropped, lazily inside `reserve`, with no timer. The same call also drops an adopted slot whose terminal is no longer in `live()`, so a missed close event cannot leak a slot for good.
- **Rebuild on activation.** The registry is in memory, and an extension host restart empties it while the terminals stay open. On activation, `registerTerminalAccounts` calls `rebuild()`, which scans `vscode.window.terminals` for `XDEV_AI_QUOTA_SLOT` in `creationOptions.env`, so the limit still counts the capturing terminals that survived. That `creationOptions.env` is filled for terminals that an earlier extension host created is **[Unproven]** (the profile route below was checked, but that is the same host): `terminalId` in `src/ai-terminal.ts` relies on it for the restore path, but nothing here confirmed it across a host restart (the `restore` suite quits VS Code, which is not a host restart). If it is empty, the registry starts empty after a restart and a window can briefly hold more than the limit; the lazy cleanup converges as terminals close. Acceptance checks 4 and 20 cover it.
- `prepareTerminal` is also called from `perform` and `reopenTerminals`; all go through the same reservation.
- **The terminals of the "+" dropdown (as built, checked).** A terminal opened from the terminal panel's profile list is created by VS Code from the profile that `provideTerminalProfile` returns, so its `creationOptions` might not carry the environment xDev AI set. Checked in the e2e window (VS Code 1.150.0): `terminal.creationOptions` of such a terminal has `name`, `shellPath`, `shellArgs`, `cwd`, `env`, and `isTransient`, and `env` holds `XDEV_AI_TERMINAL_ID` and the other variables set (the slot variable is checked by acceptance check 21). So **no fallback is needed**, and none was written. The check reaches the route through the setting `terminal.integrated.defaultProfile.windows` = `xDev AI: Claude Code` and `workbench.action.terminal.new`, then accepts the account quick pick; `workbench.action.terminal.newWithProfile` with that profile name answered "Could not find terminal profile" in this window, so it was not used. That the same holds on other VS Code versions and systems is **[Unproven]**.

**Two launch-settings files.** A non-capturing terminal with `extra.settings` is built from an empty base: the existing code reads `media/claude-quota-settings.json` only `settingsFile ? ... : {}`, so with no capture the launch-settings file holds only `extra.settings`. The launch-settings file name today is the hash of `configDir` alone, shared by every terminal of the account and rewritten on each open. A non-capturing open would overwrite the file a capturing terminal was started with. Whether Claude Code reads the `--settings` file again while running is **[Unproven]**. The name therefore gets the capture state: `<hash>-capture.json` and `<hash>-plain.json` (`launchSettingsName`). Two capturing terminals of one account with different `extra.settings` still share `<hash>-capture.json`, and the later open overwrites the earlier one's file, as two such terminals do today; that is not changed here.

**The non-Windows sign-in path.** On macOS and Linux a sign-in terminal runs `claudeLoginScript` (`src/claude-login.ts`), which after a good login runs `exec claude --settings "$XDEV_AI_CLAUDE_QUOTA_SETTINGS"` when that variable is set (`src/ai-terminal.ts` line 354). With the cap, the sign-in terminal reserves a slot and sets `XDEV_AI_CLAUDE_QUOTA_SETTINGS` only when `reserve` gives one; otherwise it execs plain `claude`, with no status line. On Windows the sign-in terminal gets no `--settings` today (`!signIn && settingsFile`), so it takes no slot there. A sign-in terminal that never logs in holds its slot until it is closed.

**Known limits, stated plainly.**

1. **`--settings` is fixed when Claude Code starts.** When both capturing terminals of an account are closed while other terminals of that account stay open, those others never capture: nothing starts their status line. The quota of the account stops updating until the next terminal of that account is opened, which takes the free slot. The human reviewer accepted this.
2. **The first two terminals hold their slots for life, busy or idle.** A busy terminal opened later captures nothing, while an idle first one holds a slot. Claude Code runs the status line on events of its own session, so an idle capturing terminal produces no reading, and the quota can be stale while the account is busy in another terminal. No way to hand a slot over is proposed, since `--settings` cannot change after the start.
3. **The cap is per VS Code window, not per account.** Each window has its own extension host and its own registry, which does not see other windows. Three windows on the same account can run up to six capturing terminals. The load is bounded by 2 times the number of windows, not by 2.
4. **A shared launch-settings file between capturing terminals** with different `extra.settings` (above).

What the person sees when the quota is stale: the quota windows keep the last values, with "Updated <date and time>" (`src/usage-status.ts` `render`), and a window whose reset time has passed is dropped, after which the tooltip says "Waiting for a quota sample from Claude Code". The age is only shown as an absolute time, not as "stale".

**The hint (changed after the code review of 22127a4).** The tooltip adds one line only when the limit is a positive number (not `0`, which is the person's choice, and not `-1`, where every terminal reports), more Claude terminals of the account are open than the limit, and its snapshot is older than 10 minutes: "Only the first 2 terminals of this account read the quota, and this reading is old. Open a new terminal of this account after closing those, or raise xdevAi.quotaCapture.terminalsPerAccount." (the number is the limit; with 1 it reads "the first terminal"). A person with as many terminals as the limit or fewer sees no change. The earlier condition (any open terminal) showed the hint to one-terminal users, where it could only be wrong. It still can be shown when the first terminals are idle and a later one works, which the wording does not deny. **It does not cover a wrong shell form** (a command that fails in the shell Claude Code uses, so that no snapshot is ever written): with no snapshot there is nothing to be old, and the hint is not shown; the existing text "Waiting for a quota sample from Claude Code" is what the person sees then. A hint for "open terminals and no snapshot after N minutes" would need the time the first terminal opened and was not built. `quotaHint` and `quotaHintText` are the pure rules (as built, `src/quota-slots.ts`); `render` in `src/usage-status.ts` takes the count of open Claude terminals of the account (`vscode.window.terminals`, matched on `CLAUDE_CONFIG_DIR`) and the limit. The tooltip text itself is not covered by an e2e check (it cannot be read from an extension host); the condition is unit tested.

## Effect, as measured

With the code of this branch (10 terminals, events every second on average; results above, with the doubt about the CPU of that batch): the status line runs in 2 sessions and starts about 120 runs in 60 s, against about 600 as shipped; finished runs take 55 to 71 ms against 140 ms; machine CPU busy was 6.1 to 9.0 % for the extension as it is against 20.9 % as shipped (and 12.3 % against 31.6 % with events every 400 ms), with `off` at 10.2 % in the same batch and at 4.1 to 4.8 % in earlier ones. The cap lowers the number of runs and the pre-check the cost of a run. The pre-check does not always avoid node: in two of five runs of `both` node started 22 to 32 times in 60 s instead of 2 or 3, after node runs were cancelled before they wrote the stamp. Whether this removes the hang on the user's machine is **[Unproven]**.

## Options turned down

| Option | Why not |
| --- | --- |
| A shell-only hook that writes the raw input (`cat > file`) | The raw input holds more than the rate limits (session data), where `media/claude-quota.cjs` keeps only the three windows. The pre-check keeps node and the filter for the runs that need them. |
| Skip the write when nothing changed, inside the hook | The process is already started by then; the cost is the start. |
| `refreshInterval` or another statusLine command | Claude Code runs the command on its own events; the field adds runs. |
| Read the quota from another source than the status line | None is known to be public and stable. **[Unproven]** whether Claude Code offers one. |
| Drop the status line on Windows | The live quota is read from it, as in the holder spec. |
| Pre-check with `find -mmin` | Close to node's own cost in an earlier calibration pass (not repeated); most of the saving is lost to `find`. |
| A pre-check that computes with the stamp, `$((n - t))` | Any process of the user can change the file; arithmetic evaluation of its content executes it (review finding, reproduced), and a bad value stops node from ever running. The digits are checked first. |
| Do nothing and wait for the cause of the unresponsive host | The load is measured and avoidable now. |

## Files and symbols changed (as built)

- `media/claude-quota.cjs`: writes `.xdev-quota.stamp` first (before it reads standard input), then `.xdev-quota.json`, then `.xdev-quota.txt` (each by a temporary file and a rename, `0600`, a refused rename tried again up to 5 times).
- `media/claude-quota-settings.json`: the Git Bash form (every `"` escaped). New `media/claude-quota-settings-powershell.json`: the PowerShell form.
- `src/quota-slots.ts` (new, no `vscode` import): `QuotaSlots` (`reserve`, `adopt`, `release`, `rebuild`, `size`), `slotOf`, `quotaSlotVariable`, `captureDecision`, `launchSettingsName`, `quotaHint`, `quotaCaptureLimit`, `quotaSettingsFile`.
- `src/account-usage.ts`: `claudeQuotaTextFile`, `claudeQuotaStampFile`, `clearClaudeQuota`.
- `src/ai-terminal.ts`: `prepareTerminal` (the `settingsFile` block uses `captureDecision`, `XDEV_AI_QUOTA_SLOT`, `XDEV_AI_CLAUDE_QUOTA_SETTINGS` only with a slot, `quotaSettingsFile(process.platform, workerBash(process.env))`, `launchSettingsName`; the sign-in clears the three files), `registerAiTerminals` (builds the `QuotaSlots` and calls `rebuild()`; `onDidOpenTerminal` adopts and `onDidCloseTerminal` releases, by the slot, before the early return for a terminal without a terminal id).
- `src/usage-status.ts`: `render` adds the hint through `quotaHint`.
- `package.json`: `xdevAi.quotaCapture.terminalsPerAccount` (integer, default 2, minimum -1, application scope).
- `test/quota-slots.test.cjs`, `test/quota-precheck.test.cjs` (new), a test in `test/account-usage.test.cjs`.
- `e2e/run.cjs`, `e2e/fake-claude.cjs`, `e2e/suite-load.cjs`: the modes, the node shim, the Windows and Git Bash guard, the capture checks.
- `CHANGELOG.md`: a line under Unreleased, Fixed.

## Acceptance checks

Each check says how it runs and whether it ran (as built). **Unit** = `npm test`, no VS Code window, against `dist/`. **Unit + bash** and **unit + PowerShell** = also `npm test`, in a test that is skipped when the shell is missing. **e2e** = `node e2e/run.cjs load` (Windows with Git Bash only). **By hand** = written into the pull request.

1. **Unit** (`test/quota-slots.test.cjs`): with limit 2 and five `reserve` calls in a row on one account, two get a slot and three do not; two accounts do not share slots; `0` gives none; `-1` gives every one. Ran, passes.
2. **Unit**: `reserve` calls made with no await between them never exceed the limit, and `captureDecision` called three times in a row with no await, with the registry's `reserve` and limit 2, gives a slot to the first two and none to the third. Ran, passes.
3. **Unit**: a close releases the slot by the slot id for a terminal that has no terminal id. A reserved slot with no terminal after 30 s (injected clock) is released at the next `reserve`, one younger is not; an adopted slot whose terminal is gone from the injected `live()` is released at the next `reserve`. A terminal adopted after its reservation was dropped is added again. Ran, passes.
4. **Unit**: `rebuild()` with an injected `live()` of three terminals (two with a slot, one without) gives two slots, and a third `reserve` with limit 2 on the same account fails. Ran, passes. The same after a real extension host restart is by-hand check 20.
5. **Unit**: `captureDecision` returns no quota `--settings` for an untrusted workspace, a non-Claude provider, a project `statusLine` (`canCapture` false), and `0`, and takes no slot for them; on Windows a sign-in terminal takes no slot; on another platform a sign-in terminal gets a slot, and none with no free slot; `-1` always gives one. Ran, passes.
6. **Unit**: `launchSettingsName` gives different names for capturing and plain, and the same name for the same account and state. Ran, passes. `quotaSettingsFile` gives the PowerShell file only on Windows without Git Bash; `quotaCaptureLimit` reads a bad value as 2; the setting is declared as the spec says. Ran, passes.
7. **Unit**: `quotaHint` is true for 3 open Claude terminals, limit 2, and a snapshot 11 minutes old; false for 9 minutes, for 2 or 1 open terminals, for limit `0` and `-1`, and with no `observedAt`. `quotaHintText` names the limit. Ran, passes. The wiring in `render` only passes the count and the limit.
8. **Unit + bash** (`test/quota-precheck.test.cjs`): the command of `media/claude-quota-settings.json`, run with `bash -c`, a temporary `CLAUDE_CONFIG_DIR`, and a stand-in `node` first on the `PATH` that records its start, for every case of the table above, now including CRLF, `+5`, a stamp of exactly 30 s, and a text file with only a newline, and a stamp with a command substitution with a check that its marker file does not exist. Fresh: the text is printed and no start is recorded (a bash older than 4.2 runs the hook, which the test allows); every other case: one start, exit code 0, nothing on stderr. Ran, passes (Git Bash 5.x).
9. **Unit + PowerShell** (same file, Windows only): the command of `media/claude-quota-settings-powershell.json` with `-EncodedCommand` and the cases that apply. Ran, passes (Windows PowerShell 5.1).
10. **Unit** (same file): both settings files parse as JSON, the parsed Git Bash command is the one run in check 8, and its double quotes are escaped in the file. Ran, passes.
11. **Unit** (same file): the hook run with `node --require` of a preload that wraps `fs.renameSync` renames `.xdev-quota.stamp`, then `.xdev-quota.json`, then `.xdev-quota.txt`; the stamp is the start time of the run; the files have mode `0600` where the platform has modes; the text file holds what the hook prints; with no usable windows it writes only the stamp; a refused rename is tried again, a stamp that keeps being refused still lets json, text and the print follow, and a text that keeps being refused leaves the stamp and json and prints nothing; a run killed before its input arrives leaves the stamp, the old text, no json and no temporary file. Ran, passes (4 of these fail on the earlier hook). A sign-in clearing the three files: `test/account-usage.test.cjs`. Ran, passes.
12. **e2e**: `XDEV_E2E_LOAD_MODE=both`, 10 terminals, one account, events every 1000 ms, 60 s: at most 2 sessions run the status line, at most **150** runs are started (118 to 121 measured; 598 as shipped on the earlier revision, 600 in `shipped`), and `.xdev-quota.json` of the account is written during the run. Ran, passes in all five runs of `both` of this branch's work.
13. **e2e**: in the same run, at most 15 node starts (counted by the shim). Ran: passes in 3 of 5 runs (3, 3, 22, 32, 2), so it is a warning (`LOAD-WARNING`) and fails the suite only with `XDEV_E2E_LOAD_STRICT=1`; see the results and the open questions.
14. **e2e**: the same run, machine CPU busy under 8 %. Ran: 6.1, 6.3, 9.0 %, with an `off` baseline that moved from 4.1 to 10.2 % between batches, so it is a warning like check 13.
15. **e2e** (`XDEV_E2E_LOAD_CAPTURE_CHECK=1`, 3 terminals): the setting is changed at runtime with the **global** configuration target (`ConfigurationTarget.Global`, as an application-scope setting needs): with the limit at 1 exactly 1 of 3 terminals gets `--settings` and carries a slot, and at 2 exactly 2. Ran, passes.
16. **e2e**: `node e2e/run.cjs`, `views`, and `restore` are unchanged by the harness: the stand-in starts its load behaviour only under `XDEV_E2E_LOAD`. Not run after this change: on the machine of this report the default suite and `views` fail the MCP-client steps with "Connecting to the MCP server did not happen in 15s" with and without these changes (for `views` confirmed on the unchanged code of `main`); `sdlc` and `restore` were not run.
17. **By hand**: the shell check (`echo "bash=$BASH_VERSION ps=$($PSVersionTable.PSVersion)"`); a Claude Code session of a few minutes with the pre-check in place, where the quota shows in the usage tooltip, the status line text stays visible between skipped runs, and Claude Code shows no error for the status line (the skip branch does not read its input). Not run: it needs a real Claude Code session.
18. **By hand**: with the usual terminals open for an afternoon, the count of "Extension host ... is unresponsive" lines in `renderer.log`, against the 5 of 2026-12-11/12. Not run.
19. **By hand**: close the first two terminals of an account, keep a third open, and see the hint after 10 minutes; open a new terminal and see the quota update. Not run.
20. **By hand**: with two capturing terminals open, run **Developer: Restart Extension Host**, then open a third Claude terminal of the same account: it must get no status line. Not run (an extension host cannot restart itself from a test).
22. **Unit** (as built after the review, `test/quota-slots.test.cjs`): the wiring that does not need VS Code: `reserveCapture` takes the slot after its await and three of them in a row with limit 2 give 2 slots; `holdSlot` releases the slot when the rest of the launch throws, and at once when the request was cancelled after the reservation (the "+" dropdown `token`), and keeps it on success; a launch that VS Code never uses is released by the 30 s lease; `captureEnvironment` sets the sign-in settings variable only off Windows; `terminalOpened`, `terminalClosed` and `rebuild` over `liveSlots`. Ran, passes. That `prepareTerminal` and the event handlers call them is not run by a unit test; check 15 and 21 run it in a window.
21. **e2e** (same mode as check 15): a terminal opened from the profile dropdown (the default profile `xDev AI: Claude Code` and `workbench.action.terminal.new`, then the account quick pick accepted) has `creationOptions.env` and carries its slot, gets `--settings`; with the limit at 1 a second terminal opened by the command gets neither; when the profile terminal is closed a third gets the slot (adopt and release work on this route). Ran, passes.

## Open questions for the reviewer

1. The harness did not reproduce an unresponsive extension host, and the user's other extensions (the Claude Code extension) are not in it. Should the user take an extension host profile while the window hangs (Developer: Show Running Extensions, then Start Extension Host Profile), so a second fix is not chased blind?
2. Is the choice of the PowerShell form by `workerBash` acceptable, given that a wrong choice stops the quota capture silently? Or should the first run check which shell ran the command?
3. Should the tooltip hint be in the first change, or later? The cap makes known limits 1 and 2 certain to occur.
4. The event rate of a real busy Claude session is not known. A count of real status line starts on the user's machine over an hour (a counter in a temporary copy of `claude-quota.cjs`) would replace the assumed 1000 and 400 ms.
5. Does Claude Code end the `node` child when it cancels a run, or only the shell? If only the shell, cancelled runs leave `node` processes running. The harness does not tell.
6. How does Claude Code treat a status line command that ends without reading standard input, and does it keep standard input open until the command ends? The proposal does not read it in the skip branch; by-hand check 17 looks for an error.
7. The e2e `load` mode measures, it does not fail. Should checks 12 to 14 become assertions once the code exists?
8. Real window focus changes and Claude Code's own terminal output were not tested; is a second part of the harness wanted?
9. The cap is per window. Is a limit per account across windows wanted (it would need a lock file or a shared file in the account folder), or is 2 per window enough?
10. (Answered on 2026-12-12: the human reviewer approved claiming the stamp first, and checks 13 and 14 stay warnings. The change is built; see the write-order section and the results below.)
11. The cancelled runs (21 to 28 % in every mode) are not explained; the candidate is the stand-in's own event loop. A run of the stand-in with its screen output switched off would test it.
