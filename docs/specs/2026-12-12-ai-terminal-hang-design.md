# AI terminal hang design

Status: draft for the reviewer. Nothing in `src/` or `media/` is changed by this task; the fix below waits for approval.

Read from: `main` (7b17690). A statement marked **[Unproven]** was not measured here. Measured on one Windows 11 machine (16 logical processors, 32 GB, Node 24, VS Code 1.150.0 in the e2e window), on 2026-12-12.

## Problem

The whole VS Code window hangs when many xDev AI terminals (Claude Code) are open. Known from the user's machine on 2026-12-11/12:

- `renderer.log` has "Extension host (LocalProcess) is unresponsive" 5 times between 12:25 and 13:05, 2 to 10 seconds each. VS Code's profiler named no extension.
- The large Crashpad dumps of that day came from e2e test windows (`xdev-e2e-*`), not from the user's window.
- The workspace remembers 1 terminal, so terminal restore is not the cause. The MCP HTTP server (`src/mcp-transport.ts`) is stateless and light.

## What was measured

### The documented cadence of the status line

Source: <https://code.claude.com/docs/en/statusline> (`docs.claude.com/en/docs/claude-code/statusline` redirects there), section "When the status line updates", read 2026-12-12:

> Your script runs once when a session starts, including when you resume one. After that, it runs again when: A new assistant message arrives; `/compact` finishes; The permission mode changes; Vim mode toggles; You change the `command` in your `statusLine` settings; A `refreshInterval` timer elapses, if you set one; A rate-limit window in the data your script last received reaches its `resets_at` time; A warm prompt cache in the data your script last received reaches its `expires_at` time.

> Claude Code debounces updates at 300ms, so rapid changes batch together and your script runs once after the changes stop. [...] If a new update triggers while your script is still running, Claude Code cancels the in-flight script.

The page also says "Your status line script runs frequently during active sessions." So the documented upper bound is one run per terminal per 300 ms while updates keep arriving (3.3 per second), and none while a session is idle. How often a real session reaches that bound is **[Unproven]**.

### The load harness

`node e2e/run.cjs load` (suite `e2e/suite-load.cjs`) opens N AI terminals through `xdevAi.openTerminal`, as the other suites do. The stand-in CLI, under `XDEV_E2E_LOAD`, redraws a 40-line coloured screen every 100 ms and, every 300 ms, runs the `statusLine` command of its `--settings` file through Git Bash (`bash -c`, as Claude Code does on Windows) with a `rate_limits` JSON on standard input. The suite measures 60 s after a 5 s settling time. The two modes use the same window, the same stand-in, and the same screen output:

- `quota`: as shipped. Every terminal gets `--settings media/claude-quota-settings.json` (`node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"`).
- `off`: the project folder holds a `.claude/settings.json` with its own `statusLine`, which makes `canCaptureClaudeQuota` return false, so no terminal gets `--settings`. The stand-in then runs no status line. This switches off only the status line; the screen output stays.

Differences from Claude Code, which can move the numbers: the stand-in runs a status line every 300 ms without pause, which is the documented upper bound, not an observed rate; it does not cancel an in-flight run (Claude Code does), so runs can overlap and the wall time per run includes waiting; its screen output is not Claude Code's.

| Terminals | Mode | Status line runs started in 60 s | Mean wall time of a run | Node CPU per run (own measurement, 20 runs) | Estimated CPU of the node children in 60 s | Machine CPU busy (all processes) | Ext host loop delay p50 / p99 / max (ms) | Ext host CPU in 60 s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | quota | 1906 | 3214 ms | 59 ms | about 112 s | 36.2 % | 15.55 / 18.68 / 24.49 | 141 ms |
| 10 | off | 0 | none | none | 0 | 4.0 % | 15.56 / 24.53 / 30.72 | 140 ms |
| 20 | quota | 2651 | 2424 ms | 63 ms | about 168 s | 82.7 % | 15.59 / 20.63 / 31.34 | 250 ms |
| 20 | off | 0 | none | none | 0 | 4.6 % | 15.56 / 22.51 / 25.56 | 94 ms |

Notes on the table:

- Event loop delay is `perf_hooks.monitorEventLoopDelay` with a 10 ms resolution inside the extension host. The p50 of about 15.6 ms is the Windows timer granularity, not lag. A second probe, the lateness of a 100 ms timer, gave p50 9 ms, p99 14 to 15 ms, max 15 to 18 ms in all four runs.
- "Node CPU per run" is the processor time of one `node -e "require(process.env.XDEV_AI_QUOTA_HOOK)"` measured on its own (PowerShell, `TotalProcessorTime`, resolution about 15 ms); it counts node only, not the `bash.exe` that starts it. The estimate is runs times that figure; it is not a direct sum. The "off" rows also show a per-run figure (51 to 52 ms) because the suite measures it in both modes; it is not used.
- Machine CPU is the whole machine (`os.cpus()` deltas), so it includes the stand-ins' screen output, VS Code, and the status line processes. The `off` runs carry the same screen output, so the difference between the two modes is the status line (the bash and node processes it starts), within one afternoon on one machine.
- Each row is one run of 60 s. No repeat was made, so the spread between runs is not known.
- The run count at 20 terminals (2651) is below the ceiling of 20 x 200 = 4000: the machine could not start them faster. The ceiling at 10 terminals is 2000.
- The 107 ms per run that was seen on the user's machine is not repeated here.

## What the evidence supports

| Suspect | Verdict | Why |
| --- | --- | --- |
| 1. The quota status line spawns many processes | Supported as a load source | With busy terminals it starts 32 (10 terminals) to 44 (20 terminals) bash+node processes per second and takes the machine from about 4 % to 36 % and 83 % busy. The cost scales with the number of busy terminals. |
| 1b. ... and that is what made the extension host unresponsive | Not shown | The extension host loop stayed at its baseline (p99 under 25 ms in 10 terminals, under 32 ms max in 20) even at 83 % machine CPU. On this machine the status line loads the CPU but did not slow the host. A slower or busier machine, or antivirus scanning each process start, could differ: **[Unproven]**. |
| 2. Listeners that scale with terminals or focus (`src/ai-terminal.ts` `onDidChangeWindowState`, `onDidOpenTerminal`, `onDidCloseTerminal`; `src/usage-status.ts`) | No sign, not tested for | Extension host CPU was 94 to 250 ms per 60 s in all runs, with no sign of a cost per terminal. The harness never changed window focus, so the focus listeners did not run: **[Unproven]**. |
| 3. VS Code's own rendering of many TUIs | Not tested | The `off` runs print the same screen output in 10 and 20 terminals with the machine at 4 to 5 % CPU. The window ran with `--disable-gpu`, the stand-in's output is not Claude Code's, and the renderer process was not measured: **[Unproven]**. |

Plain summary: the harness shows the status line is a heavy, avoidable load that scales with busy terminals. It does not reproduce an unresponsive extension host, so it cannot be said to be the cause of the five events. It is the only suspect with a measured, large effect, and the fix below removes it without needing the cause to be proven.

Related: `docs/specs/2026-12-10-git-bash-holder-design.md` records that Claude Code ends an in-flight status line run, and that ended Git Bash starts can break the shared table. A status line that runs less often also lowers that exposure.

## Goal

With many AI terminals open, the quota status line costs a bounded number of process starts per second, whatever the number of terminals, and the quota of each account is still captured.

## Non-goals

- A fix of Claude Code's status line cadence, or of VS Code's terminal rendering.
- Changing terminal restore, the MCP server, or the usage polling (`src/usage-status.ts`) in this change; they showed no cost here.
- Removing the live quota reading (`.xdev-quota.json`).

## Proposed fix

The quota is per account, and every terminal of one account reports the same `rate_limits` **[Inference: not checked against several terminals]**. A few terminals per account are enough to capture it; the others need no status line.

1. A limit on capturing terminals per account. In `prepareTerminal` (`src/ai-terminal.ts`), where `settingsFile` and `XDEV_AI_QUOTA_HOOK` are set after `canCaptureClaudeQuota`, add `--settings` and the hook variable only when fewer than the limit of open terminals of that account (`profile.configDir`) already capture. Track them in a `Map<configDir, Set<terminalId>>` filled at open and emptied in the existing `onDidCloseTerminal` listener. A terminal opened after a capturing one closes takes its place.
2. A setting `xdevAi.quotaCapture.terminalsPerAccount` (number, default 2, `0` = no status line, `-1` = every terminal as today; application scope, like `xdevAi.gitBashHolder` in the holder spec, so a workspace file cannot change it). Declared in `package.json`, read where the limit is applied.
3. The pure rule (`captures(open, limit)`) in `src/account-usage.ts` next to `canCaptureClaudeQuota`, so it is unit tested without VS Code.
4. The restored terminals (`reopen` in `prepareTerminal`) go through the same rule.
5. `CHANGELOG.md`: a line under Unreleased.

Effect, as a calculation, not a measurement **[Unproven]**: 10 busy terminals on one account would start about 2 x 3.3 = 6.6 status line runs per second instead of 32, and 20 terminals the same.

## Options turned down

| Option | Why not |
| --- | --- |
| A lighter hook: a shell-only command (for example `cat > file`) instead of `node -e` | It saves node's start (about 60 ms of CPU per run), but not the `bash.exe` start that Claude Code makes on Windows, and the raw input would be written to disk whole. That input holds more than the rate limits (session data), where `media/claude-quota.cjs` keeps only the three windows. The saving is not measured, and the privacy cost is real. |
| Skip the write when nothing changed (debounce inside the hook) | The process is already started by then; the cost is the start, not the write. |
| `refreshInterval` or a different statusLine command | Claude Code runs the command on its own events; the setting adds runs, it does not remove them. |
| Read the quota from another source than the status line | None is known to be public and stable. **[Unproven]** whether Claude Code offers one. |
| Drop the status line on Windows | The same as in the holder spec: the live quota is read from it. |
| Do nothing and wait for the cause of the unresponsive host | The load is measured and avoidable now; the cause of the five events may also be something else. |

The downside of the proposal: a quota reading comes only from a capturing terminal, and Claude Code runs the status line when that session has an assistant message. If the capturing terminals are idle while another terminal of the account is busy, the quota shown can be stale. The `observedAt` of the snapshot already shows its age; whether that is acceptable is an open question.

## Files and symbols to change

- `src/ai-terminal.ts`: `prepareTerminal` (the `settingsFile` block), the `onDidCloseTerminal` listener, a map of capturing terminals per `configDir`.
- `src/account-usage.ts`: new pure function next to `canCaptureClaudeQuota`.
- `package.json`: the setting.
- `test/`: a test of the rule and of the release on close.
- `e2e/suite-load.cjs`: after the fix, the assertion below (not part of this task).
- `CHANGELOG.md`.

## Acceptance checks

1. `npm test` passes, with tests that show: with limit 2 and 5 open terminals of one account only two get `--settings`; a closed capturing terminal frees its place; the limit is per account; `0` gives none and `-1` gives all; an untrusted workspace and a project `statusLine` still give none.
2. `node e2e/run.cjs load` (10 terminals, one account, 60 s) in the default mode starts at most 2 x 200 x 1.2 = 480 status line runs, where the shipped behaviour started 1906 on the same machine; and the quota file `.xdev-quota.json` of the account is written during the run.
3. The same run shows machine CPU busy well below the 36 % of the shipped behaviour. The target, for example under 15 %, is for the reviewer to set: it depends on the machine.
4. `node e2e/run.cjs`, `views`, and `restore` still pass: the stand-in starts its load behaviour only under `XDEV_E2E_LOAD`.
5. By hand, written into the pull request: with the usual terminals open for an afternoon, the count of "Extension host ... is unresponsive" lines in `renderer.log` is compared with the 5 of 2026-12-11/12. One afternoon is weak evidence either way.

## Open questions for the reviewer

1. The harness did not reproduce an unresponsive extension host. Is a fix of a measured load, without a proven link to the hang, enough to approve? Or should the user first take `renderer.log` and a CPU profile of the window while it hangs (Developer: Show Running Extensions, then Start Extension Host Profile)?
2. Default of `terminalsPerAccount`: 2, 1, or unlimited with a warning when more than N terminals are open?
3. Is a stale quota acceptable when the capturing terminals are idle? Alternatively the status line could stay on every terminal while at most N are open, and drop off above N; this keeps today's behaviour for small numbers.
4. Is the stand-in's 300 ms rate, which is the documented upper bound, close to what real sessions do? A count of real status line starts on the user's machine over an hour (for example with a counter in a temporary copy of `claude-quota.cjs`) would show it. **[Unproven]** until then.
5. The e2e `load` mode measures, it does not fail. Should acceptance check 2 become an assertion in the suite once the fix exists?
6. Suspects 2 and 3 were not tested with window focus changes or with Claude Code's real output. Is a second harness part wanted, or is it left for after the fix?
