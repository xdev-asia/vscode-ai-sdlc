# Auto approve: the code plan

Status: settled on 2026-12-23 with the recommended option of each choice, as the reviewer allowed on 2026-12-22. Branch: `feat/auto-approve`, from `feat/page-command-agreement`.

Source of truth: `docs/specs/2026-12-22-auto-approve-design.md` (**the spec**), its acceptance checks 1 to 9. Where the code asks for something the spec does not say, the choice is in the table below.

## What the code says that the spec does not

1. **`SquadChat.cancel` counts a Stop only while something works** (`src/squad-chat.ts`). Between two stages nothing works for a moment, and a Stop pressed there would be lost.
2. **A run keeps its approver.** With `ai` on the run, its steps go on although the switch was turned off (`src/squad-run.ts`).
3. **Lead's plan starts with the settings of the moment the request was sent** (`send` in `src/squad-chat.ts`), so a switch turned off while Lead plans would not count.
4. **A stage draft of a Claude Code role is its document, or its summary when it wrote none**, whatever status it returned (`draftStage`). A role that says it is blocked would have its question approved as the design.
5. **An issue or a Spec Kit spec brings the first Requirements draft** when the workflow starts (`startWorkflow`, `startWorkflowFromSpec`).
6. **`xdev_workflow_advance` and the `xdev_sdlc` tool of the chat ask Squad to do one stage** for a client that then reads the result. A stage started behind their back would take the next call's place.
7. **The page of the daemon has no command palette.**

## Choices

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 1 | Stop between two stages | It counts whenever everything is stopped, also with nothing at work | A Stop that is sometimes lost |
| 2 | The switch turned off while a run works | The run keeps a mark that the switch chose its approver. Off: the step that works ends, and the person starts the next one. A run whose approver a person chose goes on as today | To end the step that works: it is paid for |
| 3 | A draft of a role that says it is not done, or that wrote no document | It waits for the person, and the chat says why | To approve it: the spec stops at a blocked step |
| 4 | The first draft from an issue or a spec | Approved when the person starts the workflow in xDev, since it is ready then | To let it wait: the person would click Approve on the text they just chose |
| 5 | A workflow that an MCP client or an agent of the chat drives | What is ready is approved, and nothing is started: the rule the spec gives for a submitted draft, for each stage they ask for and for Verify after the Build that followed | To go on beside the client: both would write the next stage |
| 6 | Another window works on a run of the project | It stops and says so | To wait: the other window may take hours |
| 7 | Where the switch is on the page | A line on the Workflow tab, in VS Code too: **Turn on auto approve…** while it is off, and "Auto approve is on" with **Turn off** on the Workflow tab and in the chat while it is on | The Settings page alone: it would skip the dialog that says what no longer asks |
| 8 | After a yes that the person gives themselves with the switch on | Nothing starts by itself, as the spec lists only a finished draft and a finished Build | To go on: a person who approves by hand may want to look at each stage |
| 9 | A parallel plan with more tasks than `maxParallelRuns` | The runs that found no place start when the others have ended | To leave them ready: nobody starts them, and Build never ends |
| 10 | A second try of a draft that fails or is stopped | The draft from before stays, and it is not approved: only a draft that ended in this window just now is | To approve what is there: it may be the text the person wanted to replace |
| 11 | A client that asks for the approval of a draft whose role said it is not done | The person is asked, as without the switch | To answer yes: the spec stops at a blocked step |
| 12 | One account for Lead and the workers | The dialog names the roles whose steps will wait; with an account pool it goes by the pool | To count the accounts only: two accounts help nothing when Lead shares one |

These came from the independent review of the first version (2026-12-23). Each has a test in `test/squad-auto-waits.test.cjs`.

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 13 | The last step of a run, which closes the run whatever its review says | Build goes on to Verify only when that step has a passing review, or a person marked it done or skipped it. Otherwise the chat says why, and the checks wait for the person's click, which is their yes | To keep the run open: its commit and its records would change with the switch off too |
| 14 | A client that asks for Verify after such a review | The person is asked: the client is not the one who reads it | To count the client's request as a yes |
| 15 | A run that is not committed, was finished early, or has nothing done | It waits, as in 13 | To go on: the branch does not hold the work |
| 16 | A repository with a commit and no check, or checks from before the last change | Verify waits, by the rule that a run's own check state uses (`runCheckState`) | To count only that no check failed |
| 17 | Stop pressed while a run is committed or the next stage prepares | It counts from the moment the work began (`SquadChat.stopSignal`) | A count read after the commit |
| 18 | Whose choice the approver `ai` of a run is | The switch's, unless the caller says that a person or a client named it (`GateOrigin.chosen`). The page sends an approver only when the person touched the field | A mark that each caller must remember to set |
| 19 | A draft whose role is not done | The reason is saved with the draft, for every window and after a second try that fails | Memory of one window |
| 20 | A text (API) draft that is only a question | With the switch on the role is asked to start such an answer with `QUESTION:`, and that draft waits. [Unverified] how often a model follows it | To approve it as a document |
| 21 | A task of a parallel plan that is blocked, fails, or is sent back | The tasks that have not started wait | To start them all: a usage limit would fail each of them |
| 22 | `xdev_squad_plan` with `discard` | Asks, unless `planApproval` itself is `auto`, as before | To let the switch answer: it throws work away |
| 23 | Who drives a workflow | Saved in the workflow, so a client keeps it after the window opens again, until a person clicks | Memory of one window |
| 24 | The switch is off | A plan that starts by itself (`planApproval` `auto`) keeps the settings of the moment it was asked for, as before. One thing changes: a Stop pressed while the request still prepares now keeps the plan from starting too | The settings read again; a Stop that is lost there |

## Steps

Each step starts with its tests. Workers do not commit.

1. **The setting.** `xdevAi.squad.autoApprove` (boolean, `false`, scope `machine`) in `package.json`; `approvalSettings` returns `autoApprove`, and with it `planApproval: auto` and `approver: ai`; `lockedSetting`. Tests: `test/squad-settings-host.test.cjs`, `test/mcp-settings*.test.cjs`, a daemon project whose settings file sets it.
2. **What is kept.** `StageRecord.auto`, `RunRecord.autoApprove`; `completeStage`, the report, the evidence file ("approved", "automatic (setting)", and the reason no person is named), the Workflow tab. Tests: `test/sdlc-workflow.test.cjs`.
3. **Going on.** `src/squad-auto.ts` with `goOn(chat, ready)`; its calls after a draft, after the checks, after Build and at the start from an issue or a spec; Stop and the switch read before each approval and each start; the audit entry. Tests: `test/squad-auto.test.cjs` with the stand-in host of `test/sdlc-workflow.test.cjs`: checks 1 to 5 and 9 of the spec.
4. **Steps and plans.** The mark on the run, and `autoStart` reads the settings again. Tests in the same file.
5. **The MCP confirmations.** `workflow_request_approval` and `squad_approve_all`. Tests: `test/mcp-squad-approve.test.cjs`, `test/mcp.test.cjs`: checks 7 and 8.
6. **The switch.** The command `xdevAi.squad.toggleAutoApprove`, `SquadController.setAutoApprove`, the message `autoApprove`, the lines in the views. Tests: `test/view-messages-ask.test.cjs`, `test/squad-webview.test.cjs`, `test/daemon-auto-approve.test.cjs` with the whole flow from the page: check 2.
7. **Docs.** `README.md`, `docs/sdlc-standard.md`, `CHANGELOG.md`, `scripts/pack-web.cjs`.
8. **Review** by an agent that did not write it; its findings fixed and tested.

## Acceptance

Checks 1 to 9 of the spec, with `npm test`, the seven extension host suites and `npm run test:browser` green.
