# Product owner mode: the code plan

Status: approved by the reviewer on 2026-12-24, with choices 1 and 2 of the table. Choices 13 to 34 were made while the code was written and wait for the review of step 9. Branch: `feat/product-owner-mode`, from `main`; one pull request.

Source of truth: `docs/specs/2026-12-24-product-owner-mode-design.md` (**the spec**), its acceptance checks 1 to 11. Where the code asks for something the spec does not say, the choice is in the table below. Read from `main` at `834370c`.

## What the code says that the spec does not

1. **A Review worker cannot change files** (`src/squad-prompts.ts:17`). Running it again does not repair what it found, and nothing hands its findings to Implement by itself. Only a person does, with **Request changes** (`src/squad-merge.ts:278`).
2. **The review of a step has one word, "changes", for two things**: the work is not right, and the review itself failed (`src/squad-run.ts`, the `catch` in `gateStep`).
3. **A second round is made for failed checks only**: `StepFix` holds commands and their output, and its note says that checks failed (`src/squad-types.ts:226`, `src/squad-run.ts:236`). It also clears the first review from the step (`:882`).
4. **`requestChanges` refuses a run that works** (`requireRunIdle`), so the loop of a run cannot call it as it is.
5. **`parsePlan` knows why a plan is not valid and does not say it**: no JSON, a role twice, a brief over 4,000 characters, more than eight tasks (`src/squad-plan.ts`).
6. **An answer of Lead without tasks can be a question**, not a broken plan. Asking again would not help.
7. **Why the stages paused is only a chat line** (`pause` in `src/squad-auto.ts`), so a card cannot show it after a reload.
8. **A yes to a stage comes from seven places**, and all of them end in `approveStage` (`src/squad-workflow.ts:148`).

## Choices

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 1 | The review of a Review step asks for changes | Its findings go to Implement as one feedback step, the one **Request changes** adds. That step gets its own review, and the run goes on | To run the Review step again: it cannot repair anything |
| 2 | A Review step that did its work and found a fault | In this mode the reviewer is told to answer "changes" when a finding has to be repaired. [Unverified] how often a model follows it; the run by hand will show it | To pass it, since the review was done well: nobody would repair the fault |
| 3 | How many more tries | One for each planned step. A feedback step gets none, so a run cannot grow without end | A count for the whole run: one hard step would use it up |
| 4 | The step kept no session, or `stepMaxUsd` leaves no room | It waits for the person and says why, as a fix round does | To start over with the whole task |
| 5 | The first review of a step that got a second try | Kept on the step as `reviews`, and shown under the last one | The chat line alone |
| 6 | A review that failed to run | Marked `failed`, and it waits at once | To read its text |
| 7 | Lead answers the Plan stage without tasks | Its question waits for the person. Only an answer that is no valid plan is asked for again | To ask again each time |
| 8 | Where the stages go on after the person's yes | At the end of `approveStage`, for a yes to Requirements by a person, in this mode, in a workflow that no client drives | In each of the seven places |
| 9 | What the card shows | Worked out from what is saved, by one function `ownerCard`; no text of its own is saved | To save each pause: it could outlive its reason |
| 10 | Questions in the draft | Read by `parseQuestions` from the text that is approved, so an edit by the person counts. More than five: the first five are shown, the rest stay text | A second document |
| 11 | A draft from an issue or a Spec Kit spec | It waits too, and has no questions unless its text does. **Send back** makes Lead write it for the person | To approve it: the spec says the person settles the requirements |
| 12 | `Turn on` in the page and the command | One list with the three values, then the dialog of today with the text of the chosen one | Two switches |
| 13 | The form of the setting | A string. Only the yes/no value `true` is read as `all`; the text "true" is not | To accept every spelling |
| 14 | Changing from one of the two modes to the other | It asks again, with the text of the new one. On the page, **Turn on** opens the list and **Turn off** turns off at once | To switch without a question |
| 15 | When the requirements wait | While no stage is approved yet, whatever the first stage is called. The chat says "The requirements are ready…" and does not call it a pause | To look for the name "Requirements" |
| 16 | Answers given with **Send back** | Kept at once as decisions. They count for the same question in the next draft: a blank field takes that answer, else the recommended one | To ask for them again |
| 17 | A yes with an open question | Refused in this mode only; the other modes do not read questions | To refuse it in every mode |
| 18 | Limits | 1,000 characters for an answer and the newest 20 decisions, beside the 2,000 characters of the comment | No limit: a request to Lead has one |
| 19 | What **Send back** carries | The text as the person edited it. It needs an answer, a comment or an edit, and the earlier draft stays until the new one is there | To send Lead's text and lose the edit |
| 20 | Where the decisions stand in the plan request | Before the design, with up to 2,000 characters, so a long design does not push them out | After it |
| 21 | Which runs may be reviewed on the same account | Those whose AI approver comes from the switch. A run approved with an approver the person chose keeps the rule of two accounts. Without an account on Lead the step waits | Every run while the mode is on |
| 22 | The evidence file of other workflows | The count of the reviews is written only when one was on the same account, so the other files stay as they are | To write it always |
| 23 | A review without a verdict, or of changes that were cut | Counts as failed and waits at once | To read it as "changes" |
| 24 | How the extra try is kept | Not counted in `fixes`; saved in `fixPending`, so a try that was stopped goes on with what the review said. A step that merges gets none | To count it as a round for failed checks |
| 25 | What Implement gets from a Review step | The reason of the review first, then the summary of the step | The summary alone |
| 26 | Where Lead is asked for a plan again | In the Plan stage, also when a client asks for it, within `stepMaxUsd` | In every chat message |
| 27 | What a card needs after a reload | `planReply` (Lead's question at Plan) and `draftUsd` (the cost of the drafts) are saved on the workflow. The sentences of the card are not (choice 9) | To lose both on a reload |
| 28 | Where the card shows | In this mode only, with the stages behind **Show the stages** | In every mode: the spec keeps `off` and `all` as they are |
| 29 | A later stage that waits for the person | The card's own button approves it and goes on; a yes given elsewhere approves that stage alone | To go on after each yes, against choice 8 |
| 30 | Lead's question at Plan | Answered on the card, and kept as a decision | To send the person to Chat |
| 31 | The evidence link of the card | Shows the Markdown that would be written | To write the file first |
| 32 | A finished workflow | The card says "Released" and has **New idea**, which is the Reset of today and asks | To clear it by itself |
| 33 | A workflow that a client drives | A yes does not take it over. The card says that a client drives it, and its button takes over | To take it over with the yes |
| 34 | Buttons on the card | No forms: the daemon's page shows the view in a sandboxed frame without `allow-forms`, where Chrome sends no `submit` | To allow forms in the frame, which is not part of this work |

## Steps

Each step starts with its tests and ends with `npm test` green.

1. **The setting.** The three values in `package.json`; `approvalSettings` with `requirementsWait`; `true` read as `all`; the switch and its dialog. Tests: `squad-auto.test.cjs`, `squad-auto-switch.test.cjs`, `view-messages-ask.test.cjs`. Check 1.
2. **Requirements wait.** `whyPerson`, and the MCP confirmations through it. Tests: new `test/owner-mode.test.cjs` on `test/auto-flow.cjs`. Check 2.
3. **Questions and answers.** `parseQuestions`, `Workflow.decisions`, the text Lead gets in this mode, **Send back**, the refusal of a yes with an open question, the decisions in the requests of Design and Plan. Checks 3 to 5.
4. **Going on after the yes.** `approveStage` and `goOn`, for each place a yes comes from. Checks 6 and 10.
5. **Review with one account.** `gateStep`, `StepGate.sameAccount`, the run view, the evidence file. Check 7.
6. **One more try.** A review's reason in `StepFix`, the feedback step from inside a run, `reviews`, `failed`; the second request to Lead and the reasons of `parsePlan`. Checks 8 and 9.
7. **The card.** `ownerCard` in the snapshot, the page and its script; the browser test and a window suite of its own (`node e2e/run.cjs owner`). Check 11.
8. **Docs.** `README.md`, `docs/sdlc-standard.md`, `CHANGELOG.md`.
9. **Review** by an agent that did not write it; its findings repaired and tested.
10. **By hand:** a small idea with the real Claude Code and one account, in a temporary project. The time, the cost and every stop go into the pull request.

Steps 1 to 6 change files that build on each other, so they are done one after the other.

## Acceptance

Checks 1 to 11 of the spec, with `npm test`, the seven window suites and the browser test green. `off` and `all` keep every test they have; a test of today changes only where it names the old form of the setting or its button.
