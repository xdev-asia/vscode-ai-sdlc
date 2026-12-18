# Squad run: one review at the end, and a commit message for the whole run

Status: **draft, waiting for the reviewer.** The reviewer approved the spec plan (A and B below) on 2026-12-16, then asked Lead to choose the open questions ("bạn suy nghĩ xem nào hướng nào phù hợp"); Lead's choices are under Decisions. Nothing here is built. Code follows after the reviewer approves this spec and the plan (`docs/sdlc-standard.md`).

Read from: `main` at `8d66e0f`. A claim about current behaviour cites `file:line` and was read in that file. **[Inference]** is a conclusion drawn from what was read; **[Unverified]** was not read in the code.

## Problem

Both came up in the T5 run `7f01aecd` (PR #107, released in 0.44.0).

**A. The commit of a run names only its last Implement step.** When a run closes, Squad commits each worktree once (`closeRun`, `src/squad-run.ts:1825-1839`) with `commitMessage()` (`:1819-1822`). That takes the message of the **last** Implement step that wrote one in that repository, else the run's name. A run whose first steps wrote the server and pages and whose last Implement step wrote the docs is committed as "Document OIDC sign-in and add the optional cluster config" (commit `56ca645` of the T5 run). The person then has to rewrite the message by hand.

**B. With the AI approver, a review that asks for changes stops the run.** After a step, `runStep` runs the checks, then the AI review (`gateStep`, `src/squad-run.ts:814`). It starts the next step only when the approver is `ai` and the verdict is `pass` (`:815`). In practice the per-step reviews of a long run often return `changes` for things a later step of the same plan does: in the T5 run, steps 0 to 4 each returned `changes`, mostly for work that the next planned step covered. The reviewer asked: "cho chạy hết đi rồi review 1 lần" (let it all run, then review once). Today that means starting every step by hand and paying for a review of each one, about $0.75 to $1.50 each in that run.

## Goal

1. A run's commit says what the whole run did, without a rewrite by hand.
2. A new approver, `ai-end`, runs every step of a run one after another, with no AI review between them, and reviews once at the end. The review at the end sees the whole change.
3. Everything that stops a run today for a reason other than the review still stops it: a blocked step (a question), a failed step, checks that still fail after their fix rounds, a usage limit with `onUsageLimit: stop`. Merging, pushing and deploying still wait for a person.

## Non-goals

- A change to `human`, `ai+human` or `ai`. Each keeps its behaviour.
- A worker that commits. Workers still leave the changes staged and report a message (`src/squad-run.ts:1223`).
- A commit per step. A run is still one commit per repository.
- Fixing the review's findings by itself. The run stops after the final review; the person (or Lead) sends the fixes back with Request changes, as today.
- Runs that outlive a reload of the VS Code window. A worker is a child process of the window **[Inference]**, and keeping it alive is a separate design.

## Design

### A. The commit message of a run

`commitMessage(chat, record, tree)` (`src/squad-run.ts:1819`) changes as follows. "The messages" are the `commitMessage` of the Implement steps that are `done` and work in that tree, in step order, as today's filter finds them (`:1820-1821`).

| The messages | The commit message |
| --- | --- |
| none | the run's name, as today |
| one | that message, as today |
| two or more | the **first** message whole (subject and body), then a paragraph `Also in this run:` with one line `- <subject>` for the subject of each later message whose subject differs from every line already listed |

The configured trailers are still added once at the end (`withTrailers`, `src/squad-worker.ts:1031`). Trailer lines inside a step's message stay out of the list, because only subjects are listed.

Example from the T5 run (steps 0, 1, 3, 4 and the fix step wrote messages):

```
Wire OIDC sign-in into the operations server (T5 parts 1, 3, 4, 7)

<body of step 0>

Also in this run:
- Wire break-glass, re-check entries, security push and the access record
- Add the OIDC pages: Truy cập, waiting card, owner locks, offer links
- Document OIDC sign-in and add the optional cluster config
- Fix the review findings of T5 sign-in: email case, timing, merged re-checks, pages
```

[Inference] The first Implement step usually carries the main change of a plan. The run's name is not used as the subject: it comes from the request to Lead (`runName`, `src/squad-types.ts:943`), which is an instruction, not a commit subject; in the T5 run it read "T5 OIDC sign-in, everything left after part 1 (PR #105, merged in 0.43.1) in one run and one pull request, as the user asked: …". The workers' messages follow `xdevAi.squad.commitConvention` or the repository's `git log` (`package.json:1608`).

The description of `xdevAi.squad.commitConvention` (`package.json:1608`) says "Squad commits a run with the message of its last Implement step"; it changes to describe the table above.

### B. The approver `ai-end`

`approvers` (`src/squad-types.ts:121`) gains `'ai-end'`. In `runStep` (`src/squad-run.ts:797-826`), after a step ends `done` and its checks pass (or there are none):

1. If the approver is `ai-end` and a later step of the run is still to run, **skip `gateStep`** and start the next step, as `ai` does after a passing review (`:816-824`). The chat says, once per step: `<role>: done. No review now (approver ai-end); the run is reviewed once at the end.`
2. If the approver is `ai-end` and this is the **last** step to run (`currentStep` is `-1` after it), run `gateStep` once. Its evidence is already the whole run's change, because `gateChanges` reads the worktree's uncommitted changes (`:1430`), and these hold every step of the run **[Inference]**. Its system text adds one sentence: `This is the only review of the run: judge the whole change against the request, not only this step.` The verdict is kept on that step as today (`:1487`).
3. Then the run closes as today (`afterStep`, `:1810-1813`). A `changes` verdict does not reopen anything: the person reads it and uses Request changes, which adds an Implement step and reopens the run (`xdev_squad_request_changes`).

What still stops an `ai-end` run, unchanged: a step that ends `blocked` or `failed` (`:800`, `status !== 'done'`), checks that still fail after `maxFixRounds` (`:803-805`), a next step with no worktree (`:821`), a usage limit with `onUsageLimit: stop` **[Inference]**.

A plan whose last step is a **Review** step: that Review step runs as a step like any other (it writes a report and changes nothing). The final `gateStep` still runs after it, and its evidence includes the Review step's summary. Why it is kept: in the T5 run the gate after the Review step cost $1.28 and found three deviations from the spec that the Review step had missed, one of them medium (an owner without a password could not set one on the page, spec part 5).

Where `ai-end` shows:

| Place | Change |
| --- | --- |
| `src/squad-types.ts:121` | `['human', 'ai+human', 'ai', 'ai-end']` |
| `src/squad-plan.ts:410` | the error lists the four values |
| `src/squad-html.ts:46-50` | a fourth option: `AI: run every step, review once at the end` |
| `media/squad-chat.js:88-92` | the text for `ai-end`: `You start the first step. Every step then starts the next with no review between them; Lead's account reviews the whole run once at the end. A question, a failed step, or failing checks stop and wait for you. Merging always waits for you.` |
| `media/squad-chat.js:533` | `'ai-end': 'AI reviews at the end'` |
| `src/project-setup.ts:40` | the options list the four values |
| `package.json` `xdevAi.squad.approver` | enum and `enumDescriptions` gain `ai-end` |
| `server/store.cjs:129` | `oneOf(..., ['human', 'ai+human', 'ai', 'ai-end'], ...)`, so the operations web shows it and does not drop it |
| `src/mcp-squad-run.ts:61` | none: the enum is built from `approvers` |

`xdevAi.squad.approver` may be set to `ai-end` as the default for new runs, like the others.

## What it changes for cost

[Inference] For a run of n steps with checks, `ai-end` pays for one review instead of n. In the T5 run the five per-step reviews of steps 0 to 4 cost $5.57 (by the reviews' own `costUsd`). The final review reads a larger diff, so it may cost more than one per-step review.

## Files

| File | Change |
| --- | --- |
| `src/squad-run.ts` | `commitMessage` (A); `runStep` skips the gate until the last step for `ai-end`, and the sentence for the final gate (B) |
| `src/squad-types.ts` | `approvers` |
| `src/squad-plan.ts` | the error text |
| `src/squad-html.ts`, `media/squad-chat.js` | the option and its texts |
| `src/project-setup.ts` | the options |
| `server/store.cjs` | the accepted approvers |
| `package.json` | the `approver` enum and descriptions; the `commitConvention` description |
| `CHANGELOG.md` | under Unreleased, two Changed/Added lines |

## Tests

- **A**, a unit test of `commitMessage`: no message gives the run's name; one message is kept whole; three messages give the first whole and two `- <subject>` lines; a repeated subject is listed once; a step in another repository is not listed; the trailers are added once at the end.
- **B**, with the fake worker host of the existing Squad tests (`test/squad-claude-workers.test.cjs`, `test/squad-checks.test.cjs`):
  - a three-step `ai-end` run starts each step after the one before with no gate call, then calls the gate once after the last step;
  - the final gate's system text has the sentence about the whole run;
  - a step that ends `blocked` stops the run, and so do checks that fail after their fix rounds;
  - `ai` still stops at a `changes` verdict (no regression);
  - `approve` accepts `ai-end` and refuses an unknown value with the four names;
  - the operations web keeps `approver: 'ai-end'` in a picture (`server/store.cjs`).

## Decisions

Chosen by Lead on 2026-12-16 at the reviewer's request; the reviewer approves or changes them with the spec.

1. **The subject of a run's commit** is the first Implement step's subject, with the later steps listed under it (part A). Not the run's name, which is the request to Lead.
2. **A plan that ends with a Review step under `ai-end`** still gets the final AI gate (part B), for the reason measured in the T5 run.
3. **The name** is `ai-end`. `ai-batch` could be read as approving many items at once, which is Approve all (`docs/specs/2026-12-15-approve-all-design.md`).
