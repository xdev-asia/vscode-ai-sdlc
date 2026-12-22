# Squad token savings design

Status: **approved by the reviewer on 2026-12-13. The four features were built in 0.41.0; no saving is measured yet.** The reviewer chose four features after comparing Squad with similar tools; this document is their design.

Read from: branch `xdev/squad/4bed208c` at `5c0dcef` (`main`). A claim about current behaviour cites `file:line` and was read in that file. **[Unverified]** marks something not read or measured here; **[Inference]** is a conclusion drawn from what was read; **[Speculation]** is a guess. Numbers that come from the request, not from this repository (the 890+ tests, the 447-line spec), are marked "per the request".

## Problem

A Squad run spends tokens in three places the extension controls: what a worker reads again and again (a spec, test output), what is wasted when a step cannot start, and what a task may spend at most. Today the extension records one number per step and cannot say whether the prompt cache works. The four features below are the reviewer's choice, in the order they are designed here (the order of expected saving is in its own section).

## Goal

1. The four token counts of every step and Lead turn are kept, summed per run, role, and account, and the cache hit rate shows in the Squad view, the MCP results, and the overview.
2. A worker that runs a test command gets the failures and a short summary, with the full log in a file it can read on demand, without widening the allowed-commands list.
3. Parallel workers whose briefs name the same spec get one shared digest of it, with a pointer to the full spec, and a digest never outlives its spec.
4. An account that cannot start a step is found when the plan is approved, not when the step starts, and each task can carry its own spending cap, bounded by a setting.

## Non-goals

- Changing what Claude Code puts in its own prompt or how it caches. Claude Code's behaviour is read only from its output (`usage`, `squad-worker.ts:596`).
- A repo map or other new context for workers. CodeGraph exists already (`squad-worker.ts:88-89`, `:233`) and is not touched.
- Savings for Codex runs beyond the budget field being refused. Codex reports input plus output and no cost (`squad-codex.ts:226-243`, `:269`).
- Changing the Verify step's own commands (the extension's checks). **[Unverified]** whether their output reaches a worker; this document only changes what a worker runs.
- A claim of any saving. The measure is in "How to measure" and has not been run.

## Today: what the code does

**Tokens.**
- `usedTokens()` adds `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens` and `output_tokens` of the result message's `usage` into one number, and returns nothing when the sum is 0 (`src/squad-worker.ts:596-601`). The call sites are the worker report (`:761`), the plan report (`:785`) and the gate verdict (`:800`). `WorkerResult.usedTokens` is that sum (`:39`); `WorkerResult.tokens` is a Codex session total (`:37`, `:590`).
- Codex counts `input_tokens + output_tokens` with the cached tokens inside the input (`src/squad-codex.ts:226-227`, `:243`). It has no split.
- A step keeps `tokens` as one number (`src/squad-run.ts:812-813`, `:829`); the run keeps one `tokens` (`:813`) and a gate adds its sum to the run only (`:911-912`). The session record keeps the Codex-style total (`:817`). The types are `tokens?: number` at `src/squad-types.ts:74` (session), `:171` (step), `:261` (run), `:405` (Lead session).
- A Lead turn computes `leadTokens` (`src/squad-chat.ts:328`) and hands it to `recordPlan`, which passes it to `reply()` for the chat line (`src/squad-plan.ts:210`, `src/squad-chat.ts:617-619`); it is not added to any run.
- The overview groups steps by role, model and effort and sums `tokens` (`src/overview.ts:148-176`, the group type at `:78`); its comment says Lead's planning is left out (`:73-75`). The table is drawn by `media/overview.js:119-127`. The Squad view prints `tokens(step.tokens)` (`media/squad-chat.js:490`, `:516`).
- The MCP views carry `tokens` for a step and for a run only (`src/mcp-squad.ts:41`, `:46`); `xdev_squad_status` returns `runView(record, true)` per run (`:258-264`).
- `test/squad-worker.test.cjs:103-109` already feeds a `usage` with the four fields to `parseWorkerOutput`.

**Test output.**
- A headless worker's arguments are built in `workerArguments` (`src/squad-worker.ts:451-481`). The Bash rules come from `workerTools`: one `Bash(<command>:*)` per allowed entry, or plain `Bash` for `*` (`:247-261`, rule at `:256`). The worker's allowed list is `xdevAi.squad.workerAllowedCommands` plus the repository's own list (`src/squad-settings.ts:83-87`).
- An entry cannot hold a pipe, redirect, chain, quote, backslash or `$(`: `commandProblem` refuses them (`src/squad-worker.ts:379-385`, the pipe rule at `:380`). Claude Code checks each part of `cd api && ...` on its own (comment at `:254-255`).
- No `--settings` is passed to a headless worker (the argument list is `:462-480`), so no hook of Squad's own runs in a worker. **[Unverified]** whether Claude Code would load hooks from the user's or the project's settings in a `-p` run here: it is not read.
- A worker can read only its working directory and folders added with `--add-dir` (comment `:243-245`); `readDirs` become `--add-dir` with rules that forbid edits and `cd` there (`:473`, `readOnlyRules` `:329-332`).
- Each run has a private temporary folder, deleted when the run ends (`:1126`, `:1153`); the environment of the process is `workerEnvironment(profile, {...process.env, ...settings.env})` (`:1130`, function at `:552`).
- The prompt tells the worker its `allowed_commands` (`src/squad-run.ts:700-713`); a denied command is reported back with the advice to add it to the setting (`src/squad-prompts.ts:79`).
- On Windows a `.cmd` install runs through `cmd.exe`, and `launch()` refuses arguments with `% & | < > ^` or a line break (`src/squad-worker.ts:484-504`).
- That `npm test` prints 890+ tests into a worker's context is **per the request**; its size was not measured here.

**Spec reads.**
- A brief is up to 4,000 characters and a plan has one to eight tasks (`src/squad-plan.ts:238`, `:247-248`). A brief that names a spec says "read it"; nothing in Squad connects two tasks that name the same file (read: `submitPlan` `src/squad-plan.ts:232-300`, `checkJobs` `:104-128`).
- Every worker prompt carries `artifacts: shared`, the 20 newest shared artifacts with their file path (`src/squad-run.ts:666`, `:712`; `SquadArtifacts.context` `src/squad-artifacts.ts:177-182`), and the system text tells the worker to read an entry's `file` (`src/squad-prompts.ts:41`).
- Artifacts are one file each plus `index.json`, behind a folder lock shared by all windows; saving under an existing name replaces it and raises `version` (`src/squad-artifacts.ts:116-152`, `:132`); a project keeps at most 100 (`:11`, check `:127`); content is at most 200,000 characters (`:10`). An artifact has an optional `run` (`:28`). The MCP tool to save one is `xdev_artifact_save` (`src/mcp-squad-project.ts:219`).
- **[Unverified]** whether a worker's Read tool can open an artifact's `file`, which lies outside its working directory: `squad-run.ts:666-714` does not show an `--add-dir` for it. The design below does not depend on it.

**Preflight and budget.**
- `preflight()` is a pure function of facts: it starts no process and reads no setting (`src/squad-preflight.ts:7-10`, `:213-277`). A `stop` finding refuses the approval of a plan (`:9-11`; the MCP note at `src/mcp-squad-run.ts:41`). The codes are listed at `:13`, their names at `:91-95`. `PreflightTask.account` exists (`:28`) and is used only for the Review-on-same-account warning (`:251-261`).
- `checkJobs` builds the tasks with `account: job.accountId` (`src/squad-plan.ts:112-116`), gathers the host's facts with `Promise.all` (`:122`), and "a host that fails to answer gives none: the check never blocks a plan by failing" (`:101-103`, `:125-127`). `checkSetup` does the same for the workspace without a plan and, with an account pool, passes no tasks (`:140-154`, `:149`). `submit_plan` waits up to 20 s for the check, then reports it as running (`src/mcp-squad-run.ts:36`).
- The probe of an account today is `claude auth status` with an 8 s timeout, which reads `loggedIn` and `subscriptionType` (`src/account-usage.ts:204-229`, call `:217-219`). **[Unverified]** whether it reports an organization that disabled Claude Code.
- The pattern of "no usage left" has no wording for an organization that disabled access (`src/squad-worker.ts:53-59`), so that failure is not read as a usage limit. The text from the request ("Your organization has disabled Claude subscription access for Claude Code") was seen at a step start; it is not reproduced here.
- The budget is `xdevAi.squad.workerBudgetUsd`, default 1, read per run and clamped to 0..50 (`src/squad-settings.ts:216`, `:226`; `package.json:1159-1165`); `0` turns the cap off. It reaches the CLI as `--max-budget-usd` once per CLI run (`src/squad-worker.ts:475`). A task has `role`, `brief`, `account`, `repo`, `model`, `effort` and no budget (`src/mcp-squad-run.ts:15-25`, validation `src/squad-plan.ts:244-283`, `Job` `src/squad-types.ts:38-55`). A step takes the job's model, resume and account when the run is made (`src/squad-run.ts:614`), and its effort is applied at `:688`; a second path that builds jobs is at `src/squad-plan.ts:518`.

## Order of expected saving

**[Inference]**: no saving is measured. The order is by how much a run is expected to re-send, on the reasoning in each feature.

| Rank | Feature | Expected saving | Why |
| --- | --- | --- | --- |
| 1 | 2. Filtered test output | Largest per run that runs tests | A test log enters the context once and is re-sent with every later turn of that run (read from the cache after the first turn, so it costs less than new input **[Unverified]**). Per the request it is 890+ test lines. |
| 2 | 3. Spec digest | Large for parallel plans on one spec, none for a single task | A 447-line spec is read by each worker that names it (per the request: two runs). The digest replaces a full read by a short one only if the worker does not read the full spec as well **[Speculation]**. |
| 3 | 4. Preflight and budget | Small on average, bounds the bad case | A step that cannot start costs the time and the setup (worktree) before it fails **[Inference]**; a per-task budget lowers the worst case of a cheap task and does not lower a normal run. |
| 4 | 1. Breakdown and hit rate | None by itself | It shows whether the cache works and measures the other three. It is built first for that reason. |

**Build order:** 1, then 2, 4, 3. Savings are **not measured yet**.

## How to measure (before and after on one fixed task)

One task, fixed, kept in the repository's test fixtures or a branch: a small change whose brief names this spec's sister spec (a document of 400+ lines) in two parallel tasks and whose Implement worker runs `npm test`. Same account, same model and effort, `workerBudgetUsd` raised so no run is cut.

1. Build feature 1 first. Run the task 3 times on `main` (before): record per run `usage` four counts, `costUsd`, wall time, cache hit rate.
2. Turn on one feature at a time (`filterTestOutput`, then `specDigest`), 3 runs each, then both.
3. Report the median and the range of: total tokens, `costUsd`, cache hit rate, and the count and size of tool results over N lines. `describeTool` (`src/squad-worker.ts:613-634`) describes only the call's input (path, pattern, command), so it cannot measure results; the measure needs a counter on the `tool_result` blocks of the stream-json, read next to `streamActivities` in the `line` callback (`:1139-1150`). **[Unverified]** the shape of those blocks; it is read from a real stream when the counter is built. Until then the measure uses the four token counts and `costUsd` only.
4. A saving is claimed only when the ranges do not overlap. With 3 runs of a model that varies, **[Inference]** a small saving will not show; the report says "not distinguishable" when so. Tokens are not cost: cache reads are priced lower **[Unverified]**, so `costUsd` is the figure to read.

## Feature 1: token breakdown and cache hit rate

**Design.**

- A pure module `src/squad-tokens.ts` (no `vscode`), exports `TokenCounts = { input, cacheCreation, cacheRead, output }` (all non-negative integers), `addCounts`, `totalOf`, and `cacheHitRate(counts): number | undefined` = `cacheRead / (input + cacheCreation + cacheRead)`, `undefined` when that denominator is 0. Output tokens are not in it.
- `usedTokens()` becomes `tokenUsage()` and returns `{ usage?: TokenCounts, usedTokens?: number }`; `usedTokens` stays the sum so every reader of it keeps working (`WorkerResult` `src/squad-worker.ts:30-42`). The three call sites (`:761`, `:785`, `:800`) pass `usage` through; `parsePlanOutput` and `parseGateOutput` return it as well.
- Stored per step as `usage?: TokenCounts` beside `tokens` (`src/squad-types.ts:171`); per run as `usage?` plus `usageByAccount?: Record<accountId, TokenCounts>` (`:261`); the gate adds to the run and to the account of the reviewer (`src/squad-run.ts:909-913`); the step update adds `result.usage` at `:808-830` and the account is `worker.id` as at `:816`.
- A Lead turn: the counts are kept on the chat entry that `reply()` builds (`src/squad-chat.ts:617`) as an optional `usage`, and on `LeadSession` (`src/squad-types.ts:405`) as the sum of its turns. A Lead turn is not added to a run (as today; `overview.ts:73-75`) but is shown per account: the overview's account line sums runs' `usageByAccount` plus Lead entries kept in the chat state. **[Unverified]** the chat entry type was not read in full; the exact field is chosen at implementation.
- **A failed attempt is not counted in this change.** When an account hits a usage limit, `chat.work` throws, and the `catch` at `src/squad-run.ts:748-751` hands the step to the next account before `parseWorkerOutput` (`:746`) runs on anything; the loop then repeats (`:664-780`). Only the attempt that ends the step reaches the update that adds `costUsd` and tokens (`:808-830`), so today the cost and tokens of the failed attempts are missing from the step and the run, and `usageByAccount` would count the last worker only. This change keeps that and says so: the step and run `usage` cover the attempt that finished the step, and the view text says "last attempt" when `tookOver` is set (`:770`). Counting the failed attempt would need the `result` event of its stream (`line` callback `src/squad-worker.ts:1139-1141`, which keeps `result` but never returns it when the process fails, `:1151-1153`); **[Unverified]** that a limit failure sends a `result` event with `usage`. Left as open question 4 below.
- Codex: `usage` is not set; the view shows the sum with "no split reported".
- Display. Squad view: the run line and step line add ` · 87% cached` after the tokens (`media/squad-chat.js:490`, `:516`), with the four counts in the title text. MCP: `stepView` and `runView` add `usage: { input, cacheCreation, cacheRead, output, cacheHitRate }` and, for the run, `usageByAccount` (`src/mcp-squad.ts:27-51`, tokens at `:41` and `:46`); `xdev_squad_status` has it through `runView(record, true)`. Overview: each group gets the four counts and `cacheHitRate` (`src/overview.ts:78`, sums at `:160`), `media/overview.js:119-127` adds a "Cache" column, and the page adds one line per account.
- **Old state.** A record without `usage` keeps its `tokens` and shows no split and no rate; nothing is estimated from the sum. A group, run or account that mixes steps with and without counts reports the counts it has and `stepsWithCounts` of `steps`, and shows the rate as "of N of M steps". The rate is not shown when no step has counts. No migration rewrites old files.
- Settings: none.

**Options turned down.**

| Option | Why not |
| --- | --- |
| Replace `tokens` by the four counts | Old state and Codex have only the sum; every reader (`overview.ts:152`, `squad-view` text at `squad-run.ts:1311`) would change at once. |
| Compute the rate from the sum and the cost | Not derivable; the cache price is **[Unverified]** and changes. |
| Count Lead turns into the run | Changes the meaning of the run total and of the overview's `share` (`overview.ts:73-75`, `:169`). |
| A rate over output as well | Output is never cached; it would dilute the rate. |

**Files and symbols.** `src/squad-tokens.ts` (new); `src/squad-worker.ts` (`usedTokens` → `tokenUsage`, `WorkerResult`, the three parsers); `src/squad-types.ts` (step, run, Lead session); `src/squad-run.ts` (`:808-830`, `:909-913`); `src/squad-chat.ts` (`:326-336`), `src/squad-plan.ts` (`recordPlan` `:204-210`); `src/mcp-squad.ts`; `src/overview.ts`; `media/squad-chat.js`; `media/overview.js`; `CHANGELOG.md`.

**Acceptance checks (test first, `npm test`).**
1. `cacheHitRate({input:12, cacheCreation:3000, cacheRead:40000, output:900})` is `40000/43012`; with `input+cacheCreation+cacheRead = 0` it is `undefined`; `totalOf` equals the old `usedTokens` for the same `usage` (extends `test/squad-worker.test.cjs:103-109`).
2. `parseWorkerOutput`, `parsePlanOutput`, `parseGateOutput` return `usage` with four counts, and leave it out for a `usage` of negative or non-numeric values (the existing case at `:109`).
3. A run with two steps that have counts and one that has only `tokens` reports the counts of two, `stepsWithCounts: 2` of 3, and keeps `run.tokens` the same as before (`test/squad-run*.test.cjs`, the file that covers `updateRun`).
4. Takeover (stand-in `chat.work` that throws a usage-limit error once, then returns a result with counts): the step's `usage` and `usageByAccount` hold the counts of the finishing attempt only, under the account that finished it; the failed attempt adds nothing, and the step says `tookOver`. A comment in the test names this as the known gap.
5. `overviewData` groups give counts and `cacheHitRate`; a group without counts gives none (`test/overview.test.cjs`).
6. `runView` and the step view in `xdev_squad_run` and `xdev_squad_status` carry `usage` and `cacheHitRate`, and a record from before has neither key (`test/mcp-squad.test.cjs`).
7. A saved state file written before this change loads and renders with no error.

**Open questions.**
1. Do Lead turns belong in the account totals shown in the overview, given they are not steps?
2. Does `usage` in the stream's result message of a resumed session hold this run's counts only? `usedTokens` is documented as "this run alone" (`src/squad-worker.ts:593-595`); **[Unverified]** against Claude Code for a `--resume` run.
3. Is a cache hit rate per run useful on its own, or only per step, since a worker's first turn is always a creation?
4. Should the failed attempt of a takeover be counted (cost and tokens), by returning the stream's `result` event with the error? It also changes `costUsd`, which has the same gap today.

## Feature 2: filtered test output for workers

**Design: a wrapper command shipped with xDev, `xdev-run`.**

- A worker is told to run an allowed command by its id: `xdev-run t1` for the first entry of its list (for example `npm test`), `xdev-run t2 --grep name` with plain extra arguments; a folder entry (`cd api && python -m uv run pytest`) is one id too, and the wrapper starts it in `api`.
- **The shim.** At the start of a run, next to `system.md` (`src/squad-worker.ts:1126-1133`), xDev writes a small script into the run's temporary folder and puts that folder first on the `PATH` of the worker's environment (`:1130`, `workerEnvironment` `:552`). Two files: an **extensionless** `xdev-run` (a `#!/bin/sh` script with LF line ends, `exec node "<forward-slash path>/xdev-run.cjs" "<rules file>" "$@"`, mode `0700`), because Claude Code runs Bash commands through Git Bash on Windows (the status line page says so for its own commands; **[Unverified]** for the Bash tool) and Git Bash does not find `xdev-run.cmd` by that name; and `xdev-run.cmd` for a PowerShell or cmd run. The shim passes the path of the run's private rules file. A per-run shim is used so that no global install changes.
- **The rules file** (mode `0600`, in the same folder) holds the id-to-command table (`t1`…, from `settings.allowedCommands`, as `workerTools` gets them `:456-459`), the log folder, and the limits. The wrapper reads the file named in the shim, never an environment variable the worker could set in front of the command (**[Unverified]** whether a leading `NAME=value` still matches the Bash rule in Claude Code). The worker cannot edit the file: it is outside its working directory, and the Edit rule is `Edit(./**)` (`:229`). **[Inference]**, as Bash commands of the allowed programs could still write there.
- **The rule.** `workerTools` adds `Bash(xdev-run:*)` internally for the roles that edit files, the way `codegraphRead` rules are added (`:233`, `:250`); it is not an entry of the user's setting, so `commandProblem` is untouched (`:359-387`) and the user's list stays the single place that says what may run.
- **Safety model kept: the safety does not rest on how the worker's shell treats the arguments.** The worker's own bash reads the whole command line first and expands `;`, `&&`, `|`, `$(…)` and backticks before `xdev-run` starts, and `Bash(xdev-run:*)` lets Claude Code pass any arguments to it. So `xdev-run` must be safe for any argument list it receives, and it is, by taking no free command:
  - **A command id, not a command.** The first argument is an id from the run's rules file: `t1`, `t2`, … in the order of the allowed list (`settings.allowedCommands`, `workerTools` input `src/squad-worker.ts:456-459`), each id naming one whole entry as written (`npm test`, `cd api && python -m uv run pytest`; the folder part goes to the `cwd` of the child, `splitCommand` `:399-402`). The prompt lists the ids (`test_runner: { t1: "npm test" }`). An entry `*` has no id: with `*` the worker may run anything through plain `Bash` anyway (`:256`), and the wrapper is not offered.
  - **Extra arguments** after the id (a test name, `--grep x`) must each match the character class that `commandProblem` allows in a command (`plainCommand`, `:346`: letters, digits, `. / @ : + = -`, and one space between words is not an argument character, so each argument has none). An argument with any other character (`; & | $ ( ) \` < > " ' \` or a space, backslash, newline) makes the wrapper print the reason, start nothing, and exit 2. A leading `-` is allowed only because the allowed entries themselves have flags; it is a literal argument for the child.
  - **No shell inside.** The child is started with `spawn(program, args)` and no shell. On Windows a `.cmd` install goes through `launch()` (`:491-504`), which refuses `% & | < > ^` and line breaks as well.
  - **What this does and does not give.** `xdev-run` adds no command the setting did not allow: the program is always the one of an allowed entry, and its arguments are plain. It does not control what else the worker's shell runs in the same line (`xdev-run t1; rm -rf x`): that second part is checked by Claude Code under the same Bash rules as without the wrapper (Claude Code checks each part of a chained command, comment `:254-255`; **[Unverified]** for `;`, `|` and `$(…)` parts and for a leading `NAME=value`). The claim is limited to this: the wrapper cannot be used to run a program that is not in the list, whatever arguments it is given.
  - A refused id or argument prints the same advice as a denial (`src/squad-prompts.ts:79`) and exits 126 (not allowed) or 2 (bad argument).
  - **[Inference]** for an allowed entry that itself takes a program as an argument (`npm run`, `node`, `python -m`, `git`): those already let a worker run what the repository's scripts hold, with or without the wrapper (the comment at `:326-327` says the same of allowed programs); the wrapper does not change that.
- **What it prints.** After the command ends: one line `xdev-run: <command> exit <code> in <duration>`; then counts when a parser knows the runner (passed, failed, skipped); then the failure blocks; then `Full log: <path> (<lines> lines)`. When the exit code is 0 and the output is under 30 lines it prints the output as it is. Parsers: `node --test` (this repository's runner; `npm test` runs `node --test` over `test/*.test.cjs`, per `CLAUDE.md`), vitest, pytest. **Fallback, always**: when no parser matches or a parser finds no summary, print the last 60 lines and the log path; when the exit code is not 0 and the parser finds no failure block, print the last 80 lines. The filter never prints less than the exit code, and a failing command never prints "ok".
- **The log.** Combined output, in `<run folder>/logs/xdev-run-<n>.log`. The folder is given to the worker as a read-only `--add-dir` so its Read tool can open the log. **Order:** `workerArguments` builds `--add-dir` from `request.readDirs` before `runWorker` has made its temporary folder (`:473` against `:1126`), so the log folder cannot be a `readDirs` entry that the caller knows. `WorkerFiles` (`:435-438`) gets a `logs` path; `runWorker` does, in this order: make the folder (`:1126`), make `logs/`, write the rules file and the shims, then call `workerArguments(request, files)`, which adds `--add-dir files.logs` and the `readOnlyRules` for it (`:329-332`) next to the `readDirs`. The `cd` rule of `readOnlyRules` is part of that, so the worker cannot `cd` into the log folder; it is outside the worktree, so `git status` stays clean. It is removed with the run folder (`:1153`). Log size cap: 20 MB, then the tail is kept and the line says so.
- **How a worker is told.** `allowed_commands` in the prompt gets a sibling `test_runner: { how: "Run a listed command as xdev-run <id> to get only the failures and a summary; the full log path is printed.", ids: { t1: "npm test" } }` and the system text one sentence the same (`src/squad-run.ts:700-714`). The preflight finding `command-not-allowed` reads `xdev-run t1` in a brief as the command of id `t1`, which is allowed by definition; `xdev-run` with anything else is read as a command that is not (`src/squad-preflight.ts:262-275`).
- **Setting.** `xdevAi.squad.filterTestOutput` — boolean, default `false` until measured, scope window (default). When false none of the above is added.

**Options turned down.**

| Option | Why not |
| --- | --- |
| Tell workers in the brief to pipe (`npm test \| tail -50`, `\| grep`) | `commandProblem` refuses pipes in the allowed list (`:380`); Claude Code checks each part of a pipe (`:254-255`), so `tail` and `grep` would have to be allowed, which widens the list for every command. A pipe also returns the last command's exit code unless `pipefail` is set **[Inference]**, so a failing run can look like success. Nothing is saved for a log the worker must re-run to see in full. |
| A Claude Code hook (a `PostToolUse` or `PreToolUse` hook passed with `--settings`) | Workers get no `--settings` today (`:462-480`). **[Unverified]**: whether a hook can replace a Bash tool's result before the model sees it, or rewrite the command while keeping the permission check on the original. I read no source for either. If both are true, a hook that calls the same wrapper would work without telling the worker, and this is the first thing to revisit; it is not built until confirmed against the Claude Code documentation. |
| An `xdev-run` entry in `workerAllowedCommands` | The entry would have to hold the extension's install path, which holds backslashes and spaces that `commandProblem` refuses (`:383-385`). An internal rule avoids it. |
| A quiet script in each repository (`npm run test:quiet`) | Needs no xDev code and works today by adding it to the allowed list; it stays the advice for a repository whose runner has a good quiet mode. It gives no log file, and a runner with no quiet mode gets nothing. Not an alternative to the feature; documented as a tip. |
| Reporter flags added by xDev to the user's command (`--test-reporter=dot`) | Changes a command the user allowed; the flag differs per runner and version. |
| Writing the log into the worktree | Shows in `git status`; the worker could commit it. |

**Files and symbols.** `media/xdev-run.cjs` (new; no `vscode`), `src/xdev-run.ts` (new, pure: `parseNodeTest`, `parseVitest`, `parsePytest`, `filterOutput`, `commandTable`, `argumentProblem`); `src/squad-worker.ts` (`workerTools` internal rule, `runWorker` shim and log folder, `WorkerSettings.filterOutput`), `src/squad-settings.ts` (`workerSettings` `:212-233`), `src/squad-run.ts` (`:700-714`), `src/squad-prompts.ts`, `src/squad-preflight.ts` (`:262-275`), `package.json`, `CHANGELOG.md`.

**Acceptance checks.**
1. `filterOutput` on a captured `node --test` run with 3 failures out of 890 prints the 3 failure blocks, the counts and the log path, and fewer than 5% of the input lines (fixture in `test/fixtures/`).
2. The same on an all-pass run prints one summary and no test lines; on a run with a non-zero exit code and unparsable output it prints the last 80 lines; it never prints a line that says passed when the exit code is not 0.
3. `commandTable(['npm test', { cwd: 'api', command: 'uv run pytest' }])` gives `t1` → `npm test` and `t2` → `cd api && uv run pytest` split into folder and command; with `*` in the list it gives no ids. `argumentProblem` is empty for `--grep`, `a/b.test.cjs`, `x=1:2`, and names the character for `;`, `&`, `|`, `$`, `(`, `` ` ``, `<`, `>`, a quote, a backslash, a space and a newline.
4. Safety, with the real shim run by `bash -c` and a stand-in program that records its start and arguments (test-first, `npm test`): an unknown id exits 126 and starts nothing; the id `npm test` or `rm` (a command, not an id) exits 126; each of these arguments after `t1` exits 2 and starts nothing and creates no file `INJECTED`: `;`, `; touch INJECTED`, `&&`, `&& touch INJECTED`, `|`, `| tee INJECTED`, `$(touch INJECTED)`, `` `touch INJECTED` ``, `>INJECTED`, a quote, a backslash, a space, a newline, passed quoted so that the shell hands them over as one argument. Unquoted, `xdev-run t1 $(echo ok)` reaches the stand-in with the argument `ok` only (the shell expanded it), and the test states that this is the shell's work, not the wrapper's. `t1 foo-bar=1:2/3.txt` passes the argument as it is. With the list `*` no id exists and the wrapper refuses.
5. `workerTools('Implement', 'work', ['npm test'])` includes `Bash(xdev-run:*)` only when the setting is on, and `Review` (read-only) never gets it (`:252`).
6. `workerArguments(request, files)` with `files.logs` set adds `--add-dir <logs>` and the read-only rules for it, after the `readDirs`; with the setting off, `files.logs` is unset and nothing is added. A test of `runWorker` with a stand-in `spawn` checks the order: the `logs` folder exists, the rules file and both shims are written, and only then the arguments are built (the stand-in records the file system state when it is called). The extensionless shim has a `#!/bin/sh` first line and no `\r`.
7. The brief check: a brief with `` `xdev-run t1` `` and a non-empty allowed list gives no `command-not-allowed` finding; `` `xdev-run npm test` `` gives one (`test/squad-preflight.test.cjs`).
8. On Windows (skipped elsewhere): `xdev-run t1` for `npm test` goes through `launch()`, and a `%` in an argument is refused (it is refused by `argumentProblem` already; `launch()` is the second layer).
9. The temporary folder, shim and log are removed after a run, also when it fails.

**Open questions.**
1. May a worker read a folder given with `--add-dir` that is outside the worktree for a run whose role also edits? The existing `readDirs` path does so for the knowledge repository (`src/squad-run.ts:1000`); the Implement case is **[Unverified]** here.
2. Which runners deserve a parser in the first change: this repository's `node --test`, vitest and pytest are proposed; the user's repositories may use others, which get the fallback.
3. Should the default become `true` after the measure, and should a worker that ignores the advice be warned?
4. Does the Claude Code hook route exist as described? Someone with the documentation should confirm before the wrapper is built; if yes, the wrapper stays and the hook only saves telling the worker.

## Feature 3: spec digest shared with workers

**Design.**

- **When.** At the approval of a plan (`squad.approve`; the preparation of runs), Squad looks at the briefs. A spec is a file path in a brief that ends `.md`, exists in the checkout, and has at least `xdevAi.squad.specDigestMinLines` lines (default 120). A digest is made when **two or more tasks** name the same file. A single task gets none: it would read the spec once anyway.
- **Who writes it.** Squad, deterministically, with no model call (`digestSpec(text, maxChars)` in a pure `src/spec-digest.ts`): the title; every section whose heading matches `goal|non-goal|acceptance|open question|files and symbols|design` kept in full up to a per-section share of the cap; every other section reduced to its heading and its first paragraph; sections that did not fit are listed as `Cut: <headings>`. It follows the section order the repository's own spec template has (`docs/sdlc-standard.md:38-45`). A Lead-written digest sent with `xdev_squad_submit_plan` is an extension left for later (open question 1): Lead has read the spec already, but a Lead-written digest costs output tokens and has to be trusted.
- **Where it is stored.** Once per plan as an artifact `Digest: <spec path> (<plan id, 8 characters>)` (kind markdown, description `source: <path> @ <sha256 first 12>`) through `SquadArtifacts.save` (`src/squad-artifacts.ts:116`). The plan id in the name keeps two plans that name the same spec from replacing each other's digest (a save under the same name replaces the artifact and raises `version`, `:126`, `:132`, which a second plan would do to the first plan's); a changed spec inside one plan makes a new `version` of its own artifact. The artifact is visible to people and to MCP (`xdev_artifact_*`).
- **The `run` field.** Runs do not exist when the plan is approved, and the digest is made first (it is needed by the first step), so the artifact is saved without `run`. When the runs of the plan have been made (the end of `approve`), Squad saves it again with `run` set to the run's id if the plan made exactly one run; with several parallel runs it stays unset, since one artifact cannot name several runs (`:28`). A second save raises `version`; accepted.
- **The artifact is best effort; the prompt is the source.** A project keeps at most 100 artifacts, and a save under a new name beyond that throws (`:11`, `:127`). `approve` catches that and the digest goes into the prompts anyway; no plan is refused for a digest artifact. At most 4 digest artifacts per plan (eight tasks, two per spec), and at most 12 in all: the oldest digest artifacts of finished plans are removed first when a new one would pass 12. Its text says "digest" and the count in the preflight `note` is not changed.
- **How it reaches a worker.** In the prompt, inline: a field `spec_digest: [{ spec, digest, sha, full_spec: <path> }]` next to `artifacts` (`src/squad-run.ts:707-713`), and one sentence in the system text: the digest is a summary, the full file is the authority, read the section it lists under `Cut:` when needed. Inline is chosen over a pointer to the artifact file because **[Unverified]** a worker can open an artifact file outside its working directory (above), while the spec path is inside its worktree.
- **Do not crowd the artifact list.** `SquadArtifacts.context` returns the 20 newest and the digests would push real documents out of it (`:177-182`), and they count in the limit of 100 (`:11`). `context()` skips names that start with `Digest: `. **A user's artifact must not vanish from the list that way**, so the prefix `Digest: ` is reserved: `SquadArtifacts.save` refuses it from every caller except the digest code (a flag in the call that only `approve` passes), so `xdev_artifact_save`, a worker's report (`saveAll`, `:155-165`) and a synced copy (`quiet`) cannot create one. A user artifact already named `Digest: …` before this change is not renamed; the filter hides only artifacts whose `author` is the fixed `Squad digest` as well, so it stays listed. A plan's digests are removed when its last run is finished or discarded, and only its own (the plan id is in the name).
- **Size cap.** `xdevAi.squad.specDigestMaxChars`: integer, default 3,000, minimum 500, maximum 20,000. The total of all digests in one prompt is at most twice that. A spec smaller than the cap is not digested.
- **Staleness.** The digest stores the SHA-256 of the spec text it came from. At the start of every step Squad hashes the spec in **that step's worktree** (`tree.path` + the path, `src/squad-run.ts:666-690`) and compares: equal, the digest is used; different (an earlier step edited the spec, or the base branch moved), the digest is made again from the worktree file, saved as a new version, and used; file missing, no digest and the pointer only. A step with `resume` (`src/squad-run.ts:720`) gets no digest again (the session has it). Cost of the check: one file read and one hash per step.
- **Settings.** `xdevAi.squad.specDigest` — boolean, default `true` (it changes the prompt only when two tasks name one long spec), scope window. `xdevAi.squad.specDigestMinLines` — integer, default 120, minimum 20. `xdevAi.squad.specDigestMaxChars` as above.

**Options turned down.**

| Option | Why not |
| --- | --- |
| Lead writes the digest by default | An extra model turn per plan, and its accuracy is not checkable. Kept as an option (open question 1). |
| The first worker writes it and the others read it | Serial: parallel workers start together (`src/mcp-squad-run.ts:70`), and the digest would depend on one worker's reading. |
| One digest per task at its own start | The same work repeated by each task, and the digests can differ. |
| Digest every spec named by one task | One reader saves nothing. |
| A pointer only (the artifact `file`) | Relies on the unverified read of a file outside the worktree. |
| A new store outside the artifacts | A second lock and index for the same kind of file (`:189-224`); the artifact store is reused, with the `Digest: ` filter, the reserved prefix and the plan id in the name as the changes. |

**Files and symbols.** `src/spec-digest.ts` (new, pure: `specsNamedIn`, `digestSpec`, `digestHash`); `src/squad-plan.ts` (approval: find shared specs, save digests); `src/squad-run.ts` (`:666`, `:707-714`: staleness check, `spec_digest` field); `src/squad-prompts.ts` (one sentence); `src/squad-artifacts.ts` (`context` filter, removal helper); `src/squad-settings.ts`; `package.json`; `CHANGELOG.md`.

**Acceptance checks.**
1. `specsNamedIn` finds `docs/specs/x.md` in two briefs, ignores a path in a code fence that is a different file, ignores a path that does not exist, and returns nothing for one task.
2. `digestSpec` on a fixture of 447 lines returns at most `maxChars` characters, keeps `Goal`, `Acceptance checks` and `Open questions` whole, lists the cut headings, and is the same for the same input.
3. With two tasks naming one spec and `specDigest` true, the prompt of each step has `spec_digest` with the path and the 12-character hash; with the setting false or one task it has none (`test/squad-run*.test.cjs`).
4. Staleness: change the spec in the worktree before step 2 and the digest of step 2 has the new hash and the artifact's `version` is 2; delete the spec and the prompt has no digest; the hash is not recomputed for a resumed step.
5. Artifacts (`test/squad-artifacts.test.cjs`): `context()` does not list a digest artifact (author `Squad digest`) and does list a user artifact named `Digest: x` saved earlier by another author; `save` refuses the name prefix `Digest: ` from `xdev_artifact_save`, from `saveAll` and with `quiet`, and accepts it from the digest call; two plans naming one spec get two artifacts with different names and one does not raise the other's `version`; with 100 artifacts present `approve` still succeeds and the prompts carry `spec_digest`; a plan's removal deletes only its own digests; the 12-digest limit removes the oldest digest of a finished plan and no other artifact. After the runs exist, a plan with one run has the artifact's `run` set, a plan with two runs has none.
6. Totals: four 3,000-character digests in one prompt are cut to the 6,000 total.
7. The settings are declared with the defaults, minimum and maximum above.

**Open questions.**
1. Should Lead be able to hand a digest in `xdev_squad_submit_plan` (a field `digests`), replacing the deterministic one?
2. Does a worker that has the digest still read the whole spec? Only the measure (feature 1 plus the Read count) tells; if so the digest saves nothing and the sentence in the system text needs another wording.
3. A spec that does not follow the repository's template has no matching headings; the digest then is the title and the first paragraphs. Accept, or fall back to no digest?
4. Is the threshold of two tasks right, or should the Implement and Review of one task count?

## Feature 4: account preflight and a budget per task

### 4a. Preflight finding `account` (level stop)

**Design.**

- A new code `account` in `PreflightCode` (`src/squad-preflight.ts:13`, name at `:91-95`: "Account cannot start"). `PreflightInput` gets `accounts?: Readonly<Record<string, AccountFact>>` where `AccountFact = { state: 'ok' | 'signed-out' | 'org-disabled' | 'unknown' }`: **a state and nothing else, no text from the CLI**. `preflight()` stays pure: for each task with an `account` whose fact is `signed-out` or `org-disabled` it adds `{ level: 'stop', code: 'account', task, text }`, one per account (listing the task numbers). **The text is a fixed sentence per kind**, built from the account's name and the kind only: `org-disabled` → "The organization of account X has turned off Claude Code for it, so a task on X cannot start. Give the task another account, or disable X."; `signed-out` → "Account X is signed out. Sign in again, or give the task another account."; `unknown` → "Account X could not be checked." The CLI's own output is classified and then dropped; it is not stored, shown, logged, or put in a finding, because it can hold text from the environment it ran in. `unknown` adds nothing for a recognised-nothing failure or a timeout (a `note`: "could not check").
- **How the fact is gathered** (host, not `preflight`): `host.accountFacts?(profiles, signal)` called from `checkJobs` in the same `Promise.all` as the other facts (`src/squad-plan.ts:122`), for the **distinct** accounts of the Claude Code tasks, concurrently. Two stages per account:
  1. **Status** (free): `claude auth status` as `readAccountUsage` runs it (`src/account-usage.ts:217`), 8 s. `loggedIn === false` gives `signed-out`.
  2. **Call** (spends a little; only with `accountCheck: "call"`): one headless call of the same account, in an empty temporary folder, with the smallest settings Squad's own arguments allow: `-p`, `--output-format json`, `--model haiku`, `--max-budget-usd 0.02`, `--no-session-persistence`, a one-word prompt, the tool list reduced to the minimum (the exact flag for none is **[Unverified]**: `--tools` is used with a list at `src/squad-worker.ts:466`), a **minimal environment** (below), timeout 20 s. A result with `is_error`, or a non-zero exit, is classified by its text: "organization has disabled" → `org-disabled`; not logged in or an expired session → `signed-out`; `limitReached(text)` (`:62`) → `ok` (the account can start; the pool takes it elsewhere; a usage warning already exists in the account's own readings); anything else → `unknown`. Only a recognised class is a `stop`: **an unrecognised failure never blocks a plan**, as `checkJobs` already promises (`:101-103`). The exact wording of the "not logged in" text is **[Unverified]** and is read from a real failing account when built.
  - **Cost and time: not measured.** One call to the smallest model with a tiny prompt: expected seconds and a small number of tokens **[Speculation]**; Claude Code's own system prompt is part of the input **[Unverified]**. The measure is: build feature 1, run the call 5 times on one account, record `usage`, `costUsd` and wall time, and put the figures in the PR. The budget flag bounds a run's cost at the 0.02 given, **[Unverified]** that Claude Code stops at it for a call this small.
  - **Cache.** A good result is kept 10 minutes per account id and revision, a bad one 1 minute, so a second approval or a re-read of the plan does not spend again. Kept in memory only.
- **Where it runs.** On plan check (`checkJobs`): both stages. On the workspace check without a plan (`checkSetup`, `:140-154`): stage 1 only for the accounts of the seats, or of the pool candidates (`poolProfiles`), since that view can be refreshed often and the call spends tokens.
- The call runs inside the 20 s wait of `submit_plan` (`src/mcp-squad-run.ts:36`); a slower probe leaves the check "running", as for the shell probe.
- **The probe's environment.** A worker's environment is `process.env` plus `settings.env` (the project's `.env` values and the service variables) (`src/squad-worker.ts:1130`; `workerEnv` `src/squad-settings.ts:239-244`), and holds secrets. The probe gets none of that. A new pure `probeEnvironment(profile, base)` builds it from nothing: the account's own variables from `terminalProfileEnv(profile)` (its config directory, which is what sign-in needs), `PATH`, `HOME` and `USERPROFILE`, and on Windows `SystemRoot`, `ComSpec`, `TEMP` and `TMP` (**[Inference]**: needed for a process to start there; checked when built). Nothing else is copied; in particular never `settings.env`, the values read from `workerEnvFiles`, a variable of the service the run started, or the rest of `process.env`. Stage 1 runs `claude auth status` with `process.env` plus the profile's variables, as `readAccountUsage` does today (`src/account-usage.ts:210-216`), which has no `settings.env` either; it moves to `probeEnvironment` too, so both stages share the one list.
- **Setting.** `xdevAi.squad.accountCheck` — `"off" | "status" | "call"`, **default `"status"`** (no model call, free) until the cost and time of the call are measured, as `filterTestOutput` stays off until measured; scope window. `"call"` adds stage 2 and is opt-in; `"off"` adds no fact. **[Unverified]** that stage 1 alone catches an organization that disabled access: if the measure says it does not, the default is reconsidered with the figures (open question 1).

**Options turned down.**

| Option | Why not |
| --- | --- |
| Only `claude auth status` | Free and fast, but **[Unverified]** that it shows an organization that disabled access: it reads `loggedIn` and `subscriptionType` (`src/account-usage.ts:220-228`). It is stage 1 and the default; the call is the opt-in second stage until its cost is measured. |
| The worker's environment for the probe | Carries the project's `.env` values and service variables; a CLI failure text can echo environment. A minimal environment and fixed finding texts are used instead. |
| Clip the CLI's text into the finding | Clipping does not remove a secret that sits in the first characters. |
| Probe by starting the real step early | Creates a worktree and spends a real step; the failure should come before the approval. |
| Check every account in the pool | Spends on accounts the plan does not use. |
| Block on any failure of the call | A network error or a new wording would stop plans that would run. |
| Read the failure text at step start and take over | Not a preflight; also the usage-limit pattern has no such wording (`:53-59`). Worth doing as well: add the text to a "cannot start" pattern so that a pool takes another account (open question 3). |

### 4b. A budget per task

**Design.**

- `xdev_squad_submit_plan` task schema gets `budgetUsd` (number, minimum 0.05, maximum the cap; `src/mcp-squad-run.ts:15-25`). `submitPlan` validates it per task as for `model` and `effort` (`src/squad-plan.ts:272-282`, `jobs.push` at `:283`, and the second path at `:518`): not a number, below the minimum, or above the cap gives an error that names the task and the cap; an account that is not Claude Code (a Codex account reports no cost, `src/squad-codex.ts:269`; an API profile) gives an error as `model` does.
- `Job.budgetUsd?: number` (`src/squad-types.ts:38-55`), copied to the step like `model` and `effort`, and used where the step's settings are made (`src/squad-run.ts:688`; the job-to-step copy at `:614`): `budgetUsd` = the task's, else `workerBudgetUsd`. It reaches `--max-budget-usd` unchanged (`src/squad-worker.ts:83`, `:475`). A global value of 0 (cap off, `:475`) with a task budget given: the task's value applies.
- **The cap** is a new setting `xdevAi.squad.taskBudgetMaxUsd`: number, default 5, minimum 0.05, maximum 50, scope **application**, so a project file cannot raise what a lead may spend (the same reason as `xdevAi.gitBashHolder`, `package.json:820-823`). The hard 50 stays in `workerSettings` (`src/squad-settings.ts:226`). **How it relates to `workerBudgetUsd`:** the cap limits a per-task value only. A task's `budgetUsd` **replaces** the global one for that task (it is not added, not a share), and must be at most `taskBudgetMaxUsd`; a task without one gets `workerBudgetUsd` as today, whatever the cap is (a global of 8 with a cap of 5 stays 8 for tasks that ask for nothing; the cap does not lower it). A task may ask for more than the global value (global 1, task 3, cap 5 gives 3) or less. With the global at 0 (no cap, `:475`) a task value still applies, so a task can be stricter than the global.
- **Per attempt, not per task.** `--max-budget-usd` is given to each CLI run (`:475`), so a step with retries or a takeover can spend more than one budget **[Inference]**; the budget is stated as "per attempt" in the plan and the tool text. A total over attempts is open question 4.
- **Shown.** In the plan view of MCP (`planView`, `src/mcp-squad.ts:92`) and in the plan card of the Squad view (`media/squad-chat.js`): per task `budgetUsd` (or "default $1.00"); in the preflight, a `note` finding `budget`: "Task 2 may spend up to $3.00 per attempt; the plan up to $N in all" (sum over Claude Code tasks of the effective budget). No `stop` for a budget.
- Lead's own plans (`planSchema`, `src/squad-worker.ts:189-211`) get no budget field in this change.

**Options turned down.**

| Option | Why not |
| --- | --- |
| Silently clamp a budget above the cap | The lead would believe it had more room; an error teaches it. |
| A budget as a share of the global one | Harder to read than dollars. |
| Raise `workerBudgetUsd` instead | One value for every task is the problem. |
| A hard stop at the plan's total | The CLI has no such flag **[Unverified]**; Squad would have to sum costs between steps. |

**Files and symbols.** `src/squad-preflight.ts` (`PreflightCode`, `AccountFact`, `PreflightInput`, `preflight`, `names`); `src/squad-plan.ts` (`checkJobs`, `checkSetup`, `submitPlan`); `src/squad-host.ts` (the host's `accountFacts`) and its implementation in the extension; `src/account-usage.ts` (stage 1 reused; a `probeAccount`); `src/squad-worker.ts` (a pure `classifyStartFailure`); `src/squad-types.ts` (`Job`, step); `src/squad-run.ts` (`:614`, `:688`); `src/squad-settings.ts` (`workerSettings` `:216`); `src/mcp-squad-run.ts` (schema and tool text); `src/mcp-squad.ts` (`planView`); `media/squad-chat.js`; `package.json` (`accountCheck`, `taskBudgetMaxUsd`); `CHANGELOG.md`.

**Acceptance checks.**
1. `preflight({ tasks: [{ role:'Implement', account:'a', task:1 }, …], accounts: { a: { state:'org-disabled' } } })` gives one `stop` finding with code `account` that names the account and task 1; `signed-out` the same; `ok` and `unknown` give no `stop`; two tasks on one account give one finding listing both (`test/squad-preflight.test.cjs`).
2. `classifyStartFailure('Your organization has disabled Claude subscription access for Claude Code')` is `org-disabled`; a usage-limit text is `ok`; an empty or unknown text is `unknown`; a timeout is `unknown`.
3. `checkJobs` with a host whose `accountFacts` returns `org-disabled` for one account returns the `stop`; with a host that throws or has no `accountFacts` it returns the other findings and no `stop` (`test/squad-preflight-chat.test.cjs`).
4. Two tasks on one account call the probe once; a second `checkJobs` within 10 minutes calls it zero times; the default setting is `"status"` and calls stage 1 only; `"call"` calls both; `"off"` calls nothing.
4a. **Secrets (test-first).** With `settings.env = { API_SECRET: 's3cr3t-value' }`, a project `.env` value and a service variable in the host's settings, and a stand-in CLI that prints its whole environment and its arguments into its error text and fails: (i) the environment the stand-in receives holds the account's config directory variable, `PATH` and `HOME`/`USERPROFILE` and none of the other keys, not `API_SECRET`, not an unrelated `process.env` key set by the test; (ii) the `AccountFact`, every finding of `preflight`, the preflight view of MCP, and the text the host logs contain neither `s3cr3t-value` nor any fragment of the CLI's output; (iii) the finding text for each state is the fixed sentence of its kind, compared as a whole; (iv) the same with the secret placed in the first characters of the CLI output.
5. `checkSetup` calls stage 1 only (a stand-in host records the calls).
6. `submitPlan` accepts `budgetUsd: 2`; refuses 0.01, `"x"`, 6 with the cap 5 (message names the cap), and any budget on a Codex or API account; the job keeps it (`test/mcp-squad.test.cjs`, `test/squad-plan*.test.cjs`).
7. The step's `WorkerSettings.budgetUsd` is the task's value when given and `workerBudgetUsd` when not (global 8, cap 5, no task value: 8; global 1, task 3, cap 5: 3; global 0, task 2: 2; task 6 with cap 5: refused at submit); `workerArguments` passes it as `--max-budget-usd` (`test/squad-worker.test.cjs`).
8. The plan view and the preflight `budget` note show the per-task value and the sum; a plan saved before this change loads with no budget on its jobs.
9. **Manual** (not part of `npm test`), once, in the PR: an account of an organization that disabled access shows the `stop` at approval; cost and wall time of the call from 5 runs (from feature 1's counts).

**Open questions.**
1. Once the call's cost and time are measured, should the default become `"call"`? Until then `"status"` is the default and may miss the failure that started this (**[Unverified]**).
2. Is the 10-minute cache right? An account that the organization disables stays disabled; a sign-in fixes a signed-out one at once, and the cache of a bad result is 1 minute for this reason.
3. Should the same text also make a running step fall over to another pool account, as a usage limit does (`:53-59`)?
4. Should the budget be a total for the task over its attempts?
5. Should the cap be per role?

## Comparison with other tools

**[Unverified]** for every line in this section: no source was read here (no website, no documentation, no code of these tools), and the repository does not document them.

| Tool or technique | What it is said to do (my knowledge, not checked) | Relation to the four |
| --- | --- | --- |
| Conductor | Runs several Claude Code sessions in separate worktrees. **[Unverified]** | Squad does the same (`src/squad-worktree.ts`); nothing known on token savings. |
| Claude Squad | Runs several AI terminal sessions, each in its own worktree. **[Unverified]** | As above. |
| claude-swap | Switches between Claude Code accounts. **[Unverified]** | Compare with the account pool and the preflight of account state (feature 4a). |
| Tool-output trimming | Cutting long tool results before the model reads them. **[Unverified]** that a given tool does it; the user's global `CLAUDE.md` imports an `RTK.md` that was **not read** here. | The idea of feature 2, done by a wrapper. |
| Repo map | A compact map of symbols given as context. **[Unverified]** | Squad has CodeGraph for workers (`src/squad-worker.ts:88-89`, `:233`), not changed here. |
| Prompt caching | Claude Code reuses a stable prompt prefix. **[Unverified]** from documentation; the fields are visible in `usage` (`src/squad-worker.ts:598`). | Feature 1 shows the rate. Whether Squad's per-run text changes the prefix and lowers it (for example repository names and role in the system text, `src/squad-run.ts:714`) is **[Speculation]** until the rate is seen. |

## Rollout

One branch per feature, each with its spec acceptance checks first, each its own `CHANGELOG.md` line under Unreleased. Feature 1 first, since the measure needs it. `filterTestOutput` ships off, `accountCheck` ships as `"status"` (the call is opt-in), `specDigest` ships on; the defaults are revisited after the measure. Checks marked **Manual** need a real account or a real Claude Code session and are not run by `npm test`.

## Files changed by this document

Only `docs/specs/2026-12-12-squad-token-savings-design.md`. No code and no setting is changed yet.

## Open questions for the reviewer

1. Order and build order: is rank 2 then 3 for the first change right, or should feature 4a (the failure the reviewer saw) go before feature 3?
2. Defaults: `filterTestOutput` off, `specDigest` on, `accountCheck` `"status"`. Accept? (If stage 1 does not catch an organization that disabled access, the failure that started feature 4 stays uncaught until `"call"` is chosen.)
3. The cap `taskBudgetMaxUsd` is application scope (a project file cannot raise it). Accept the cost: a team cannot set it per project.
4. May the PR for feature 4a spend about five small calls on a real account to report the cost and time?
5. Is a claim of saving to be reported only from the measure above, or also from a unit-level count of lines saved (feature 2's fixture)?
