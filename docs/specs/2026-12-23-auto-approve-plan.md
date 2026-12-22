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
| 12 | One account for Lead and the workers | The dialog names the roles whose steps will wait | To count the accounts only: two accounts help nothing when Lead shares one |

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
