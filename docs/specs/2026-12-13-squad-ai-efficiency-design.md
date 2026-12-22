# Squad AI efficiency design

Status: **A1 to A3, B1, B2, C1, D1 and D2 were built in 0.41.0 and D3 (phase 1) in 0.42.0; C2 is not built. No saving or quality gain is measured yet.** The reviewer's approval is not recorded here. The reviewer asked for research on how to get more from the AI in xDev (tokens, memory, quality per dollar), chose four groups from it (A to D, ten features), and asked for one design. This document is that design.

Read from: branch `xdev/squad/52297286` at `28950b6`. A claim about current behaviour cites `file:line` and was read in that file. **[Unverified]** marks something not read or not measured here; **[Inference]** is a conclusion drawn from what was read; **[Speculation]** is a guess. I had no network tool in this run: every statement about Claude Code flags, Claude Code's own prompt, billing, caches, `https://code.claude.com/docs/...`, arXiv 2506.14852 and Devin is from the request or from memory, and is **[Unverified]**.

Companion: `docs/specs/2026-12-12-squad-token-savings-design.md` (the "token spec"). Its four features are not repeated: **TS-1** is its token breakdown and cache hit rate, **TS-2** the filtered test output (`xdev-run`), **TS-3** the spec digest, **TS-4** the account preflight and the budget per task. TS-1's counts are the measure for everything here.

## Problem

A Squad step is paid for in three more places the extension controls, beyond what the token spec covers:

1. **Work that is judged late.** A worker's change is checked by the extension's own commands only when a person asks (`src/squad-run.ts:132`), and the paid AI review runs without them (`:878-939`). A change that fails its tests can reach a review that costs tokens to say so.
2. **Work that is thrown away.** When the account of a step runs out of usage the step starts again with a new session (`:769`, `:720`); when a worker times out, reaches its budget or crashes, its session id is lost (`src/squad-worker.ts:758`, `:1140`) and the step is run from zero.
3. **Context that is not chosen.** The appended system text differs per step (`src/squad-run.ts:714`), every worker gets the newest memory notes whatever the task (`src/squad-memory.ts:42-52`), and CodeGraph helps only where someone built its index (`src/squad-codegraph.ts:18`).

## Goal

1. **A.** The verify commands run after Implement and Tests and before the AI review; on failure the worker's own session gets only the failures and the paid review is skipped; the loop is bounded. A retry may raise effort, then model, by a configured ladder. The AI review has its own model and effort.
2. **B.** An account that takes a step over, and a worker that stopped for time, budget or a crash, continue from what was done: a resumed session where it can be resumed, else a handoff built from what Squad saw. Never a silent start from zero.
3. **C.** The text that goes into the system prompt is the same for every worker of one role and provider; per-step text moves into the user prompt. An optional advisor model per role, off by default.
4. **D.** Memory notes are chosen by relevance to the task; CodeGraph's index is built and refreshed by xDev, with the cost stated and a stop; a delivered plan can be saved as a template that Lead finds and adapts.

For every feature: expected effect (labelled, not measured), effort S (a day or less) / M (a few days) / L (a week or more) **[Speculation]** on size, and a place in the build order.

## Non-goals

- Changing what Claude Code puts in its own prompt, or its caching: read only from its output (`usage`, `src/squad-worker.ts:596-601`).
- The token spec's four features; they are referenced where they overlap.
- Codex workers beyond what is stated: Codex has no session copy, no `--effort` ladder beyond `low`/`medium`/`high` (`package.json:1196`), no cost (`src/squad-codex.ts`, per the token spec). Each feature says what it does for Codex, or "none".
- Lead's own turns (they have their own session handling, `src/squad-chat.ts:291-319`), except where D3 touches Lead's input.
- A claim of any saving or quality gain. The measure is in "How to measure" and has not been run.

## Today: what the code does

**Checks and review.**
- The verify commands of a run run only when called: `verifyRun` (`src/squad-run.ts:132`), from the Squad view (`src/squad-messages.ts:154`), from `xdev_squad_verify` (`src/mcp-squad-run.ts:83-102`), and from the Verify stage of a workflow (`src/squad-workflow.ts:355-376`). `verifyRun` refuses while any step of the run is working or the run is busy (`src/squad-run.ts:140`), takes the commands from `host.verifyCommands` per worktree (`:143`), rejects when none is set (`:144-146`), reads them through `checksFor`, where a list from a workspace file nobody agreed to gives one failed check with `code: null` and runs nothing (`:205-212`), starts the repository's service for them (`:171`, `serviceForChecks` `:457-479`), runs each with `host.check` (`:176`), and keeps the result on the run (`:150-158`). The commands come from `verifyCommandsFor` (`src/squad-settings.ts:267`). `host.check` exists only in a VS Code window with a workspace folder (`src/squad-run.ts:138`).
- A passing check makes the run "checked"; a step after it makes the run not checked again (`CHANGELOG.md`, 0.40.0, first entry under Added).
- After a step ends `done`, `runStep` loops (`src/squad-run.ts:584-600`): with approver `human` it stops (`:587`); otherwise `gateStep` runs the AI review (`:589`); only approver `ai` with a `pass` goes on to the next step (`:590`). An AI `changes` verdict stops the loop, and a person then uses Request changes.
- `gateStep` (`:878-939`) needs a reviewer account different from the step's (`:881-888`), builds evidence from the worker's report and the changes git measured (`:896-897`), runs `chat.work` in mode `gate` with `settings('Lead')` (`:899-906`), so the review uses **Lead's** model and effort (`workerModels.Lead`, `workerEfforts.Lead`, `src/squad-settings.ts:213-215`); a gate run keeps no session (`src/squad-worker.ts:479`). Its cost and tokens are added to the run only (`src/squad-run.ts:909-913`).
- Request changes adds an Implement step in the same worktree (`src/squad-merge.ts:276-315`); it resumes the earlier Implement session only when `resumeFeedback` is on and the session's account is used (`:284-286`, `:308`); the setting reads `true` by default in the host (`src/squad-settings.ts:42`) and `false` in `defaultSquadOptions` (`src/squad-types.ts:132`).
- What a worker says about its own tests is `tests`, its own report (`src/squad-worker.ts:161`, kept `src/squad-run.ts:825`); Squad does not check it. Implement and Tests are the roles that edit (`src/squad-worker.ts:236`).
- Preflight already warns when no verify command is set (`src/squad-preflight.ts:239-240`).

**Effort and model.**
- A step's model and effort come from the job (`src/squad-types.ts:51-54`) or the role's setting: `chosen` takes the job model (`src/squad-run.ts:687`), and `step.effort` replaces the configured effort (`:688`). The levels are `low, medium, high, xhigh, max` (`src/squad-worker.ts:68`); the CLI gets `--model` and `--effort` (`:476-477`). One settings object is built per attempt inside the loop (`:681-688`), so a later attempt could take other values; today none does. Lead may set model and effort per task (`planSchema`, `src/squad-worker.ts:203-204`).

**Session, takeover, failure.**
- A worker run keeps its Claude Code session (`persist` or mode `work`, `src/squad-worker.ts:479`). The session id is read from the final `result` message (`:758`); the stream callback keeps only the `result` line and ignores every other event for this purpose (`:1139-1141`). A session is recorded on the run only when the step ends with a result (`src/squad-run.ts:814-818`).
- A usage limit throws before `parseWorkerOutput` (`:746-750`); `stdout` is local to the `try` (`:718`), so the failed attempt's `result` text (and its `session_id`) is not in scope in the `catch`. The step goes to the next account with `resume: undefined` (`:769`), told only "look at the uncommitted changes first" (`:696-698`). The comment says "A session belongs to one account: the account that takes over starts a new one" (`:719`). That behaviour is pinned by `test/squad-limit.test.cjs:167-186`. The successor is chosen by pool, limit memory and quota only (`successor`, `:40-57`).
- When a step has a `resume` and no takeover, a failure of the resumed run for **any** reason, including a limit, a timeout or a budget stop, is swallowed and the step starts again fresh with the full prompt (`:722-740`, the `catch` at `:734-739` rethrows only a stopped run and a stuck shell). **[Inference]**: a resumed run that times out after 20 minutes is followed by a fresh run with its own time limit.
- Other end states are throws from `parseWorkerOutput` or `runProcess`: budget stop "reached its budget limit" (`src/squad-worker.ts:689`), turn limit (`:690`), a Claude Code error (`:691-694`), a time limit "did not finish within N minutes" (`:886`, default 20, `package.json:1198-1203`), a non-zero exit (`:919-926`). The catch of `executeStep` marks the step `failed` with the message as its summary and undoes an open merge; it keeps no session id and does not touch the worktree (`src/squad-run.ts:860-871`). A step that is run again starts fresh unless `step.resume` was already set by an answer (`:580`, `:720`).
- Claude Code keeps a transcript per session at `<account config dir>/projects/<working directory with every non-alphanumeric as "-">/<session id>.jsonl` (`src/squad-storage.ts:54-57`); the extension reads it itself for the activity view (`src/squad-run.ts:63-76`). Workers cannot read another account's folder (`src/squad-worker.ts:456`, `accountDenyRules` `:267`).

**System prompt and cache.**
- The system text is appended with `--append-system-prompt-file` (`src/squad-worker.ts:466`). It is built per step from the provider's instructions, the data note, the artifact note, the role, the repository name and the other repositories, the service variable names, the CodeGraph path, a Codex-only block and a closing sentence (`src/squad-run.ts:714`); `chat.work` appends the knowledge repository's text (`src/squad-chat.ts:670`). The loaded tools are fixed per role (`src/squad-worker.ts:252`, `:258`); `--json-schema` differs by mode (`:465`).
- The prompt is one JSON object whose first keys are `request`, then `task`, then the rest (`src/squad-run.ts:701-713`); the part that changes per step (`task`) is second.
- **[Unverified]** where Claude Code puts the appended text relative to its own working directory, git status and date sections, whether prompt-cache hits need an identical prefix up to the changed text, the cache lifetime, and whether caches cross accounts. The token spec states the same doubt (its "Comparison" table). Nothing in this repository mentions `--advisor` or `--exclude-dynamic-system-prompt-sections` (searched `src`, `media`, `package.json`).

**Memory.**
- A note has `id, text, source, pinned, time` (`src/squad-memory.ts:4-10`), at most 300 characters (`:13`), at most 200 kept (`:14`, `:121`), in one store `squadMemory.v1` (`:12`). `context()` returns pinned notes first, then newest first, skipping any note that does not fit in 3,000 characters (`:15`, `:42-52`); it takes no argument about the task. Callers: Lead (`src/squad-chat.ts:245`), steps (`src/squad-run.ts:238`, passed to the prompt as `memory` at `:711`), workflow (`src/squad-workflow.ts:243`). Notes come from workers' reports with the role as source (`src/squad-run.ts:802`), from people (`edit`, text and pinned only, `src/squad-memory.ts:71-78`) and from sync (`:85-114`). The report schema allows five notes of strings (`src/squad-worker.ts:166-169`).

**CodeGraph.**
- `hasCodegraph` is true when `<folder>/.codegraph` exists (`src/squad-codegraph.ts:18-20`); `exploreCode` returns nothing without it (`:35`); `codegraphFolder` returns a folder only if it has an index (`:134-144`); the host returns it only when `xdevAi.squad.codegraph` is on (`src/squad-host.ts:73-75`; setting `package.json:1210-1214`). Workers may run `codegraph explore|node|query` (`src/squad-worker.ts:233`). Nothing in `src` builds, refreshes or checks the age of an index (searched `src/*.ts` for `codegraph init`, `codegraph index`, `codegraph sync` and `'init'`; the only hit is Spec Kit's `init`). A slow index pauses CodeGraph for 10 minutes per folder (`src/squad-codegraph.ts:147-157`); the warning mentions `codegraph unlock` (`src/squad-host.ts:69`). The setting text says a very large index can need 60 to 90 seconds per query (`package.json:1220`). The prompt tells the worker that the index's paths point to the main checkout (`src/squad-run.ts:714`).

**Plans.**
- Lead returns tasks (`role`, `brief`, `repo`, `model`, `effort`, `src/squad-worker.ts:189-211`); a plan has one to eight tasks and each brief is at most 4,000 characters (`src/squad-plan.ts:238-248`); approving prepares a run per plan or per task (`:321-335`). The project's "ways of writing tasks" are skills with `name`, `when`, `how` (`src/default-skills.ts:64-74`), all given to Lead as `task_skills` in `standing` (`src/squad-chat.ts:265`, `:277`), and sent again whenever that context changes (`:282`, `:287-289`). A run keeps its request, its steps (`brief`, `model`, `effort`, `feedback`) and, per worktree, `merged` and `pushed` (`src/squad-types.ts:161-201`, `:204-211`, `:240-262`). No plan is kept as a reusable thing (searched `src/squad-*.ts` for "template" outside HTML; no hit).

## Order of expected effect

**[Inference]** and **[Speculation]**: nothing is measured. Ranked by how much waste each is expected to remove per run, against the effort.

| Rank | Feature | Expected effect | Effort | Why |
| --- | --- | --- | --- | --- |
| 1 | B2 Continue after timeout, budget stop, crash | Largest when it happens: avoids a full re-run (20 minutes of work at the default timeout, `package.json:1198`) | M | A restart repeats everything the worker read and did; the swallowed resume failure (`src/squad-run.ts:734-739`) can double a timeout. |
| 2 | A1 Checks before the AI review, failures back to the worker | Large per failing change; none per passing one | M | Skips a paid review of broken work and replaces a human round trip; adds the check time and, with `fix`, extra worker turns. |
| 3 | B1 Takeover handoff | Medium, only on a usage limit | M | Today the new account re-explores; a summary costs no model call. |
| 4 | A3 Reviewer model/effort | Medium on runs with `approver` ≠ `human` | S | The review runs at Lead's (usually the dearest) settings; it reads a diff and a report. |
| 5 | A2 Escalation ladder | Small to medium; could be negative | S after A1 | Cheaper first attempts, dearer only when needed; each retry still costs. |
| 6 | C1 Stable system text | Unknown; may be near zero | S to M | Depends on facts that are **[Unverified]** (cache prefix, cwd, accounts). Measure first. |
| 7 | D1 Memory by relevance | Small in tokens (3,000 characters is the cap), medium in quality once notes exceed the cap | M | Only matters with many notes. |
| 8 | D2 CodeGraph index | Unknown; benefit is fewer read and search calls | M | Needs the CLI's commands, **[Unverified]**; costs CPU and disk. |
| 9 | C2 Advisor | Unknown; experimental | S | **[Unverified]** flag, billing and interplay with budgets. |
| 10 | D3 Plan templates | Unknown; may add input tokens before it removes output tokens | L | Phase 1 adds a template to Lead's input; only phase 2 (Lead names a template) shortens Lead's output. |

**Build order** (dependencies first, not the rank above): 0. TS-1 and a docs/CLI check (below); 1. A3; 2. B2; 3. A1; 4. A2; 5. C1; 6. B1 (summary), then B1 (session copy, gated); 7. D1; 8. D2; 9. C2 (gated); 10. D3. Savings are **not measured yet**.

## Step 0: what must be confirmed before code

A person with the Claude Code CLI and its documentation does these once; each answer goes into this spec (a line per item) before the feature that depends on it is built. None is done here.

1. Does a stream event other than `result` (for example `system`/`init`) carry `session_id`? Needed by B2 for a run that has no `result` (timeout, crash). The only stream fixture in the repository is `{ type: 'system', subtype: 'init' }` with no `session_id` (`test/squad-worker.test.cjs:194`), a fixture, not a real stream.
2. Can `--resume <id>` run under account B when the transcript was copied to `<B config dir>/projects/<key>/<id>.jsonl`? What else does a session need besides the `.jsonl` (other files in the config dir)? (B1 session mode.)
3. Does a resumed run's `usage` and `total_cost_usd` hold this run only (the token spec's open question 2), and does `--max-budget-usd` count this run only? (B2, A1.)
4. Does `--resume` together with `--model` and `--effort` change them for the resumed run? (A2.)
5. Does `claude --help` list `--advisor` and `--exclude-dynamic-system-prompt-sections`, and what do the pages `https://code.claude.com/docs/en/advisor` and `https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts` say about them? (C1, C2.)
6. What are CodeGraph's commands to build and to refresh an index, and what do they cost on this repository? (D2.) **Answered** (Lead, CodeGraph 1.6.2, on a scratch clone of this repository): `codegraph init -y <path>` builds (33 s, 249 files, 34 MB in `.codegraph/`); `codegraph index <path>` rebuilds fully; `codegraph sync -q <path>` refreshes changes (1 s with no change); `codegraph status <path>` says "Not initialized" when no index exists. `.codegraph/` holds its own `.gitignore` (`*` and `!.gitignore`), so only `.codegraph/.gitignore` shows in `git status` as untracked.

## How to measure (before and after on fixed tasks)

Build TS-1 first. Fixed tasks, kept in test fixtures or a branch, same account, model and effort, `workerBudgetUsd` raised so no run is cut, 3 runs per arm, median and range, **a saving is claimed only when ranges do not overlap**, otherwise "not distinguishable" (as in the token spec).

| Feature | Fixed task | Arms | Read |
| --- | --- | --- | --- |
| A1 | A small change whose obvious first attempt breaks one existing test (a seeded fixture) | `stepChecks` off / report / fix | Total `costUsd`, wall time, number of AI reviews that ran, fix rounds, final check state |
| A2 | The A1 task plus a task that needs a harder fix | ladder off / effort / effort+model | `costUsd`, rounds to a passing check, final state |
| A3 | A passing change, approver `ai+human` | gate = Lead's settings / `haiku` low / `sonnet` low | Gate `costUsd` (needs the gate's cost per step, below), verdict agreement with the Lead setting on 10 fixed diffs (5 good, 5 flawed) |
| B1 | A run stopped at a fixed point with Stop, then continued under a second account | none / summary / session | `costUsd` and wall time from the takeover to `done`; the new worker's read and search count (needs the `tool_result` counter named in the token spec) |
| B2 | A run stopped by `workerBudgetUsd` 0.2 or `workerTimeoutMinutes` 1, then continued | start over / continue | Same |
| C1 | The same step run 3 times within a few minutes, with and without `stablePrompt` | off / prompt / prompt+flag | `cacheCreation` and `cacheRead` of runs 2 and 3 (TS-1) |
| C2 | Hard task | no advisor / `opus` | `costUsd` including advisor tokens, if reported (**[Unverified]**), and check state |
| D1 | A memory of 60 real notes, 10 tasks with a known relevant note each | recent / relevant | Share of tasks whose relevant note reached the prompt (unit-level, no model call) |
| D2 | Plan 3 requests with an index absent / built | no index / index | Reads and searches by Lead and workers, `costUsd` |
| D3 | 3 requests of one kind | no template / template phase 1 / phase 2 | Lead's `usage` and the plan's check state |

Counters this spec adds, stored so the table can be read: `step.checks` (A1), `step.fixes`, `step.escalated` (A2), `step.continued` (B2), `step.handoff` (B1). A gate's own cost per step is not kept today (only the run total, `src/squad-run.ts:909-913`); A3 stores it on the step's `gate` as `costUsd` and `usage` (extending TS-1).

---

## A. Quality per dollar

### A1. Checks before the AI review; failures go back to the same session

**Design.**

- **When.** In `runStep`'s loop (`src/squad-run.ts:584-600`), after `executeStep` returns `done` for a step whose role edits files (`editsFiles`, `src/squad-worker.ts:236`: Implement, Tests) and before the approver branch: `chat.checkStep(id, index, run)`. A Review step and a Codex review get no check (they edit nothing). With no verify commands, no `host.check`, or `stepChecks` off, nothing runs and nothing is said except one line the first time per run ("No verify command is set, so the step is not checked before review"), as preflight already warns (`src/squad-preflight.ts:239-240`).
- **How the commands run.** Factor the body of `verifyRun`'s worker (`src/squad-run.ts:159-192`) into `runChecks(chat, record, trees, signal)` and have both `verifyRun` and `checkStep` call it, so the agreement check (`checksFor`, `:205-212`), the service (`serviceForChecks`, `:457-479`), `maskValues` of the output (`:177`) and the stop on abort stay one code path. `checkStep` runs only the step's own worktree (`chat.treeFor(record, step)`, `:112-115`), holds `chat.verifying` for the run while it works, as the workflow stage does (`src/squad-workflow.ts:389`), so no step of the run starts under it (`requireNotChecking`, `src/squad-run.ts:232-234`), and does **not** write `record.verify`: the run's check state keeps its meaning (read after the last step). The step gets `checks?: { time, ok, failed: { command, code }[], rounds }`.
- **Not a failure.** A check with `code === null` (not agreed, stopped, or a service that did not start, `:211`, `:469`) is not sent to the worker: the worker cannot fix it. It is recorded, said in the chat once ("The checks did not run: …"), the step is not marked failed, and the AI review runs as today.
- **On failure.** The step's gate is set without a model call: `gate = { verdict: 'changes', reason: 'Checks failed: <commands, exit codes>', by: 'Checks' }` (the shape is `StepGate`, `src/squad-types.ts:155-159`), the chat gets one entry, and `gateStep` is not called: the paid review is skipped. The loop then stops as it does for an AI `changes` (`:590`), unless the fix round below applies.
- **Fix round** (mode `fix` only). The worker's own session resumes with only the failures: `executeStep(id, index, brief, agent, run, { fix })` where the resumed prompt is `{ checks_failed: [{ command, exit_code, output_tail }], note: 'These checks failed after your change. Fix the cause in this worktree. Do not weaken or delete a test to make it pass unless the task says so. Report as before.', allowed_commands }`, built next to the existing resume prompt (`:723-732`). The step's `brief` is **not** replaced (the assignment at `:610` is skipped for a fix), `attempts` still counts (`:610`) and `step.fixes` counts rounds. `output_tail` is `outputTail(output, 2000)` per check (`src/squad-services.ts:145`), at most 4 failed checks, so a round's failure text is at most about 8,000 characters **[Inference]**; the full output stays in the check record. The session to resume is the one the step just recorded (`:814-818`) for the same account, `current.resume = result.sessionId` (`:821`), so a fix round costs the cached history plus the failure text, not a re-read **[Speculation]** on price.
- **Bounds (all of them).** (1) `maxFixRounds`, default 2. (2) Stop when a round leaves the same failing commands with the same output hash. (3) Stop on `run.signal`. (4) Each round is one CLI run with its own `--max-budget-usd` (`src/squad-worker.ts:475`), so the step's possible spend is `(1 + maxFixRounds) × budget` **[Inference]**; the plan view and the chat line say it. (5) A round that ends `blocked` stops the loop and the question goes to the person as it does today (`:836-838`). (6) After the last round the step stays `done` with `gate` = `changes` and the failing checks, for the person.
- **The approver is respected.** With approver `human` the person waits after every step (`:587`), so `fix` becomes `report`: checks run, failures are shown, no automatic worker turn. With `ai+human` and `ai`, `fix` runs rounds before any review. After a passing check the AI review runs as today (`:589`).
- **Summary on the step and in views.** `tests` (the worker's own report) is untouched; a line "Checks: passed (2 commands, 41 s)" or "Checks: failed (npm test, exit 1) after 2 fix rounds" shows next to the step in the Squad view and in `xdev_squad_run` (`src/mcp-squad.ts`, step view), with `checks.rounds`.
- **Overlap with TS-2.** The failure text here comes from the extension's own run, so it is clipped by `outputTail`; TS-2's `xdev-run` is for commands a worker starts itself. If TS-2 ships, its parsers (`parseNodeTest`, `parseVitest`, `parsePytest`) can be reused to take the failure blocks instead of the tail; not a dependency.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.stepChecks` | `"off" \| "report" \| "fix"` | `"off"` until measured | window |
| `xdevAi.squad.maxFixRounds` | integer, min 1, max 5 | 2 | window |

**Options turned down.**

| Option | Why not |
| --- | --- |
| Run the checks inside the worker (tell it to run `npm test` and report) | It does today (`src/squad-prompts.ts:16`); its report is its own (`src/squad-worker.ts:161`) and Squad cannot tell a skipped run from a passed one. |
| Use `verifyRun` as it is | It refuses while a step is busy and writes `record.verify`, which would make a step-level check change the run's check state (`src/squad-run.ts:140`, `:150-158`). |
| Always fix automatically, whatever the approver | Spends without the person the setting says waits (`:587`). |
| Send the whole output | Re-sent with every later turn of the resumed session (token spec, feature 2 reasoning); clip and keep the full text in the record. |
| Start a new worker session with the failures | Loses what the worker knows; the same-session resume is the point of the feature. |
| Send checks to the AI reviewer instead of skipping it | Still pays a review of a change that is known to fail. Kept as an option for `report` mode only if the reviewer wants the verdict to cover "checks passed" (open question 2). |

**Files and symbols.** `src/squad-run.ts` (`runChecks` extracted from `verifyRun`; `checkStep`; `runStep` loop `:584-600`; `executeStep` `fix` argument and resumed prompt `:720-733`; skip of the brief assignment `:610`); `src/squad-types.ts` (`RunStep.checks`, `fixes`); `src/squad-prompts.ts` (nothing new in the system text: the note is in the resumed prompt); `src/squad-settings.ts` (`squadOptions` `:33-45`); `src/squad-chat.ts` (method wrapper, as `verifyRun` `:914`); `src/mcp-squad.ts` (step view); `media/squad-chat.js` (step line); `package.json`; `CHANGELOG.md`.

**Acceptance checks (test first, `npm test`).** In `test/squad-claude-workers.test.cjs` style (stand-in `chat.work`, stand-in `host.check`), new file `test/squad-checks.test.cjs`:
1. `stepChecks: 'off'`: no `host.check` call and the gate runs as today (existing tests unchanged).
2. `report`, checks pass: the step has `checks.ok`, the gate (stand-in reviewer) is called once, and `record.verify` is unchanged.
3. `report`, one check fails: `host.check` called once per command; the stand-in reviewer is **not** called; `step.gate` is `{ verdict: 'changes', by: 'Checks' }` with the command and exit code in `reason`; no worker turn is added.
4. `fix`, approver `ai`: the first run's checks fail, the second `chat.work` request has `resume` equal to the first session id, a prompt with only `checks_failed`, `note`, `allowed_commands` (no `task`, no `request`), `step.brief` is unchanged, `step.attempts` is 2 and `step.fixes` is 1; the second run's checks pass; the reviewer is called once, after.
5. Bounds: with checks that always fail, exactly `maxFixRounds` fix turns run, then the step is `done` with `gate` `changes`; a round that leaves the same output stops after one round; `run.signal` aborted during checks ends the step as stopped and calls nothing further.
6. Approver `human` with `fix`: checks run, no worker turn is added.
7. A check with `code: null` (not agreed): no fix turn, no `changes` gate, one chat line, the reviewer is called as today.
8. A Review step, a Codex step, and a host without `host.check` get no check.
9. The failure text sent is at most 4 checks × the tail limit; a 50,000-character output is clipped; the record keeps the full output.
10. `verifyRun` still refuses while a step works and still writes `record.verify` (existing tests in `test/squad-verify.test.cjs`, plus one for the shared `runChecks`).

**Open questions.**
1. Should a passing check be shown to the AI reviewer as evidence (`gateEvidence`, `src/squad-prompts.ts:20`), so it can say less?
2. In `report` mode, should the review still run after a failure, for the reviewer who wants both?
3. Should the check state of the **last** step also set `record.verify` when nothing changed after it, so Run Checks is not needed again? It would couple the two states; left out here.
4. Is a total cap over rounds better than the per-run budget (the token spec's open question 4 for 4b)?

### A2. Escalate on retry

**Design.**

- **Start cheap.** The first attempt of a step uses the task's effort and model as today (`src/squad-run.ts:687-688`). Nothing is raised before a failure.
- **What counts as a retry.** (a) A fix round of A1; (b) the step added by Request changes after an AI or human `changes` (`src/squad-merge.ts:276-315`). A blocked-then-answered step, a continue after a stop (B2) and a takeover are not retries of quality: they keep the level.
- **The ladder.** From the base level `base = step.effort ?? configured role effort` (`:688`, `src/squad-settings.ts:215`): fix round 1 and the first feedback step keep `base` (the resumed session keeps its cache, **[Unverified]** per the request); every later round or feedback step raises effort one level in `workerEfforts` (`src/squad-worker.ts:68`), up to `escalationMaxEffort`. Model: only when the effort is already at the maximum and `escalateOnRetry` is `effort+model`, the model moves to the next entry of `escalationModels` after the current one. A model change gives up the prompt cache of the resumed session **[Unverified]** per the request, so it is the last rung. If the base effort is unknown (neither the step nor the role sets it) the first raise goes to `high` and the chat line says the base was unknown (open question 1). If the current model is unknown or not in the list, the model rung is skipped and the line says so.
- **Where.** `executeStep` takes `{ effort?, model? }` overrides next to `fix`, applied where the attempt's settings are made (`:687-688`); `requestChanges` sets `effort`/`model` on the new `RunStep` from the previous Implement step's last used values (the fields exist on `Job`, `src/squad-types.ts:51-54`). The step records `escalated: [{ from, to, why }]`. Codex: effort only, within `low`, `medium`, `high` (`package.json:1196`); no model rung.
- **Cost bound.** Escalation never raises `--max-budget-usd` (`src/squad-worker.ts:475`). It stops at the ladder's end; A1's `maxFixRounds` bounds the number of rounds.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.escalateOnRetry` | `"off" \| "effort" \| "effort+model"` | `"off"` until measured | window |
| `xdevAi.squad.escalationMaxEffort` | `"low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"high"` | window |
| `xdevAi.squad.escalationModels` | array of model aliases or ids, cheapest first (same pattern as `src/squad-settings.ts:214`) | `[]` (never change the model) | window |

**Options turned down.** Start every step at a high level (the token spec's premise, and `workerEfforts` text, `package.json:1196`, say lower effort uses fewer tokens). Escalate on the first retry (no evidence either way; open question 1). Raise `--max-budget-usd` with the level (removes the bound). Let the worker ask for a higher level (a model that is failing may not know it).

**Files and symbols.** `src/squad-run.ts` (`executeStep` overrides); `src/squad-merge.ts` (`requestChanges`); `src/squad-worker.ts` (a pure `raiseEffort(level, max)` next to `workerEfforts` `:68`, and `nextModel(current, list)`); `src/squad-settings.ts`; `src/squad-types.ts` (`RunStep.escalated`); `package.json`; `CHANGELOG.md`.

**Acceptance checks.** `test/squad-worker.test.cjs` and `test/squad-checks.test.cjs`:
1. `raiseEffort('medium', 'high')` is `high`; `raiseEffort('high', 'high')` is `undefined` (at the cap); `raiseEffort('max', 'max')` is `undefined`; an unknown level gives `undefined`.
2. `nextModel('haiku', ['haiku','sonnet','opus'])` is `sonnet`; the last entry gives `undefined`; a model not in the list gives `undefined`.
3. With `escalateOnRetry: 'off'` every request of a fix or feedback step carries the step's own effort and model.
4. With `effort`: fix round 1 requests `--effort` equal to the base, round 2 one level higher (read from `workerArguments`, `src/squad-worker.ts:477`), never above the cap; `--max-budget-usd` is the same in every round.
5. With `effort+model` and effort at the cap, the next round's `--model` is the next list entry; with `escalationModels: []` it does not change.
6. Base unknown: first raise is `high`, and the chat line names the unknown base.
7. `requestChanges` creates the feedback step with the raised effort when the setting is on and the earlier Implement step had one; with it off, as today (`test/squad-claude-workers.test.cjs`).
8. A Codex step is raised within `low`/`medium`/`high` only and keeps its model.

**Open questions.** 1. Raise on the first fix round, or the second as designed, and which effort is the unknown base? 2. Should `escalationModels` default to `["sonnet","opus"]`, or stay empty so the model is never changed without a choice? 3. Does `--resume` with a new `--model` work at all (Step 0, item 4)?

### A3. A model and effort of its own for the AI review

**Design.**

- `gateStep` builds its settings as `{ ...chat.host.settings('Lead'), ...gateOverrides }` instead of `settings('Lead')` alone (`src/squad-run.ts:905`). `gateOverrides` is the model from `gateModel` and the effort from `gateEffort` when set. When the reviewer account is Codex (the same test as `src/squad-run.ts:686`), the model goes to `codexModel` and a Claude alias is not used (`src/squad-plan.ts:276-278` states the same rule for tasks); effort follows Codex's three levels.
- Not changed: the reviewer's account stays Lead's and must differ from the step's (`:881`); a gate keeps no session (`src/squad-worker.ts:479`); the budget is `workerBudgetUsd` (`:475`).
- The gate's cost and tokens are written on the step's `gate` (`costUsd`, and `usage` once TS-1 exists) in addition to the run total (`:909-913`), so A3 and A1 can be measured.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.gateModel` | string, pattern `^[\w.:[\]-]{1,80}$` (as `src/squad-settings.ts:214`) | `""` (Lead's model) | window |
| `xdevAi.squad.gateEffort` | `"" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `""` (Lead's effort) | window |

**Options turned down.** A `Gate` key in `workerModels`/`workerEfforts` (their schema lists four roles and forbids others, `package.json:1183`, `:1195`, and `Role` is the type of `workerSettings`, `src/squad-settings.ts:212`). Using the Review role's settings (the Review step is a different job from the gate; a person may have set Review for reading diffs). A model chosen by the gate from the diff size (extra logic, no evidence).

**Files and symbols.** `src/squad-run.ts` (`gateStep` `:878-939`); `src/squad-settings.ts` (a `gateSettings(base)` helper); `src/squad-types.ts` (`StepGate.costUsd?`); `package.json`; `CHANGELOG.md`.

**Acceptance checks.** `test/squad-claude-workers.test.cjs`:
1. With both settings empty, the gate request's `settings.model` and `settings.effort` equal `settings('Lead')`'s (no change).
2. With `gateModel: 'haiku'`, `gateEffort: 'low'` and Lead's own model `opus`, the gate request has `haiku`/`low` and a step request of Implement still has its own.
3. A Codex reviewer with `gateModel: 'haiku'` does not get a Claude alias in `codexModel`.
4. `workerArguments` for the gate includes `--model haiku --effort low` (`src/squad-worker.ts:476-477`).
5. `step.gate.costUsd` equals the stand-in verdict's cost; the run total still adds it once.
6. An invalid `gateModel` (a space) is ignored and Lead's is used.

**Open questions.** 1. Should the default be a model (`sonnet`, low), once the A3 measure shows verdicts agree? Left empty until then. 2. Should a gate on a large `changes` (truncated, `src/squad-run.ts:914-916` shows the case for a text reviewer) use Lead's settings regardless?

---

## B. No restart from zero

### B1. Account takeover keeps the work

**Design.** Two levels, the first on by default, the second opt-in.

**Level 1: a handoff summary (no model call, no cross-account copy).**
- When `stopped` is set (a takeover, `src/squad-run.ts:777`), `taken_over` in the prompt (today a sentence, `:696-698`) becomes an object built by Squad: `{ from: <account name>, note, progress, last_actions, changed_files }`.
  - `progress`: the last text the old worker wrote, read from its transcript with the existing reader (`readTranscript`, `src/squad-run.ts:63-76`, path `src/squad-storage.ts:54-57`), at most 1,500 characters; the extension reads the file, the worker never does. If the session is unknown (see "Session id" below) or unreadable, `progress` is left out.
  - `last_actions`: the last 15 entries of the run's live log (`run.log`, kept by `track`, `src/squad-chat.ts:683-701`, items `{ kind, text }`), each at most 160 characters (`activityText`, `src/squad-worker.ts:603`).
  - `changed_files`: what git measured in the worktree (`chat.host.worktrees.changes(tree)`, used at `src/squad-run.ts:692` and `:896`), as `gateChanges` shapes it, names and counts only, at most 50.
  - `note`: "The previous worker was stopped by an account limit, not by your task. The files listed are changed and uncommitted. Read `git diff` for them before editing. Do not redo finished work."
- The whole object is at most 3,000 characters; each part is cut independently and `Cut:` is named. A Review step keeps its sentence ("Do the review from the start", `:697`): it edits nothing, and a review is read-only.
- The old worker's text is data from another worker: it is inside `taken_over`, and the data note already covers "previous" and "history" (`src/squad-prompts.ts:39`); `taken_over` is added to that sentence.

**Level 2: resume the old session under the new account (opt-in).**
- Needs a transcript under the new account's config dir. The extension copies `<A>/projects/<key>/<id>.jsonl` to `<B>/projects/<key>/<id>.jsonl` (`sessionFolder`, `src/squad-storage.ts:55`; same working directory, so the same key), then runs the step with `resume: <id>` under B (`src/squad-run.ts:720-733` path, with `stopped` no longer blocking it). **[Unverified]** that Claude Code under B accepts it (Step 0, item 2), that no other file of the session is needed, and that a resumed session sends its whole history as new input once under B, because caches are per account **[Unverified]**. **[Speculation]** on which is cheaper, a long resumed history or the short summary of level 1: the B1 measure decides.
- **Boundary.** Accounts are closed to workers (`src/squad-worker.ts:456`, `:267`); here the extension, not the worker, copies a file, and only from the account that ran the step to the account that takes it over, never a sign-in file. The transcript holds what the first account's model said and read, so for accounts in different organizations it moves text between them. That is why it is a separate setting in **application** scope (a project file cannot turn it on).
- **Fallback.** Any failure of the copy or the resume falls back to level 1, not to zero: the resumed attempt's `catch` today swallows every error (`:734-739`); B2's typed errors let this path distinguish "session gone" from a limit, a timeout or a budget stop.
- If B itself has a transcript of that id already, nothing is copied.

**Session id of a failed attempt.** Both levels (and B2) need the id of the attempt that failed. Today it is not available (Today, "Session, takeover, failure"). B2 defines it once: `runClaude` records `session_id` from any stream event that has one, and from the `result` message when there is one; the error it throws carries it. The transcript folder is the fallback: the newest `.jsonl` in `sessionFolder(configDir, cwd)` written after the attempt started.

**Takeover target.** `successor` (`src/squad-run.ts:40-57`) does not know whether an account can start at all; TS-4a's account facts should filter it (a one-line change when 4a ships), so a takeover does not land on an organization that disabled access.

- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.takeoverHandoff` | `"none" \| "summary"` | `"summary"` (adds at most 3,000 characters to one prompt, no call) | window |
| `xdevAi.squad.takeoverCopySession` | boolean | `false` | application |

**Options turned down.** Ask the old account's model for a summary (a model call on an account that has no usage left, and a paid call on the new one). Copy the whole `projects/<key>` folder (copies other sessions of the account). Symlink instead of copy (a transcript of one account would keep changing under another). Have the new worker read the old transcript itself (it cannot read account folders, by design, `src/squad-worker.ts:267`). Keep the takeover as it is (the worker re-explores; the sentence at `:698` is all it has).

**Files and symbols.** `src/squad-run.ts` (`executeStep` takeover block `:696-698`, `:720-733`, `:748-780`; a pure `handoffFor` in a new `src/squad-handoff.ts`); `src/squad-worker.ts` (session id capture, B2); `src/squad-storage.ts` (`copySession(fromDir, toDir, cwd, id)`); `src/squad-types.ts` (`RunStep.handoff?: { from, mode, chars }` for the record and the measure); `src/squad-prompts.ts` (data note); `src/squad-settings.ts`; `package.json`; `CHANGELOG.md`.

**Acceptance checks.** `test/squad-limit.test.cjs` (stand-in limit as `:132-186`) and new `test/squad-handoff.test.cjs`:
1. Level 1: after a limit on `main` with a recorded log and a transcript fixture, the prompt of `spare` has `taken_over` as an object with `from: 'main'`, `last_actions` (at most 15, each at most 160 characters), `changed_files` from the stand-in `changes`, `progress` from the fixture's last assistant text, and the whole at most 3,000 characters; `resume` is still `null` for `spare` (this amends the assertion at `:181` and `:185` only for the prompt shape; the resume stays null at level 1).
2. A Review step keeps the one-sentence text and no object.
3. `taken_over` with an unreadable transcript has no `progress` and no error.
4. Level 2 (`takeoverCopySession: true`, stand-in file system): the `.jsonl` is copied to the new account's folder under the same key, the request has `resume` equal to the id and `profile` equal to `spare`, and the prompt is the resumed form (`{ task, note }`); a copy that throws gives the level 1 prompt and one chat line; with the setting `false` nothing is copied (assert no write).
5. The copy never includes a file other than `<id>.jsonl` and refuses an id that is not `^[\w-]{1,80}$` (as `src/squad-run.ts:69`).
6. `takeoverHandoff: 'none'` gives the sentence of today (`:698`).
7. The second takeover (A → B → C) uses the latest session id.

**Open questions.** 1. Is level 2 worth building, given it needs Step 0 item 2 and moves transcripts between accounts? 2. Should a takeover that lands on a model-different account (Claude Code → Codex, `:765`) get level 1 only? (Yes in this design: no session copy between CLIs.) 3. Default `summary` or `none`?

### B2. Continue after a timeout, a budget stop or a crash

**Design.**

- **Typed failure.** `runClaude` and the parsers throw `WorkerError extends Error` with `cause: 'timeout' | 'budget' | 'turns' | 'exit' | 'error' | 'stopped' | 'output' | 'limit'`, `sessionId?`, `costUsd?`, `usage?` (feeds TS-1's open question 4). Messages stay exactly as today (`src/squad-worker.ts:689-694`, `:886`, `:925`), so `limitReached(error)` (`:62`) and the tests that match text keep working.
  - `sessionId`: from the `result` message when there is one (a budget or turn stop has one, `:689-690`, read by `readResult`, `:675-686`) and, for timeout, exit and output-size, from the last stream event that carries `session_id`, kept in the `line` callback (`:1139-1141`). Fallback: newest `.jsonl` in the account's session folder (`src/squad-storage.ts:55`) written since the attempt started. Step 0 item 1 says whether any event carries it.
- **Recording.** The catch of `executeStep` (`src/squad-run.ts:860-871`) now also: pushes a `RunSession` for the failed attempt (so Transcript works for it, `:814-818` shape), sets `step.resume = sessionId` and `step.stoppedBy = { cause, time }` when the cause is `timeout`, `budget`, `turns`, `exit` or `stopped` and the step is not a merge step (`resolves`, which reopens its merge from scratch, `:636-655`). It adds the attempt's cost and tokens when `WorkerError` has them (today missing, TS-1 open question 4; this feature may close it). The summary text stays as today.
- **Offered.** A failed step with `resume` set shows **Continue** and **Start over** in the Squad view; `xdev_squad_run_step` takes `fresh: true` to clear `resume` and `stoppedBy`, and its result for a failed step carries `canContinue`, `cause`. Without `fresh`, running a step that has `stoppedBy` continues: the resumed prompt is `{ task, note: 'Your previous run stopped (<cause>). Continue your earlier session in this worktree and finish the task.' }`, the existing resume form (`src/squad-run.ts:723-732`). The attempt count and `step.continued` count up.
- **Budget stop needs a decision.** A budget stop continued with the same `--max-budget-usd` can stop again at once (**[Unverified]** whether the cap counts this run only, Step 0 item 3). The chat line after a budget stop says "Continue with the same budget, or raise `xdevAi.squad.workerBudgetUsd` first"; TS-4b's per-task budget is the other way. A time stop continues with a full new time limit.
- **The swallowed resume failure is fixed.** The `catch` at `src/squad-run.ts:734-739` starts a fresh run only when `cause` is `exit` or `error` with no `sessionId` of its own (the session is gone, as its comment says); for `timeout`, `budget`, `turns`, `limit` and `stopped` it rethrows so the cause reaches the recording above. For `limit` this keeps today's visible effect: the limit error reaches the takeover path (`:748-750`), which today is reached only because the fresh run fails again (`test/squad-limit.test.cjs:181` expects `['main', null], ['main','session-main'], ['main', null], ['spare', null]`; the third entry, the fresh re-ask of `main`, goes away, so that assertion is amended).
- **Bound.** `maxContinues` (default 2) per step; the third run of a stopped step starts fresh (`resume` cleared) and the line says why. Stop by the person (`stopped`) is offered as Continue, not taken automatically.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.maxContinues` | integer, min 0, max 5 (`0` turns the feature off) | 2 | application (decided in the spec review: a continue spends again, so a project file must not raise it) |

**Options turned down.** Resume automatically after a timeout (spends again without the person; for a budget stop it may repeat the same stop). Keep the session on every failure including "the session is gone" (`exit` without a transcript: a fresh start is right). Store the session only in memory (a window reload would lose it; the run record already holds sessions, `src/squad-types.ts:262`). Change the timeout default (a different question).

**Files and symbols.** `src/squad-worker.ts` (`WorkerError`, `failure` `:688-696`, `runClaude` `:1119-1154`, `runProcess` rejection `:886`, `:925`); `src/squad-run.ts` (catch `:860-871`, resume `catch` `:734-739`, the prompt `:723-732`); `src/squad-types.ts` (`RunStep.stoppedBy`, `continued`); `src/squad-messages.ts` and `media/squad-chat.js` (buttons); `src/mcp-squad-run.ts` (`squad_run_step` `fresh`, `:77-82`); `src/mcp-squad.ts` (`canContinue`); `package.json`; `CHANGELOG.md`.

**Acceptance checks.** `test/squad-worker.test.cjs`, `test/squad-claude-workers.test.cjs`, `test/squad-limit.test.cjs`:
1. A stand-in `result` with `subtype: 'error_max_budget_usd'` and `session_id: 's1'` makes `parseWorkerOutput` throw a `WorkerError` with `cause: 'budget'`, `sessionId: 's1'`, the same message as today, and `limitReached` of it is false.
2. A stream with an event carrying `session_id` and no `result`, ended by the timeout path (fake timers, as in the existing stand-ins), rejects with `cause: 'timeout'` and that id; with no id anywhere the error has none.
3. A failed step with a session: `step.resume` is the id, `step.stoppedBy.cause` is set, `saved.sessions` has the part, the run's cost and tokens include the failed attempt's when reported; a merge step (`resolves`) records none of `resume`/`stoppedBy`.
4. Running that step again, without `fresh`, sends `resume: s1` and the continue prompt; the result clears `stoppedBy`, `continued` is 1; with `fresh: true` it sends no `resume` and the full prompt.
5. Third run after two continues starts fresh and a line says so; `maxContinues: 0` never records a session on failure.
6. The resumed run fails by timeout: the step becomes `failed` with `cause: 'timeout'` and **no** fresh second run starts (`work()` records two requests, not three); a resumed run that fails with `exit` and no transcript still starts fresh, as today.
7. The amended takeover test: a limit during a resumed run reaches `successor` without a fresh re-ask of the same account.
8. A stopped (Stop) step offers continue; the run is not continued automatically.
9. A state file written before this change (steps without `stoppedBy`) loads and renders.

**Open questions.** 1. Should a timeout continue by default and a budget stop wait for a raised budget? 2. Is "Start over" a button or enough as the MCP argument? 3. Should the failed attempt's cost count when it is learned (changes totals shown today)?

---

## C. Cache and advisor

### C1. A system text that is the same for every worker of a role

**Design.**

- **Split what varies.** The stable part, per provider and role: `headlessFor(profile)`, `dataNote`, `artifactNote` (present or not for the whole project), the role sentence and `workerInstructions[role]`, and "Reply in the user's language" (`src/squad-run.ts:714`, `src/squad-prompts.ts:15-41`). It stays in `--append-system-prompt-file` (`src/squad-worker.ts:466`). The rest moves to the user prompt as one object `context` placed **before** `task`: the repository sentence, the other repositories, the service variable names, the CodeGraph path with its sentence, the Codex read-only note and the "changes" note (`src/squad-run.ts:714`). The knowledge repository text that `chat.work` appends (`src/squad-chat.ts:670`) is stable per project; it stays but is kept last in the system text so a change in it does not move the rest.
- **Order the prompt for a shared prefix.** Today `task` is the second key (`src/squad-run.ts:701-702`). New order: `request`, `repository`, `other_repositories`, `context`, `allowed_commands`, `commit_convention`, `environment_variables`, `memory`, `artifacts`, `previous`, `changed_files`, `changes`, then the step-specific `task`, `taken_over`, `your_question`, `answer`, `merge` last. Stable keys first means the longest common prefix between two prompts of one run, or of runs of one plan, is longest **[Inference]** if the cache matches a prefix.
- **The flag.** `--exclude-dynamic-system-prompt-sections` is [Unverified] (cited by the request to the page named above). If it exists and moves Claude Code's own working-directory, environment and git-status sections out of the system prompt, the per-worktree working directory (`cwd` differs per run, `src/squad-run.ts:700`) stops breaking the prefix. It is added only when `claude --help` lists it, checked once per executable path and cached; an unknown flag would make the CLI exit on every step, so a check that cannot be made adds nothing.
- **What this can and cannot do.** Identical text helps only inside one account and, if the cache has a lifetime, only within it (both **[Unverified]**). Parallel workers that start together all write the cache (no one has read it yet) **[Inference]**, so the effect is expected for the second and later steps and for fix rounds, not for the first of a parallel batch. Roles stay apart: the loaded tools differ by role (`src/squad-worker.ts:252`, `:258`). The measure (C1 row) reads `cacheCreation` against `cacheRead` of runs 2 and 3 (TS-1).
- **Does not change what a worker is told**, only where it is told it. A worker that read "your working directory is the root of the repository X" in its system text now reads it in the first object of its prompt; **[Unverified]** whether that changes behaviour. The measure includes the check state of the fixed task.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.stablePrompt` | `"off" \| "prompt" \| "prompt+flag"` | `"off"` until measured | window |

**Options turned down.** Put the per-step text in the system text but at its end (a cache prefix still ends at the first change; the system text is also before the prompt). One system text for every role (tools differ per role, so the cache would not be shared anyway **[Inference]**, and the role instructions would have to be in the prompt). Remove the repository and service sentences (workers need them). Reorder only the prompt (a smaller change; the first two moves can be built separately, and the setting's `prompt` level does both because they were designed together).

**Files and symbols.** `src/squad-run.ts` (`:700-714`); `src/squad-prompts.ts` (a pure `stableSystem(profile, role, project)` and `stepContext` text builder); `src/squad-worker.ts` (`workerArguments` flag, `:462-480`; a `supportsFlag(executable, flag)` helper with a cache); `src/squad-chat.ts` (`:668-672` ordering of the knowledge text); `src/squad-settings.ts`; `package.json`; `CHANGELOG.md`.

**Acceptance checks.** `test/squad-claude-workers.test.cjs`, `test/squad-worker.test.cjs`:
1. With `stablePrompt: 'prompt'`, the `system` strings of two steps of one role with different repositories, services and CodeGraph paths are byte-identical; with `off` they differ as today.
2. The same two requests' prompts, parsed, have `repository`, `context` before `task`, and everything the old system text said is present exactly once in `context` (a table-driven test over the sentences of `:714`).
3. The prompt's key order is exactly the order in the design (`Object.keys(JSON.parse(prompt))`), for a step with every optional field present.
4. The system text of Implement, Review and Tests of one provider differs only in the role part.
5. `supportsFlag` returns true only when a stand-in `--help` output lists the flag, is called once per executable, and returns false when the help call fails; `workerArguments` adds the flag only for `prompt+flag` and a true result.
6. A takeover or a resume uses the same stable text (the resume prompt is unchanged in shape, `src/squad-run.ts:723-732`).

**Open questions.** 1. Does Claude Code put the appended text before or after its own dynamic sections (Step 0 item 5)? If after, the stable text alone gains nothing without the flag. 2. Does the flag's behaviour change the working-directory facts the worker needs? 3. Is `previous` stable enough to sit before `task`?

### C2. An optional advisor model for workers

**Design.**

- `--advisor <model>` is **[Unverified]** (named in the request; page `https://code.claude.com/docs/en/advisor`, not read here; "experimental" per the request). The design is therefore a thin, off-by-default wrapper: when a role has an advisor set and `supportsFlag(executable, '--advisor')` (C1) is true, `workerArguments` adds `--advisor <model>` after `--effort` (`src/squad-worker.ts:477`). No other behaviour changes. Roles: Implement, Review, Tests (not the gate, not Lead).
- **Unknowns that decide whether to build it:** what the advisor costs and how it is billed (does `usage` or `total_cost_usd` include it, TS-1's counts), whether `--max-budget-usd` covers it, whether it works under every plan and under `--resume`, and whether the structured report (`--json-schema`, `:465`) is unaffected. Step 0 item 5 answers the flag; the measure row C2 answers the rest.
- A run that fails because the flag or advisor is refused falls back to the same run without it, once, and says so (the one place a worker is started twice for the same attempt; bounded to one).
- Codex: none.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.workerAdvisors` | object `{ Implement?, Review?, Tests? }` of model aliases (pattern of `src/squad-settings.ts:214`) | `{}` (off) | window |

**Options turned down.** On by default (unverified and experimental). A per-task advisor in `submit_plan` (a second knob that raises cost; revisit after the measure). Implementing the advisor ourselves with a second headless run (a different, dearer design, and the CLI's own is the thing to measure).

**Files and symbols.** `src/squad-worker.ts` (`workerArguments`, `WorkerSettings.advisor`); `src/squad-settings.ts` (`workerSettings` `:212-233`); `package.json`; `CHANGELOG.md`.

**Acceptance checks.** `test/squad-worker.test.cjs`: 1. `workerArguments` with no advisor has no `--advisor`. 2. With an advisor and a stand-in flag check true, it has `--advisor opus` once. 3. With the flag check false it has none, and the step's chat says the CLI does not support it (once per run). 4. A stand-in run that fails with the flag refused is repeated once without it; a second failure is the step's failure. 5. The setting rejects a role other than the three and a value with a space. 6. A Codex step never gets the flag.

**Open questions.** 1. Build at all before the docs are read? 2. Which roles benefit: Implement, or Review? 3. Should the advisor's cost be a separate counter in TS-1 if reported separately?

---

## D. Memory and context

### D1. Memory notes chosen by relevance

**Design.**

- **Metadata on a note** (all optional, so old notes and synced notes stay valid, `src/squad-memory.ts:4-10`, merge `:85-114`): `repo?: string`, `paths?: string[]` (globs, at most 5), `roles?: Role[]`, `tags?: string[]` (at most 5, 24 characters each). A note without any is **general**.
- **How metadata is set.** (a) `add(texts, source, scope)` gets `scope = { repo, paths }` from the step that wrote the note: the step's repository (`tree.target`) and the directories of its changed files (`result.filesChanged`, up to three common prefixes) (`src/squad-run.ts:802` passes them; a note from a Review worker takes the files it read about, i.e. `changed_files`). The report schema is **not** changed (`src/squad-worker.ts:166-169`): a worker can not choose the scope in this design, so a wrong scope is only as wrong as the step's files. (b) A person can edit `repo`, `paths`, `roles`, `tags` in the memory view; `edit` accepts them (`src/squad-memory.ts:71-78`). (c) `merge` keeps an incoming note's metadata as it comes.
- **Selection** `context(query, limit)` where `query = { repo, role, task, files }` (callers: `src/squad-run.ts:238` has the step, brief and `changed_files`; Lead `src/squad-chat.ts:245` has the request and repositories; workflow `src/squad-workflow.ts:243`). A pure function `selectNotes(notes, query, limit)` in `src/squad-memory.ts`:
  1. Pinned notes first as today, but a pinned note with a `repo` that is not the query's repo is skipped (a pinned note is "always", unless scoped).
  2. The rest are scored: `+4` a `paths` glob matches a file in `query.files` or a path named in the task; `+3` `repo` equals the query's repo; `+2` each shared word between `tags`/text and the task after dropping stop words and words under 4 letters (capped at 6); `+1` role in `roles`; recency `time` only as a tie-break and as a gentle decay (a note older than 90 days loses 1). A note whose `repo` or `roles` exists and does not match scores `-∞` (left out).
  3. Fill by score, then fill any room left with **general** notes newest first, as today (`:47`), so a project that has never set metadata gets exactly today's output.
  4. The same character budget (`xdevAi.squad.memoryChars`, default 3,000 = today's constant, `:15`).
- **Stability for the cache.** Memory is in the user prompt, after the stable keys of C1; a different note set per task is expected and does not touch the system text.
- **Deterministic, no model call.** No embeddings and no model: the score above only (turned down below).
- **On-demand later.** A tool for a worker to search notes (`xdev_memory_search` for MCP leads) is possible; not in this change.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.memorySelection` | `"recent" \| "relevant"` | `"recent"` until the unit-level check on real notes | window |
| `xdevAi.squad.memoryChars` | integer, min 500, max 12,000 | 3,000 | window |

**Options turned down.** Embeddings or a vector index (a model or a dependency, and **[Speculation]** gains for 200 short notes). A model call that picks notes (a paid turn per step). Raising the 3,000 cap (more input for every worker, every step). A separate store per repository (the store is one key, `:12`; scope on the note does the same). Letting the worker set scope in its report (changes the schema; a worker can't know path scope any better than its changed files).

**Files and symbols.** `src/squad-memory.ts` (`MemoryNote`, `add`, `edit`, `merge`, `context`, `selectNotes`, a `matchGlob` helper); `src/squad-run.ts` (`stepContext` `:236-247`, `memory.add` `:802`); `src/squad-chat.ts` (`:245`); `src/squad-workflow.ts` (`:243`); the memory view in `src/panel.ts`/`media` **[Unverified]** (not read: where notes are listed and edited); `src/squad-settings.ts`; `package.json`; `CHANGELOG.md`.

**Acceptance checks.** New `test/squad-memory-select.test.cjs` (pure, no model):
1. With no metadata anywhere, `context(query)` equals `context()` today for 30 notes (pinned first, newest first, skip-what-does-not-fit).
2. A note with `repo: 'api'` is not returned for a task in `web`, and is returned for `api`; a pinned note scoped to `api` follows the same rule.
3. A note with `paths: ['src/billing/**']` is returned first for a task whose `changed_files` include `src/billing/tax.ts` over a newer general note; not returned (ahead of general ones) for a task on `src/auth/`.
4. Word overlap: a note containing `tax` ranks above one that does not for a brief that says "tax rounding"; stop words and words under 4 letters do not count.
5. The output never exceeds `memoryChars` and never splits a note.
6. 200 notes, 10 tasks with one known relevant note each: at least the share set by the reviewer (the table in "How to measure", row D1) reach the prompt; recorded in the test as the baseline for `recent`, which gets the same fixture.
7. `add` with a scope stores `repo` and at most three path prefixes from `filesChanged`; `merge` keeps incoming metadata and still dedupes by id and text (`:98-103`).
8. `edit` accepts the new fields with limits and refuses a glob that leaves the repository (`..`).
9. A stored state from before has no new fields and loads.

**Open questions.** 1. Should the default be `relevant` once D1 row shows no loss? 2. Should a worker be able to mark a note's scope in its report after all? 3. Where is the memory edited (the view was not read here)?

### D2. CodeGraph index built and refreshed by xDev

**Design.**

- **What is known and not.** Known from code: workers run `codegraph explore|node|query` (`src/squad-worker.ts:233`); `explore` takes `-p <folder> --max-files 6` (`src/squad-codegraph.ts:37`); `codegraph unlock` exists (`src/squad-host.ts:69`); the index is `<folder>/.codegraph` (`src/squad-codegraph.ts:18-20`). Measured by Lead with CodeGraph 1.6.2 on a clone of this repository (Step 0 item 6): `init -y <path>` builds (33 s, 249 files, 34 MB), `index <path>` rebuilds fully, `sync -q <path>` refreshes (1 s with no change), `status <path>` says "Not initialized" without an index; `.codegraph/` has its own `.gitignore` (`*`, `!.gitignore`), so `git status` shows `.codegraph/.gitignore` as untracked and nothing else.
- **When.**
  1. **Detect** (free): at the check of the setup (`checkSetup`, `src/squad-plan.ts`, per the token spec; not read here) a missing index, in a folder where `xdevAi.squad.codegraph` is on (`src/squad-host.ts:74`) and the `codegraph` executable runs (`--version`), adds a preflight `note`: "No CodeGraph index in <folder>: Lead and workers search with grep. Build it with 'xDev AI: Build CodeGraph Index'." It is a `note`, never a `stop`.
  2. **Build**, only by the person, once per folder: the command runs the CLI's build in the workspace folder (the main checkout, never a worktree: the index's paths point to the main checkout, `src/squad-run.ts:714`), with a progress notification and Cancel (`AbortSignal`), a time limit (20 minutes) and its output kept for the Project tab. `xdevAi.squad.codegraphIndex: "auto"` builds it without asking at the first plan in a trusted workspace, in the background; the plan does not wait (Lead plans without the index until it exists).
  3. **Refresh** (only with `"auto"`): before Lead plans (the `codeContext` call, `src/squad-host.ts:63-66`), if the checkout's HEAD commit differs from the commit recorded at the last build or refresh, and `codegraphRefreshMinutes` passed since the last attempt, a refresh runs in the background with `codegraph sync -q <folder>`; the plan uses the index as it is, not waiting. At most one build or refresh per folder at a time (a map beside `CodegraphPauses`, `src/squad-codegraph.ts:147-157`); a slow one that times out pauses like a slow query does (`:152`).
- **Cost, stated and checked.** CPU and disk on the person's machine; 33 s and 34 MB for 249 files on this repository (CodeGraph 1.6.2; larger repositories cost more). The first change records the build's duration and index size on the Project tab so the reviewer sees the cost; no number is assumed here.
- **Safety.** Never in an untrusted workspace (precedent: `src/squad-settings.ts:135`, `:241`). It runs the person's own `codegraph`, not a command from a workspace file, so the command agreement (`src/command-agreement.ts`, which names the setting lists it covers, e.g. `checksSetting` at `:18`) is not used **[Inference]**; the reviewer confirms (open question 2). The index must not appear in `git status` of the user's checkout: CodeGraph ignores what is inside `.codegraph/` but not the folder itself (its `.gitignore` shows as untracked), so xDev adds `.codegraph/` to `.git/info/exclude` (a local file, not tracked) once, only when `git status` would show it, never to `.gitignore` or a tracked file.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.codegraphIndex` | `"off" \| "ask" \| "auto"` | `"ask"` (the note and the command; nothing runs by itself) | application |
| `xdevAi.squad.codegraphRefreshMinutes` | integer, min 5, max 1,440 | 30 | window |

**Options turned down.** Index inside each worktree (a copy per run; the prompt says paths point to the main checkout, `src/squad-run.ts:714`). Refresh at every step or every plan unconditionally (cost with no change). A git hook (writes into the user's repository configuration). Shipping CodeGraph inside xDev (size and licence **[Unverified]**). Blocking the plan on the build.

**Files and symbols.** `src/squad-codegraph.ts` (`indexState(folder)`, `buildIndex`, `refreshIndex`, a runner like `exec` `:10-15` with the build command from the CLI's help); `src/squad-host.ts` (`codeContext` `:63-71`, `codegraphRoot` `:73-75`); `src/squad-preflight.ts` (a `codegraph` note code in `PreflightCode`, `:13` per the token spec); `src/squad-plan.ts` (`checkSetup`); `src/extension.ts` (command **[Unverified]** where commands are registered); `package.json` (command, settings); `CHANGELOG.md`.

**Acceptance checks.** `test/squad-codegraph.test.cjs` (stand-in `Exec`, as the file's existing tests, **[Unverified]** their exact shape):
1. A folder without `.codegraph` and a working executable stand-in gives the preflight note; with `codegraph: false`, no executable, or an untrusted workspace, no note.
2. `ask`: no process starts without the command. `auto`: one build starts at the first plan; the plan's `codeContext` returns without it within the time budget.
3. Refresh does not start when HEAD equals the recorded commit, nor within `codegraphRefreshMinutes` of the last attempt; starts when both allow; only one runs per folder at a time.
4. A build that exceeds its limit or is cancelled by the signal leaves the previous index state, clears the running flag and says so.
5. A build never runs in a worktree path (assert the `cwd` is the main folder).
6. `.git/info/exclude` gets one `.codegraph/` line once when CodeGraph does not exclude it itself; no tracked file is changed.
7. A failed build or an unknown CLI never fails a plan.

**Open questions (decided).** 1. The commands are those of Step 0 item 6; a missing index is built with `init -y`, an existing one refreshed with `sync -q` under `auto`, and `index` is used only from the command as a "Rebuild" choice when an index exists. 2. With `auto` a refresh needs no per-folder yes: choosing `auto` (application scope) is the yes. 3. Every folder that `codegraphFolder` gives for the project's repositories (the repository's own folder when it has no index yet) is built and refreshed, one at a time, never a worktree path. The Project tab shows the last build's duration and the index size (kept in memory for the window).

### D3. Plan templates

**Design.**

- **What a template is.** A reusable plan shape from a delivered plan, adapted by Lead, not run as it is: `{ id, name, when, request, tasks: [{ role, brief, model?, effort? }], parallel?, repos?, stats: { uses, delivered, medianCostUsd? }, source: { run, time }, updated }`. `when` is one to three sentences saying what kind of request it fits (at most 300 characters). Tasks are at most eight, each brief at most 4,000 characters (the limits of a plan, `src/squad-plan.ts:238-248`).
- **When a template can be saved.** Only from a run that was **delivered**: its trees are `merged` or `pushed` (`src/squad-types.ts:210-211`), the run is `done`, and its last check state is "checked" (CHANGELOG 0.40.0). The action is the person's: **Save as template** on the run, and `xdev_squad_template_save` over MCP, which asks the user first like the other writing tools. It is never saved automatically: a run that ended well after many request-changes steps is not a good shape. The tasks are taken from the steps that are not `feedback` and not `resolves` (`src/squad-types.ts:178-185`), with the brief the step has now (it can have been edited at start, `src/squad-run.ts:610`; **[Inference]** the original plan brief is not kept separately).
- **Where it is stored.** A new `SquadTemplates` store beside `SquadMemory` (the same `Memento` pattern, key `squadTemplates.v1`, at most 50, text limits above). Turned down: artifacts (a shared limit of 100 and the 20 newest listed to **every** worker, `src/squad-artifacts.ts:177-182`), task skills (every skill is sent to Lead whole in `standing`, `src/squad-chat.ts:277`, so many templates would grow every Lead prompt). Sync: not in this change (templates hold task text; open question 3).
- **How Lead finds one.**
  - *Phase 1, inject.* At Lead's turn the request is scored against `name`, `when` and the tasks' text with the same word-overlap scoring as D1 (`selectNotes`' word part); the best one, at most 3,000 characters, goes into Lead's input as `template: { name, when, tasks }` with one sentence in Lead's system text: "A template is a plan that worked before; adapt it to this request, change what differs, and name it in the reply. Do not copy briefs that do not fit." Nothing is injected below a score threshold. A plan that comes from a template records `template: <id>` on the plan and the runs. **This adds input tokens to Lead; it does not shorten Lead's output.**
  - *Phase 2, reference.* Lead may return `use_template: { id, params: [{ task, change }] }` and Squad expands it to the plan; this is where output tokens could fall. It needs a validated expansion and a way to refuse an expansion that no longer fits (repository renamed); it is built only if phase 1 measures well.
  - *MCP leads.* `xdev_squad_templates` lists (id, name, when, stats) and returns one by id; `xdev_squad_submit_plan` accepts `template: id` for the record.
- **Evidence.** Plan caching (arXiv 2506.14852, per the request) and playbooks (Devin, per the request) are **[Unverified]**: not read here, and no saving of either is assumed. The design makes no claim from them.
- **What can go wrong.** A stale template (the code moved on); a template that carries a brief with file paths that no longer exist (Phase 1 only shows it; Lead is told to check); a template nobody reuses. `stats.uses` and `delivered` after each use let the person delete one; the store shows the last use.
- **Settings.**

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.templates` | `"off" \| "suggest"` | `"off"` until phase 1 is measured | window |

**Options turned down.** Save every approved plan (no outcome signal). Run a template without Lead (a request never matches exactly). Embeddings (as D1). A skill per template (grows every Lead prompt). Store in the team git repository (shares task text across people before anyone asked).

**Files and symbols.** `src/squad-templates.ts` (new: `SquadTemplates`, `templateFromRun`, `scoreTemplates`); `src/squad-chat.ts` (Lead's `standing`/input `:277-289`, system text `:276`); `src/squad-plan.ts` (`template` on the plan; `submitPlan` `:232-313`); `src/squad-types.ts` (`Plan.template?`, `RunRecord.template?`); `src/mcp-squad-project.ts` **[Unverified]** (where project-level tools live; `xdev_artifact_save` is there per the token spec) and `src/mcp-squad-run.ts`; `media/squad-chat.js` (the button); `package.json`; `CHANGELOG.md`.

**Acceptance checks.** New `test/squad-templates.test.cjs`:
1. `templateFromRun` on a delivered run (a merged tree, `done`, checked) with an Implement, a feedback step and a Tests step gives two tasks (the feedback step is left out) with the current briefs, models and efforts.
2. A run that is not delivered, or not checked, or has a `resolves` step only, is refused with a reason.
3. The store keeps at most 50, refuses a brief over 4,000 characters and a ninth task, and an existing name replaces its template (version up), as artifacts do.
4. `scoreTemplates` picks the template whose `when` shares the request's words; below the threshold none; ties are broken by `delivered` then `updated`.
5. With `templates: 'suggest'`, Lead's input has `template` (at most 3,000 characters) and the system text has the one sentence; with `off`, neither (the existing Lead tests unchanged).
6. A plan made after a template turn carries `template: id`; `stats.uses` goes up once per approval, not per turn.
7. `xdev_squad_template_save` asks first and refuses an undelivered run; `xdev_squad_templates` returns no brief text over the limit.
8. A state file from before loads.

**Open questions.** 1. Phase 2 yes or no? 2. Who may save: any member, or only the person who approved the delivery? 3. Is syncing templates through the team repository wanted later, and under what review? 4. Should a run's original plan be kept (so a template takes the briefs as planned)?

---

## Settings added by this document

All **proposed**; nothing is declared in `package.json` yet.

| Name | Type | Default | Scope | Feature |
| --- | --- | --- | --- | --- |
| `xdevAi.squad.stepChecks` | `off \| report \| fix` | `off` | window | A1 |
| `xdevAi.squad.maxFixRounds` | integer 1–5 | 2 | window | A1 |
| `xdevAi.squad.escalateOnRetry` | `off \| effort \| effort+model` | `off` | window | A2 |
| `xdevAi.squad.escalationMaxEffort` | effort level | `high` | window | A2 |
| `xdevAi.squad.escalationModels` | string array | `[]` | window | A2 |
| `xdevAi.squad.gateModel` | string | `""` | window | A3 |
| `xdevAi.squad.gateEffort` | effort level or `""` | `""` | window | A3 |
| `xdevAi.squad.takeoverHandoff` | `none \| summary` | `summary` | window | B1 |
| `xdevAi.squad.takeoverCopySession` | boolean | `false` | application | B1 |
| `xdevAi.squad.maxContinues` | integer 0–5 | 2 | application | B2 |
| `xdevAi.squad.stablePrompt` | `off \| prompt \| prompt+flag` | `off` | window | C1 |
| `xdevAi.squad.workerAdvisors` | object by role | `{}` | window | C2 |
| `xdevAi.squad.memorySelection` | `recent \| relevant` | `recent` | window | D1 |
| `xdevAi.squad.memoryChars` | integer 500–12,000 | 3,000 | window | D1 |
| `xdevAi.squad.codegraphIndex` | `off \| ask \| auto` | `ask` | application | D2 |
| `xdevAi.squad.codegraphRefreshMinutes` | integer 5–1,440 | 30 | window | D2 |
| `xdevAi.squad.templates` | `off \| suggest` | `off` | window | D3 |

"Window" is VS Code's default scope, which a project file can set; "application" cannot be set by a project file (the reason the token spec gives for `taskBudgetMaxUsd`). `maxContinues` has application scope for the same reason, a decision of the spec review: each continue spends again. Defaults that change what a worker does or spends are `off` until measured, as in the token spec; only A3 (an empty default that changes nothing), B1 `summary` (no call, at most 3,000 characters) and B2 (an offer that the person takes) change a run by default.

## Rollout

One branch per feature, each starting with its acceptance checks as failing tests, each with its own `CHANGELOG.md` line under Unreleased. Step 0 first (a person with the CLI and docs; answers go into this document). TS-1 is a precondition for every measure. Checks marked in "How to measure" need a real account and are not part of `npm test`. Order as in "Order of expected effect". Features that depend on a Step 0 answer (B1 session copy, C1 flag, C2, D2) are not built until their answer is written here.

## Files changed by this document

Only `docs/specs/2026-12-13-squad-ai-efficiency-design.md`. No code and no setting is changed.

## Choices the reviewer must make

1. **Scope and order.** Ten features is a large queue. Is the build order above right (A3, B2, A1, A2, C1, B1, D1, D2, C2, D3), or should some be dropped now: C2 (unverified and experimental), D3 phase 2, B1 session copy?
2. **Defaults.** Accept: `stepChecks`, `escalateOnRetry`, `stablePrompt`, `memorySelection`, `templates` off until measured; `takeoverHandoff` `summary` and `maxContinues` 2 on by default?
3. **Spending without a person (A1, A2).** With approver `ai` or `ai+human`, may `fix` start worker turns by itself, up to `(1 + maxFixRounds) × workerBudgetUsd` per step? And with approver `human` it stays a report. Accept?
4. **A1 and the run's check state.** Keep the step-level check separate from `record.verify` (this design), or let the last step's check count for the run?
5. **Cross-account session copy (B1 level 2).** It moves a transcript between accounts, possibly of different organizations. Allow it as an opt-in application-scope setting, or never build it and keep level 1 only?
6. **What a continue does (B2).** Continue by default after timeout and budget stop, with Start over as the exception, as designed? A budget stop may stop again at once.
7. **Who runs CodeGraph's build (D2).** Is `ask` (a note and a command) the right default, and is `auto` acceptable at all, given it runs the person's own `codegraph` in their checkout in the background?
8. **Step 0.** Who reads the Claude Code and CodeGraph documentation and runs the six checks, and before which feature? Without them the designs for B1 level 2, C1's flag, C2 and D2 stay unbuildable.
9. **Measure.** May the measure runs spend real money on a real account (3 runs per arm, ten tables rows, about 100 runs in all **[Speculation]** on count)? Which fixed tasks go into the repository's fixtures?
10. **Claims.** As in the token spec: a saving is reported only from the measure above (and, for D1, the unit-level fixture), never from this document.
