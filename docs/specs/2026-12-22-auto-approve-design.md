# Auto approve design

Status: approved by the reviewer on 2026-12-22, with the recommended answer to each of the three questions at its end. The reviewer asked for automatic approval without a confirmation, and chose the scope "stages and MCP too; merge, push, deploy, Release and deletions still ask". The code plan is `docs/specs/2026-12-23-auto-approve-plan.md`.

Read from `feat/w1-squad-in-daemon` at `78fb084`. A claim about current behaviour cites `file:line`. **[Inference]** and **[Unverified]** mark what was not read in the code.

## Goal

One switch, off by default. With it on, a change goes from the first draft to a Release draft that waits, with no question on the way, as long as every review and check passes.

## What exists today

| Gate | Today | Source |
| --- | --- | --- |
| Plan from Squad's Lead | Starts by itself with `planApproval: auto` | `src/squad-chat.ts:389-409` |
| Next step of a run | Starts after a passing AI review with approver `ai` | `src/squad-run.ts:812-815` |
| Plan or step from an MCP client | xDev shows no dialog; the client's own permission prompt is the yes | `src/mcp-squad-run.ts:59-65`, `:79` |
| Requirements and Design stages | Wait for a person | `src/squad-workflow.ts:124` |
| Build stage | Completes by itself when its runs finish | `src/squad-workflow.ts:546-560` |
| Verify stage | Waits for a person to run the checks and to approve | `src/squad-workflow.ts:138-143` |
| `xdev_workflow_request_approval` | VS Code dialog, or `xdev_confirm` | `src/mcp-workflow.ts:93-123` |
| `xdev_squad_approve_all` | VS Code dialog with the list, except in a Remote SDLC Review session | `src/mcp-squad-approve.ts:78-82` |

So the gaps are the stages and these two MCP confirmations.

## Non-goals

These ask as they do today, whatever the switch says:

- Merge, push, deploy, and a Release stage, which commits the changelog in every worktree.
- Every deletion: runs, worktrees, storage, chats, files, skills, artifacts, accounts.
- `xdev_settings_set`, the agreement to workspace commands, sign-in, bypass terminals, adding accounts.
- Anything sent to or asked of another person: team board requests, Notion.
- Claude Code's own "Allow once" prompt in a Remote SDLC Review session, and that session's refusal to start when a rule allows approval tools (`src/remote-review.ts:12-16`).

## Design

### The setting

`xdevAi.squad.autoApprove`: boolean, default `false`, scope `machine`, as `approveAllKinds` has. A project's settings file therefore cannot turn it on. It joins `lockedSetting` (`src/mcp-settings.ts:30`), so an MCP client can read it and never change it.

With it on:

1. `planApproval` counts as `auto`, and the default approver as `ai`. An approver chosen on a plan still wins. This is decided once, in `approvalSettings` (`src/squad-types.ts:272`), which `squad-tools.ts` then also uses for the approver it reads by itself today (`:155`).
2. A stage draft is approved when it is ready, and the next stage starts.
3. The two MCP confirmations in the table are answered yes, except for a Release stage or a batch that holds a merge.

### How the stages go on

A new `autoAdvance` in `src/squad-workflow.ts` runs after a draft is finished and after Build completes. It repeats:

- **Requirements, Design:** approve the draft through `approveStage`, then draft the next stage.
- **Plan:** ask Lead for the plan; the existing automatic start approves it and runs it.
- **Verify:** run the checks. All pass: approve. Any failure, or no check at all: stop. It never passes `override`.
- **Release:** write the draft and stop.

Every approval uses the same function as its button, so each refusal of today still holds. The older text-only workflow follows the same rules; its stage named Release stops too.

A draft that an MCP client submits is approved, but xDev does not start the next stage: that client is writing the drafts.

### When it stops

It stops and waits for the person when:

- a step is blocked, fails, or its review asks for changes;
- a check fails;
- a plan needs a choice, such as a repository;
- the person presses Stop or turns the switch off, which is read again before every approval;
- the window closes. It does not go on by itself after a reload.

Turning the switch on approves nothing that already waits. **Approve all** is there for that.

### What the person sees

- The command **xDev AI: Turn Auto Approve On or Off**. Turning it on shows one dialog with what will no longer ask, what still asks, and that each step spends without a question.
- While it is on, the Squad view shows **Auto approve is on** with **Turn off**.

### What is recorded

- The stage record gets `auto: true` with `by: 'auto'`, as the gate of an automatic plan has `auto` (`src/workflow.ts:207`). No person's name is written.
- The evidence file says "approved" and "automatic (setting)" for it, which stays different from a stage Squad completed.
- Each one writes an `auto_approve` audit entry with the kind and ids, never the draft.

### Options turned down

| Option | Why not |
| --- | --- |
| Merge, push, and deploy too | The reviewer kept them. They leave the worktree and are hard to undo. |
| Answer yes to every MCP confirmation | A client could then delete, change settings, or agree to commands on its own request. |
| A list of kinds, like `approveAllKinds` | More to understand. `planApproval` and `approver` already set plans and steps apart. |
| Approve Verify although checks fail | The checks are what replaces the person here. |

## Files and symbols to change

- `package.json`: the setting and the command.
- `src/squad-types.ts`: `approvalSettings`; `src/squad-settings.ts`: `approval`, `squadOptions`; `src/squad-tools.ts`: `autoApprove` and the approver at `:155`.
- `src/squad-workflow.ts`: `autoAdvance`, `approveStage`, `completeStage`; `src/squad-chat.ts`: the calls to it, with the `stops` count that `autoStart` uses.
- `src/workflow.ts`: `StageRecord.auto` and the evidence file.
- `src/mcp-workflow.ts`, `src/mcp-squad-approve.ts`: the two confirmations. `src/mcp-settings.ts`: `lockedSetting`.
- `src/squad-view.ts`, `media/squad-chat.js`: the command, the dialog, the banner.
- `docs/sdlc-standard.md`: a paragraph that with the switch on, gates 3 to 5 are passed by reviews and checks and gate 6 stays with the reviewer. `README.md`, `CHANGELOG.md`.

## Acceptance checks

`npm test` and `npm run test:host` pass, with tests that show:

1. Off: every gate waits as today, and no existing test changes its expectation.
2. On: a workflow goes from a Requirements draft to a waiting Release draft with no dialog. No merge, push, or changelog commit happened.
3. A failing check, no check, a blocked step, and requested changes each stop it.
4. Stop, and turning the switch off in the middle, end it before the next approval.
5. Turning it on leaves a draft and a plan that already wait untouched.
6. A value in a workspace's settings file does not turn it on, and `xdev_settings_set` refuses it.
7. `xdev_workflow_request_approval` approves a Design stage without a dialog and still asks for Release. `xdev_squad_approve_all` still asks when the list has a merge.
8. Merge, push, deploy, and each deletion tool still ask.
9. The stage record and the evidence file name no person; the audit log has one entry per approval.

## Open questions

1. **One account.** The AI review needs an account other than the one that did the step; otherwise the step waits (README, "Let AI approve steps"). With a single account the switch would stop after each step. Recommended: keep that rule and say so in the dialog when it applies. The other way is to go on without a review when the step's checks pass.
2. **When to build it.** The standalone server spec, decision 3, says no new Squad feature in the extension during W1. Recommended: an exception, built right after W1's step 0b-2 (settings and host), because most of this change is in files W1 does not move. The other way is after W1.
3. **This repository.** `CLAUDE.md` asks the reviewer to approve each spec and plan here. Recommended: that stays, so the switch is not used for work on this repository.
