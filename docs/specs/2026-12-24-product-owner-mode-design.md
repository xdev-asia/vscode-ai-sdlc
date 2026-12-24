# Product owner mode design

Status: approved by the reviewer on 2026-12-24, with the recommended answer to each of the four questions at its end. The reviewer asked for it on 2026-12-23: they give the idea and settle it, and the agents carry it out as one team. The code plan is `docs/specs/2026-12-24-product-owner-mode-plan.md`.

Read from `main` at `834370c`. A claim about current behaviour cites `file:line`. **[Inference]** marks what was not read in the code or tried.

## Goal

A person writes an idea, settles the requirements, and next hears from the team when a Release draft is ready or something needs them. It works with one Claude account.

## What stands in the way today

| Gap | Source |
| --- | --- |
| Auto approve also approves Requirements, unless its writer says it is not done. A draft with open questions passes. | `src/squad-auto.ts:75-79` |
| There is no way to answer a draft. "Draft again" sends the same brief, without the earlier draft or a comment. | `src/squad-workflow.ts:259-285` |
| After a person approves a stage, nothing starts by itself. | `src/squad-messages.ts:374` |
| The AI review needs another account than the step's. With one account the run stops after Implement. | `src/squad-run.ts:1418-1428` |
| A review that asks for changes stops the run at once. | `src/squad-run.ts:815-817` |
| A plan that cannot be read stops the work and does not say why. About 1 in 22 plans did in a trial on 2026-12-23. | `src/squad-plan.ts:273-275` |

## Non-goals

- Merge, push, deploy, Release and deletions without a question. They ask as they do today.
- Several ideas at once. A workspace has one workflow (`src/squad-workflow.ts:46`).
- Telegram, and ideas or answers sent from a phone. They get their own spec.
- OpenWiki. It gets its own spec.
- Lead answering a worker's question. A blocked step asks the person, as today.

## Design

### 1. One switch with three values

`xdevAi.squad.autoApprove` becomes a choice. It keeps its scope (`machine`) and its lock for MCP clients.

| Value | Who approves what |
| --- | --- |
| `off` (default) | As today: the person approves each gate |
| `afterRequirements` | **Product owner mode.** The person approves Requirements and Release; reviews and checks pass the rest |
| `all` | As auto approve works now: only Release waits |

Version 0.44.0 does not have the setting, so no release holds the yes/no form. `true` is still read as `all`, for computers that run a build of `main`.

In the code, `autoApprove` stays true for both values, and a new option `requirementsWait` marks the second. `whyPerson` then answers "You approve the requirements." for that stage, which covers the automatic approval and both MCP confirmations at once.

### 2. The requirements are written for the person

In this mode the Requirements draft has four parts, in plain words and without file names:

1. What will be different for the user, in two or three sentences.
2. `REQ-n` lines with acceptance criteria, as today.
3. What is out of scope.
4. At most five questions, each with Lead's recommended answer:

```text
Q-1: Should an expired link show the sign-in page or an error?
Recommended: the sign-in page, with a line that says the link has expired.
```

The Workflow tab shows each question with its recommendation and a field for another answer. Below are two buttons:

- **Send back** asks for a new draft. The request holds the earlier draft, the answers, and a comment of up to 2,000 characters.
- **Approve and start** approves. A question without an answer takes the recommended one. One without a recommendation has to be answered first, wherever the yes is given.

The settled answers are kept as `workflow.decisions`, each with who settled it: the person, or Lead's recommendation. Design and Plan get them as a list of their own, because Plan reads only the `REQ-n` lines of the approved text (`src/squad-workflow.ts:377`).

### 3. The team goes on after the yes

When a person approves Requirements in this mode, Design starts, and the stages go on as they do under auto approve. This holds for a yes in VS Code, on the daemon's page and on the operations web. It does not hold for a workflow that an MCP client drives, because that client asks for each stage itself.

### 4. Review with one account

When Lead's account is also the step's account, the review runs on it, in a new session. The reviewer gets the brief, the diff and the results of the checks, as it does today, and not the worker's conversation.

- It applies in `afterRequirements` only. `off` and `all` keep today's rule, which the reviewer confirmed for auto approve on 2026-12-22.
- The gate records `sameAccount: true`. The run shows "AI review (same account)", and the evidence file counts these reviews.
- **[Inference]** Such a review misses more than one by another model, because writer and reviewer share the same blind spots. The checks of the project stay the harder gate: without a check command, Verify stops and waits for the person.

### 5. One more try before asking the person

- **A review asks for changes:** the step runs once more in its session, with the reason as its task. Checks and review follow again. A second "changes" waits for the person. A review that failed to run is not a request for changes and waits at once.
- **A plan cannot be read:** Lead is asked once more and told what was wrong. After a second failure the chat shows the reason.

Both apply in `afterRequirements` only, and the extra try stays under `xdevAi.squad.stepMaxUsd`.

### 6. What the person sees

The top of the Workflow tab, in VS Code and on the daemon's page, has one card:

| State | Card |
| --- | --- |
| No workflow | "What is your idea?", a text field, **Start**. Requirements are drafted at once. |
| Requirements ready | The document, the questions, **Send back**, **Approve and start** |
| Working | The stage, who works, the cost so far, **Stop** |
| Something needs them | What happened in one sentence, and the one button that goes on |
| Release draft ready | Each requirement with its state, the checks, the reviews and how many were on the same account, the cost, and links to the diff and the evidence file |

Design, plan and run stay where they are today, one click away.

### Options turned down

| Option | Why not |
| --- | --- |
| A second setting beside auto approve | Two switches could contradict each other |
| Let the person approve the Design too | It is technical, and the reviewer wants to decide the idea |
| Skip the review when there is one account | Then only the checks would read the code |
| Try again until the review passes | It spends without an end, and two agents can disagree forever |
| Stop at every open question | A recommended answer lets the person settle all of them with one press |

## Files and symbols to change

- `package.json`: the setting and the command's title.
- `src/squad-types.ts`: `approvalSettings`, `SquadOptions.requirementsWait`, `StepGate.sameAccount`; `src/squad-settings.ts`: `approval`.
- `src/workflow.ts`: `parseQuestions`, `Workflow.decisions`, the evidence file.
- `src/squad-workflow.ts`: `stageRequest`, `startStage`, `planStage`, `approveStage`; `src/squad-auto.ts`: `whyPerson`, and going on after a person's yes.
- `src/squad-run.ts`: `gateStep` and the loop after it; `src/squad-plan.ts`: `recordPlan`; `src/squad-chat.ts`: the second request to Lead.
- `src/squad-auto-switch.ts`: the choice and its text; `src/squad-messages.ts`, `media/squad-workspace.js`, `media/squad-chat.js`: the card.
- `docs/sdlc-standard.md`, `README.md`, `CHANGELOG.md`.

## Acceptance checks

`npm test` and `npm run test:host` pass, with tests that show:

1. `off` and `all` behave as before; `true` is read as `all`; a project's settings file and `xdev_settings_set` cannot change the value.
2. An idea leads to a Requirements draft that waits, also when it has no questions and when an MCP client asks for the approval.
3. **Send back** gives a new draft whose request held the earlier draft, the answers and the comment.
4. Approving with no answer keeps the recommended ones as decisions; a question without a recommendation refuses the yes, on the operations web too.
5. The requests of Design and Plan hold the decisions.
6. After that yes the workflow reaches a waiting Release draft with no other question, with **one** account. No merge, push or changelog commit happened.
7. Each review on the same account is a new session and is marked in the run and in the evidence file.
8. One "changes" leads to one more try, a second one waits, and a failed review waits at once.
9. An unreadable plan is asked for once more; after the second the reason is shown.
10. A failing check, no check, a blocked step, Stop, and turning the switch off each end it.
11. The card shows each of its five states, in a VS Code window and on the daemon's page.

By hand, once: a small idea with the real Claude Code and one account, from the idea to the Release draft, with the time, the cost and every stop written down in the pull request.

## Open questions

1. **Review on the same account?** Recommended: yes, marked as in part 4. Otherwise a person with one account has to review each step.
2. **Unanswered questions take the recommended answer?** Recommended: yes, and the record says so. The other way is that every question must be answered before the yes.
3. **One more try after a review asks for changes?** Recommended: one. None costs less and asks the person more often.
4. **Order of the next parts?** Recommended: this mode, then approvals in Telegram, then OpenWiki, as in Phase P of the roadmap.
