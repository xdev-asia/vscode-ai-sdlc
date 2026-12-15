# Approve all design

Status: **approved by the reviewer on 2026-12-15** with the decisions under Open questions. Nothing here is built. The reviewer (2026-12-15), shown the Claude Code "Allow once" prompt for `xdev_squad_approve_plan` in the Remote SDLC Review session, asked for "accept all". Asked which kind, they chose a **"Duyệt tất cả"** (approve all) button that approves every pending item at once. This document is the spec for it; code follows after the reviewer approves the spec and the plan (`docs/sdlc-standard.md`).

Read from: `main` at `03a2f9f`. A claim about current behaviour cites `file:line` and was read in that file. **[Unverified]** marks something not read in the code; **[Inference]** is a conclusion drawn from what was read; **[Speculation]** is a guess. I had no Claude Code CLI or documentation in this run: everything about what Claude Code's permission prompt shows or does (ask rules, "Allow once", whether it shows a tool's arguments, whether a read-only tool prompts) is from the request, from comments in this repository, or from memory, and is **[Unverified]**.

## Problem

In the Remote SDLC Review session the reviewer says yes twice for one approval: the lead asks in the chat, then Claude Code shows "Allow once". The second click is there on purpose: `approvalTools` lists 12 tools (`src/remote-review.ts:12-15`), `approvalAskSettings` puts an `ask` rule on each (`:84-86`), the launch stops if a settings file allows one (`allowsApproval`, `:94-98`; `checkClaudeSettings`, `:124-142`), and the lead is told to ask first (`reviewerPrompt`, `:150-151`). The prompt offers no "always allow" **[Unverified]**.

With many items waiting, the clicks add up. A parallel plan makes one run per task (`src/squad-plan.ts:438`), so eight tasks can leave eight merges waiting. A merge, a push, a deploy and an answer to a teammate (`xdev_squad_team_answer`) can cost two Allow-once prompts each **[Inference]**: the tool is on the list, it returns `needsConfirmation` (`deliver`, `src/mcp-squad.ts:257-267`; `defer`, `src/mcp-shared.ts:268-315`), and the lead then calls `xdev_confirm`, which is also on the list (`src/remote-review.ts:13`). I did not observe the two prompts; Claude Code's behaviour for that is **[Unverified]**.

## Goal

1. A reviewer who reads one list of what waits says yes once, and every eligible item on **that** list is approved, each through the same code its own button uses, so every refusal that holds for one item holds in the batch.
2. One core, three places for the button, in the order the reviewer picks: an MCP tool for the Remote Review session, a button on the Squad board, a button on the operations web. **Every surface goes through the core**; none applies the batch rules on its own.
3. The yes stays the reviewer's own act, at the layer that is theirs today: Claude Code's "Allow once" in a Remote Review session that the server recognises, a VS Code dialog everywhere else in VS Code and MCP, the browser session on the web. A batch is one such act, not a way around one.
4. Every approved item is in the audit log and on the run's record as approved through approve-all.

## Non-goals

- Approving on the reviewer's behalf: no standing approval, no "approve everything from now on", no timer, no queue that starts work later, no auto-chain of items that appear after the list was shown. (`xdevAi.squad.planApproval: auto` already exists, `src/squad-chat.ts:375`, `src/project-setup.ts:36`; it is a setting, and this does not touch it.)
- A change to the default two-layer prompt of Remote Review (the lead asks in the chat, Claude Code asks "Allow once"). Both layers stay, once per batch. No "Allow always". **Whether `xdev_squad_run_step` should join `approvalTools` is a change to those layers and is the reviewer's decision** (open question 5).
- Batching anything that needs the reviewer's words, rejects, deletes, or widens what runs or who is paid: answers, request changes, discard, finish, account pools, `xdev_confirm` in general (table in part 0).
- Un-approve, rollback, or retry of an approval.
- Changing the rules of the operations web (rights per kind, the password for merge, push and deploy, the 10-minute limit) beyond one new offer kind for the batch (part 2).

## Design

### 0. Today: what a pending approval is, per kind

"Pending" means something that waits for a person's yes. The operations web already names six such kinds and seals each with a hash of what its yes depends on (`approvalKinds`, `src/observe.ts:88-91`; `observeOffers`, `:357-426`). This design reuses that list and adds the rest as "needs you, not in the batch".

| Kind | What waits (read in) | What approving does (read in) | Input it needs | In approve-all? | Why |
| --- | --- | --- | --- | --- | --- |
| **Plan** | `pendingPlan` `src/squad-chat.ts:185`; a card per task `src/kanban.ts:80-89`; offer `src/observe.ts:367-380` | `approve` `src/squad-plan.ts:406`; MCP `xdev_squad_approve_plan` `src/mcp-squad-run.ts:59-74`, board `moveCard` `src/squad-view.ts:1389-1391`. It prepares a run and one git worktree per repository; no worker starts (`:401-404`). | `planId`, an approver (the tool lets the lead pass one, `src/mcp-squad-run.ts:61`). A repository when the plan has none and the workspace has several (`src/squad-plan.ts:421-427`). | **Yes**, when the setup check has finished and no finding has level `stop` | A `stop` finding makes `approve` refuse (`:433-436`); a check still running (`observe.ts:375`) means the reviewer cannot read its findings. Nothing typed is needed; the approver is the configured one (`squad.snapshot().approver`, `src/observe-command.ts:675`), never the lead's choice. |
| **Step start** | A `pending` step of an active run that is not working (`src/observe.ts:389-396`); board column Backlog (`src/kanban.ts:68-74`) | `runStep` `src/squad-run.ts:759`; MCP `xdev_squad_run_step` `src/mcp-squad-run.ts:79-85`. A worker **starts** and spends up to the step's budget; approving does not wait for it to finish. `runStep` refuses when `maxParallel` runs already work (`requireFree`, `src/squad-run.ts:761`, `src/squad-chat.ts:599-607`). | Nothing for a pending step | **Yes**, with its cost bound in the list and at most as many steps as there are free run slots (part 1) | The web's default already includes it (`defaultApprovalKinds`, `src/observe.ts:91`). `xdev_squad_run_step` is **not** in `approvalTools` (`src/remote-review.ts:12-15`), so in Remote Review the lead can start steps today with no Allow once **[Inference]**; the batch adds no click there, and the item is in the list so one list covers the board and the web. |
| **Blocked step** (a question) | `status: blocked` with `question` (`src/kanban.ts:137`) | `runStep` with an answer, `src/squad-run.ts:767-774` | **Typed text**, up to 4,000 characters | **No** | Needs the reviewer's words. Shown under "needs you". |
| **Failed step** | board column Blocked (`src/kanban.ts:71`); `canContinue` `src/mcp-squad.ts:36` | Run again or continue: spends again | Nothing, but it is a retry, not a yes to something shown | **No** | The web does not offer it either (`observe.ts:391` takes `pending` only). |
| **Stage draft** (SDLC workflow) | `workflow.draft` (`src/observe.ts:381-387`) | `approveStage` `src/squad-workflow.ts:124`; MCP `xdev_workflow_request_approval` `src/mcp-workflow.ts:90-120` (a VS Code dialog, or `defer` in client mode; the detail is the draft, cut to 4,000 characters by `defer`, `src/mcp-shared.ts:312`) | The saved draft; nothing typed | **Yes** for a text, plan, build, or verify stage whose draft fits 4,000 characters. **No** for Release and for the Verify override | Refusals stay: a plan stage with its plan pending (`:132-134`), a build stage with an active run (`:135-137`), a verify stage whose checks did not all pass (`:138-143`). Release writes `CHANGELOG.md` and commits in every worktree of the workflow (`:147-163`): it changes the repositories, so the reviewer approves it alone. The override is a separate tool that says "Use only when the user asks" (`src/mcp-workflow.ts:56-75`). A draft the list cannot show whole is not approved from a list. |
| **Merge** | A finished run with committed, unmerged trees (`src/observe.ts:405-410`) | `mergePlan` `src/squad-view.ts:1676-1703`: `git merge --no-ff` into the branch the checkout is on (`:1693`), failing if the checkout moved (`:1690`); MCP `xdev_squad_merge` `src/mcp-squad-run.ts:145-146` | Nothing | **No by default; open question 3.** If enabled: only when the run's check state is `passed` | `guardDelivery` warns on an unchecked or failed run and relabels the button "Merge Anyway" (`src/run-check.ts:160-206`, label `:185`). The batch has no "anyway": `unchecked`, `failed` and `overridden` (`:52-98`, `deliveryCheck` `:138-141`) stay out. **"CI not green":** this repository has no CI status for a merge; "checked" is the verify commands (`runCheckState`, `src/run-check.ts:52-98`). A GitLab pipeline is followed only for a deploy request (`src/mcp-squad.ts:93-97`) **[Inference: I found no other use]**. |
| **Push** | `src/observe.ts:411-416` | `pushPlan` `src/squad-view.ts:1746-1771`: `git push`, and on GitLab a merge request; "Teammates can see the branch" | A target branch and a title (proposed) | **No** (open question 4) | Outward-facing and hard to reverse. The `run` level of `xdevAi.mcp.squadControl` (key `package.json:862`) says "Merging, pushing, and deploying stay in VS Code" (its `enumDescriptions`, `package.json:874`). |
| **Deploy** | `src/observe.ts:418-423` | `deployPlan` `src/squad-view.ts:1794-1853`: opens a GitLab merge request `from → to` per repository; merging it, which starts the pipeline, stays with people in GitLab (`src/mcp-squad-run.ts:154`) | Nothing | **No** (open question 4) | Less final than a push, but it is a request that teammates see and that this window then follows for 2 hours. The reviewer decides if it can ever be in a batch. |
| **Request changes**, **Discard plan** | `src/mcp-squad-run.ts:116-123`, `:75-78` | New Implement step with feedback; the plan is dropped | **Typed text** (feedback); a "no" | **No** | A batch is a yes. A "no" or free text is never in it. |
| **Resolve**, **Finish run** | `src/mcp-squad-run.ts:134-140`, `:141-144`; board `src/kanban.ts:141-147` | Adds merge steps for left-out runs; or skips the remaining steps and commits the worktree (`src/squad-run.ts:1795-1801`) | Nothing | **No** | They are actions the lead or the reviewer starts, not something that waits for a yes; finish discards planned steps. |
| **Account pool** | `xdev_squad_set_pool` `src/mcp-accounts.ts:265` (needs `accountControl: manage`) | Changes which accounts workers use | Mode and a list of accounts | **No** | A terms decision (accounts may not be shared or pooled to get around limits, `src/squad-view.ts:1186-1199`). |
| **Teammates' requests** | `waiting()` `src/team-sync.ts:47`; answered by `xdev_squad_team_answer` `src/mcp-squad-run.ts:156-172` | `apply` runs the request here: approve a plan, approve a stage, or answer a step (`src/squad-view.ts:1316-1330`) | An answer is **the teammate's text** for a worker on this machine | **No** | Text from a third party becomes an instruction for a worker here. `decline` is a "no". |
| **Other `xdev_confirm` requests** | `pending` `src/mcp-shared.ts:261`; `xdev_confirm` `:325-353` | Whatever the first tool deferred. From a search of the `afterYes(`, `defer(` and `deliver(` call sites in `src/mcp*.ts`: settings, accounts and API profiles (add, remove, sign in), a bypass terminal, skills, project preset, MCP servers, templates, artifacts, Notion, knowledge update, clean worktrees and storage, delete chat, discard file, remove run, **agree to or withdraw workspace commands**, Spec Kit setup, workflow reset and override, merge, push, deploy, team answer and team request. **[Unverified]** that no call site is missed. | Varies | **No** | "Approve every pending confirmation" would include settings, deletions, a bypass terminal and agreeing that commands run on this computer. The batchable ones are their own kinds above, not confirmations by id. |

**What a step item shows today.** A step offer shows only its title: `shown.step` holds the role, the first sentence of the brief (`taskTitle`, `src/observe.ts:346-350`), the index, the step count and the model (`:394`). The brief itself is not shown. **So the reviewer who approves a step in a batch approves spending without reading the brief.** That is the same on the web today. This design keeps that (decision D2 in part 10): titles, model and budget in the list; the brief is read with `xdev_squad_status` in Remote Review, or on the board.

### 1. One core: the list, the snapshot, the apply

A new module `src/squad-approve-all.ts`, free of the VS Code API so it can be tested like `src/observe.ts`. **The MCP tool, the board and the web all call it; none of them applies a batch rule itself.**

- **`pendingApprovals(source, kinds)`** builds the list from `observeOffers` (`src/observe.ts:357`) with the kinds the caller passes (part 5 says which kinds each surface passes), then applies the batch rules and puts every item it leaves out into `left` with the reason. It returns `{ snapshot, items, left }`. The batch rules:
  - a plan with a finding of level `stop`, or with its setup check still running: left out;
  - a stage that is Release (`shown.stage.kind`, added in part 11), or whose draft is over 4,000 characters: left out;
  - a merge whose check state is not `passed`: left out;
  - steps beyond the free run slots: with `free = maxParallel − runs working now` (`maxParallel`, `src/squad-chat.ts:165`; the count `requireFree` uses, `:601-602`), only the first `free` pending steps are items; the rest are in `left` as "waits for a free run slot (xdevAi.squad.maxParallelRuns)". Plans and stages take no slot: approving a plan starts no worker (`src/squad-plan.ts:401-404`);
  - **at most 20 items**: more are named in `left` ("12 more steps wait"), so one click cannot cover a tail the reviewer was not shown.
- **An item** is `{ ref, kind, run?, plan?, workflow?, title, does, seal }`.
  - **`ref` is stable per (kind, subject)** and does not depend on the seal: `ref = <kind>:<first 8 hex of sha256(kind + "\n" + subject)>`, where the subject is the plan id for a plan, `<run id>#<step index>` for a step, `<workflow id>#<stage index>` for a stage, and the run id for a merge. The same item gives the same ref in every list, whatever its content.
  - **`seal` is the offer's seal** (`src/observe.ts:361`), kept separately. It changes when what the yes depends on changes. So "same ref, different seal" is a real case: the item is still there but changed (`changed`); "ref not there" is `gone`.
  - **Ref collision.** If two items of one list have the same 8-hex ref, every ref of that list uses 16 hex instead. If two items still share a ref, which needs two offers of the same kind and subject and which `observeOffers` does not make **[Inference]** from `:357-426` (at most one offer per kind per plan, workflow stage, or run), the list is refused with an error and no snapshot is kept. A ref is never resolved by guessing.
  - `title` and `does` are written here from `offer.shown`, with secrets hidden by `redactSecrets` and a task named by its title (`taskTitle`), never taken from the lead's words. The brief is not in the list (part 0).
- **`does`**, per kind (examples, not final text): plan: "Approve plan «…»: 3 tasks (Implement: …, Tests: …), approver human. Prepares a run and a git worktree. Starts no worker."; step: "Start step 1 of 3 (Implement, sonnet) of «…»: a worker starts now and runs on its own, up to $2.00 per attempt."; stage: "Approve the Design stage of «…»: the draft follows, 1,240 characters." with the whole draft.
- **The snapshot.** `snapshot` is `{ id, taken, kinds, items: [{ ref, kind, seal }] }`. For the MCP tool and the board it is kept in memory in this window's `SquadChat` (`ApproveSnapshots`) for **10 minutes** (the time of a confirmation, `confirmTtlMs`, `src/mcp-shared.ts:32`, and of a web decision, `decisionMs`, `src/observe-command.ts:58`), at most 5 at a time, and **used once**; its `id` is 8 random hex characters. For the web the snapshot is the batch offer this window made (part 2).
- **`approveBatch(snapshot, refs, origin, signal)`**:
  1. Refuse the whole call, with no side effect, when the snapshot is unknown, expired or used, when `refs` is empty or has a ref that is not in the snapshot, or when another batch is running in this window. (The MCP tool adds the `count` and `kinds` check, part 2.)
  2. Read the kinds again (part 5) and the offers again with the same function. For each ref, in the fixed order **plan, stage, step, merge** (then snapshot order): **same ref and same `seal`** and its kind still allowed: carry it out. **Same ref, different seal**: `changed`, not approved. **Ref gone**: `gone`. A kind no longer allowed: `refused`. Every batch rule of `pendingApprovals` is applied again to the fresh offers (a step with no free slot, a stage that became Release or too long, a plan whose check is running): such an item is `refused` with the rule's reason.
  3. Carry out with the code the single button uses: `squad.approve` (`src/squad-plan.ts:406`), `squad.runStep` (`src/squad-run.ts:759`), `squad.approveStage` (`src/squad-workflow.ts:124`), `delivery.web.merge` (`src/squad-view.ts:1646`). This is `execute` of the web path (`src/observe-command.ts:669-700`), moved into the shared module and called from both.
  4. **The per-function checks are the last guard.** Re-reading the offers and then calling the method is not atomic: between the two, another window, a worker that ends, or a timer can change the state. The seal check narrows that window; it does not close it. What holds at the moment of the call is what the methods themselves check: `approve` refuses a `stop` finding (`src/squad-plan.ts:433-436`), `runStep` refuses a busy run, a full slot count and a run that is being checked (`requireFree`, `requireNotInTerminal`, `requireNotChecking`, `src/squad-run.ts:761-763`), `approveStage` refuses a draft that changed (`src/squad-workflow.ts:167`) and the stage rules (`:132-143`), `mergePlan` refuses a checkout that moved (`src/squad-view.ts:1690`). A refusal there is the item's `refused` state with its message.
  5. **A failure of one item stops nothing else**, except a later item of the same run, which is `skipped`. Nothing is undone: an approved plan has no un-approve, and the items are independent yeses.
  6. A plan approved in the batch does **not** start its steps, and an item that appears after the list (a merge that a step's end made) is **not approved**: it is reported as `newSince`. One list, one pass.
  7. If the call is cancelled, the items not started are `notStarted`.
- **The result**, per item: `{ ref, kind, title, state, message? }`, with `state` one of `done`, `refused` (the method or a batch rule refused, with its message), `failed`, `changed`, `gone`, `skipped`, `notStarted`; and a summary: `approved`, `started`, `notApproved`, `newSince`.
  - **For a step, `done` means started, not finished.** `runStep` returns when the worker has started (`execute` does not wait for `started.finished`, `src/observe-command.ts:682-684`). The item's message and the summary say so in words: "Step 1 of 3 (Implement) of «…» started; the worker is running." and "Approved 2 plans and 1 stage. Started 3 steps; they are still running." A step's own end, success or failure, is reported as it is today (board, `xdev_squad_wait`), not in the batch result.
  - Messages are cut to 200 characters with secrets hidden, as `answerDecision` does (`src/observe-command.ts:612`). The window shows one notice after a batch, as it does after a web decision (`:653`).
- **The origin** is `{ from: 'mcp' | 'vscode' | 'web', by, via: 'approve-all' }`, passed to `approve`, `approveStage` and the delivery plans through `GateOrigin` (`src/squad-types.ts:473-478`).

### 2. Where the button lives

| | Squad board (webview) | Operations web page | MCP tool |
| --- | --- | --- | --- |
| **Who it serves** | The reviewer at VS Code | Anyone with a browser, a phone included, whose computer has approvals on | The Remote Review session, from the Claude app or claude.ai/code |
| **The reviewer's act** | A click on the button, then the extension's own VS Code dialog with the list | The browser session (and, for merge, push and deploy, the password typed in the last 10 minutes, `server/ops-server.cjs:599-611`) | In a recognised Remote Review session: Claude Code's "Allow once" on one tool, whose `count` and `kinds` the server checks; anywhere else: a VS Code dialog with the list (part 2, "Who may skip the dialog") |
| **Can an agent press it?** | No: a webview message only opens a dialog; the dialog is the yes | No: it needs a signed-in browser session | Only through the tool, which is behind the ask rule, and outside a recognised review session behind a VS Code dialog |
| **New code** | Button, message, dialog (S) | A batch offer kind, button and drawer (M) | Two tools, snapshot store, review token, prompt line, list entry (M) |
| **Reach in the situation that asked for it** | None: the reviewer is away from VS Code | Only if the operations web is connected and approvals are on for that computer, which the Remote Review command does not set up (`mcpChanges`, `src/remote-review.ts:63-71`) | Yes: it is the Allow-once prompt the reviewer complained about |

**Recommendation.** Build the core, then the MCP tool, then the board button, then the web button: four small pull requests, each with its own tests. The MCP tool is first because it is the surface the request came from; **[Inference]** the reviewer's "button" inside a Remote Review session can only be one tool's Allow-once prompt, since Claude Code has no button of ours. The board button is cheap (one dialog and one message) and is the strongest provenance. The web button is last because it needs the operations web to be on and a new offer kind on the server.

#### The MCP tools

Two tools, because a tool in `approvalTools` asks, so listing and approving in one tool would show "Allow once" for the list too.

- `xdev_squad_pending_approvals` (read): returns `{ snapshot, expiresInSeconds, text, count, kinds, items: [{ ref, kind, title, does }], left: [{ kind, title, why }] }`. `text` is the whole list in plain language and ends with the line the approve call must match ("To approve all: count 3, kinds plan, stage, step."). The lead is told to show `text` as it is. It is a `squadReadTool` (`src/mcp-squad.ts:200-204`) and is not in `approvalTools`: it changes nothing.
- `xdev_squad_approve_all` (write, **in `approvalTools`**): `{ snapshot, refs, count, kinds }`, all required.
  - **`count` and `kinds` are a check the lead cannot talk around.** The server refuses the whole call, with nothing done, unless `count` equals the number of `refs` and `kinds` (sorted, unique) equals the set of kinds of those refs in the snapshot. So the arguments that the Allow-once prompt shows **[Unverified]** that it shows arguments describe at most what is applied, whatever the lead wrote in the chat: a reviewer who sees `count: 3, kinds: ["plan", "stage"]` knows that no step starts and that at most three items are approved. They do not show the content; the residual risk is in part 6.
  - It needs `squadControl: run`, like `squadRunTool` (`src/mcp-squad.ts:206-208`). It is built with that level check but **without** `squadRunTool`'s after-call audit (`:211-214`), because the core writes the entries (part 4); otherwise every call would write one more entry than part 4 says.

#### Who may skip the dialog (confirmIn)

- **Today the server cannot tell a Remote Review session from any other client.** Every client sends the same token: one secret (`tokenKey`, `src/mcp.ts:36`; `token()`, `:270-276`), handed to every terminal xDev AI opens as `XDEV_AI_MCP_TOKEN` (`environment()`, `src/mcp.ts:469-473`; `src/mcp-control.ts:10`), which the written `.mcp.json` reads (`src/mcp-control.ts:116`). **[Inference]** from those lines; I did not read the transport's check (`validMcpToken`, `src/mcp-transport.ts`). `confirmIn: client` (`package.json:878`, set by Remote Review, `src/remote-review.ts:66`) only says where confirmations go, not who the client is.
- **Decision: `xdev_squad_approve_all` asks in a VS Code dialog with the whole list, for every caller and whatever `confirmIn` is, unless the call comes from a Remote Review session that the server recognises.** The dialog is `confirm` (`src/mcp-shared.ts:236-237`) with the same `text` and the button "Approve all (N)". It is never `defer`: a deferred batch would cost the second Allow once through `xdev_confirm` that this feature exists to remove, and `xdev_confirm` would then be the one place that approves the batch. So a client that is not a recognised review session cannot approve a batch from away from VS Code; it still has the single approval tools.
- **How a Remote Review session is recognised: a review token.** The Remote Review command (`src/remote-review-command.ts`, where it launches the terminal, `:259-269`) makes a random token for that session, gives it to that terminal only as `XDEV_AI_MCP_TOKEN` in place of the main token, and the server accepts it besides the main token and tags each request made with it as `review`. The token lives in memory, tied to the session id of the `RemoteReviewRecord` (`src/remote-review.ts:194-204`), and is dropped when that terminal closes or the server restarts; a continued review (`resumeArguments`, `:188-191`) gets a new one. Only a call tagged `review` skips the dialog; there, the Allow-once prompt, which the launch made sure is an ask rule (part 6), is the yes. **[Unverified]** that `terminals.launch` (`src/remote-review-command.ts:261`) takes an environment for that terminal; if it cannot, the review token cannot be built that way and the safe default (the dialog) stands for every caller.
- The review token gives no other power: every other tool treats it as the main token. Workers never get it (acceptance 25).
- `package.json:890` already warns for client mode: "keep permission prompts on in the AI client: a client that skips its prompts can confirm for you". The review token narrows that warning, for this tool, to the one session whose prompts the launch checked.

#### The board button

A button in the board's header (`kanbanPage`, `src/kanban.ts:177-181`), "Approve all (N)" (decision D3), shown only when the list is not empty. Clicking posts `{ type: 'approveAll' }` and nothing else: the extension builds a fresh snapshot, shows a VS Code dialog with the list and "Approve all (N)" (as `approvePlan` does, `src/squad-view.ts:1161-1163`), and on yes calls `approveBatch` with the snapshot it showed. The webview sends no refs and no seals, because what is approved must not come from the page. The message is handled next to the others in `receiveBoardMessage` (`src/squad-messages.ts`, **[Unverified]**: not read).

#### The web button: one batch decision, through the core

**Decision: the browser sends one decision for the whole batch, and the machine carries it out with `approveBatch`.** Turned down: one decision per offer marked `batch` (part 9).

1. **The machine offers the batch.** When the web kinds of approve-all (part 5: `xdevAi.squad.approveAllKinds` ∩ `allowedKinds()`) are not empty and `pendingApprovals` with those kinds has at least one item, the offers this window sends (`offersToSend`, `src/observe-command.ts:284`) include one more offer of the new kind **`all`**: `{ kind: 'all', title: 'N items', shown: { kinds, items: [{ ref, kind, title, does }], left: [{ kind, title, why }] } }`, sealed with the list of `[ref, kind, seal]` of its items. The text the page shows is the core's `does`, not the page's own wording. `made` (`:637`) keeps the snapshot of that offer. `all` is not an `ApprovalKind` a person agrees to on its own (`approvalKinds`, `src/observe.ts:88-91`, does not change): it exists only while its member kinds are agreed to.
2. **The browser decides once.** In the "Chờ bạn duyệt · N" card (`offerCard`, `server/public/app.js:570`), a button "Duyệt tất cả (N)" opens the drawer with the batch offer's items and one confirmation, and sends **one** `POST /api/decide` with the batch offer's id and seal and `refs`, the refs the drawer listed (all of them; no per-item choice in this version).
3. **The server** (`decide`, `server/ops-server.cjs:586-619`) treats kind `all` like any offer (found, seal equal, machine fresh, not decided) and in addition: the person must have the right for **every** kind in `shown.kinds` (`mayDecide`, `:592`); the password rule applies if any of them is in `strongKinds` (`:599-611`); `refs` must be at most 20 strings of the form `^(plan|step|stage|merge):[0-9a-f]{8}([0-9a-f]{8})?$` and is kept on the decision. How the store keeps an offer of an unknown kind is **[Unverified]** (`server/store.cjs` not read).
4. **The machine** reads the decision (`readDecisions`, `src/observe-command.ts:81-92`, extended for kind `all` and `refs`) and `carryOut` (`:626-662`) checks as today: the web kinds of approve-all are not empty; this window made that offer with kind `all` and the same seal; the yes is at most 10 minutes old; not carried out before. Then, instead of `execute`, it calls **`approveBatch(made snapshot, refs, { from: 'web', by, via: 'approve-all' })`**, which applies every batch rule of part 1 again on fresh offers: the kinds (re-read as the intersection), Release out, running checks, drafts over 4,000 characters, the 20-item cap, the free run slots, plan → stage → step order, `skipped` for later items of the same run, `changed`, `gone`, `newSince`. The machine answers the server with the summary.
5. **A `batch` mark gives no power.** There is no `batch` field on a single decision. A single decision is carried out exactly as today; extra fields such as `batch` or `refs` on it are ignored by `readDecisions`. The only way to approve several items with one decision is a decision on an `all` offer that **this window made**, and then only the refs of its snapshot, only through `approveBatch`. A browser or a hand-made client that forges a decision gets: an unknown offer → "This computer did not offer this." (`:638`); a ref not in the snapshot → the whole decision refused, nothing done; a kind outside the intersection → `refused` for that item.

### 3. The confirmation

What the reviewer sees is the list `text`, built by the extension. In order:

```
Approve all? Snapshot 7f3a9c21, valid for 10 minutes.
1. plan:4f2a9c1e   Approve plan “…”: 3 tasks (Implement: …; Tests: …), approver human. Prepares a run and a git worktree. Starts no worker. Setup check: 1 note: …
2. stage:b71d03aa  Approve the Design stage of “…” (1,240 characters). Draft: …
3. step:9c1e5f20   Start step 1 of 3 (Implement, sonnet) of “…”: a worker starts now and runs on its own, up to $2.00 per attempt.
At most $2.00 per attempt for the steps above, before fix rounds. A step with no budget set says "no limit".
To approve all: count 3, kinds plan, stage, step.
Needs you (not in this list):
- Answer step 2 of “…”: needs a typed answer.
- Start step 1 of “…”: waits for a free run slot (3 of 3 working).
- Merge “…”: merge is not enabled for approve-all.
- 2 requests from teammates; 1 other confirmation.
```

- **Snapshot id.** The apply takes the snapshot, not "whatever waits now". An item whose seal changed, an item that is gone and an item that appeared after the list are not approved (part 1, steps 2 and 6).
- **Seals.** `observeOffers` seals what the offer's yes depends on (`src/observe.ts:378-379`, `:385`, `:395`, `:408-409`). Two gaps **[Inference]** from reading those lines: the seal of a step covers `index, role, brief, status, accountId, profile, attempts` but not `model`, `effort` or `budgetUsd` (`:395`), and the seal of a plan covers `role, brief, profile, kind, accountId, repo, model, effort` but not `budgetUsd` or the allowed commands (`:378-379`). The list shows the model and the budget, so the seals must cover them, or the lead could change what the reviewer read. Extending them changes offer ids once; a web decision in flight at that moment is refused as "did not offer this" and is made again. Refs do not change (they do not depend on the seal).
- **Partial failure.** Not a transaction (part 1, step 5). The summary says exactly what happened: "Approved 1 plan and 1 stage. Started 2 steps; they are still running. 1 changed, 1 refused: «message». 2 new items wait; list again to see them."
- **Result per item** in the tool's answer, in the board's notice, and in the web's decision card (state, who, when, what the machine answered, as `decisionCard` shows decisions today).

### 4. Audit

Entries, in this order, written by the core on every surface:

1. **`approve_all`**, written once, **after** the whole-call checks of part 1 step 1 (and the MCP `count`/`kinds` check, and the dialog's yes where there is one) pass and **before** the first item is carried out, so a window that stops halfway leaves the intent on record (the web path keeps its decision id before carrying it out for the same reason, `src/observe-command.ts:647-648`). Detail: `{ snapshot, surface, count, kinds, decision? }` (`decision` is the web decision id). `ok` true.
2. **`approve_all_<kind>`**, one per ref, in apply order (plan, stage, step, merge), each written when that item's state is final (after its method returns or throws, or when it is found `changed`, `gone`, `refused`, `skipped` or `notStarted`). Detail: `{ snapshot, ref, runId | planId | workflowId, surface, via: 'approve-all', by, state }`; `ok` true only for `done`, and the message as the error otherwise.

**Exact count:** an accepted batch of N refs writes exactly **1 + N** entries. A call refused as a whole (bad snapshot, foreign ref, empty refs, another batch running, `count`/`kinds` mismatch, a "no" in the dialog) writes exactly **1** entry: `approve_all` with `ok` false and the reason, and no item entry. `newSince` items are not entries: nothing was done to them.

- **MCP.** The tool is not wrapped by `squadRunTool`'s audit (`src/mcp-squad.ts:209-214`, which writes `host.audit(name, …)` after the call); the core's entries replace it, so there is no `squad_approve_all` entry. A call refused by the level check throws before anything, with no entry, as `squadRunTool` does today (`:208`).
- **Web.** A batch decision that `carryOut` refuses before the core runs (approvals off, not offered, too old, carried out before) writes the one entry it writes today, `web_all` through `answerDecision` (`src/observe-command.ts:611-619`). Once `approveBatch` runs, `answerDecision` still sends the answer to the server but writes no audit entry: the core's 1 + N entries are the record.
- **Source** of the entries follows the surface: `mcp` (`host.audit`, `src/mcp.ts:259`), `user` for the board, `web` for the web (`src/observe-command.ts:614`). The `AuditSource` type (`src/audit.ts:4`) does not change; `via` is the mark.
- **One entry per item, not one entry with the list**: the audit clips a value to 200 characters and an object to 20 keys (`src/audit.ts:15-23`), which would cut a batch.
- **On the record:** `GateOrigin.via` flows through `gateBy` (`src/squad-merge.ts:341-351`) into `RunGate.via` (`src/workflow.ts:192-209`) and, for a stage, into the stage record (`stageBy`, `src/squad-workflow.ts:28`). The evidence file prints gates "with who said yes, when, and where" (`xdev_workflow_evidence`, `src/mcp-workflow.ts:83`); its builder was not read, so showing `via` there is **[Unverified]** work. A step start has no gate; only the audit log has it.
- The reviewer reads it with `xdev_audit_log` (`src/mcp-accounts.ts:40`).

### 5. Settings and the kinds each surface applies

| Name | Type | Default | Scope |
| --- | --- | --- | --- |
| `xdevAi.squad.approveAllKinds` | array of `plan`, `step`, `stage`, `merge` (unique) | `["plan", "step", "stage"]` | `machine` (user or remote settings only, as the `xdevAi.mcp.*` settings it guards: `squadControl`, `package.json:870`, and `confirmIn`, `:885`) |

- **Kinds per surface.** MCP tool and board: `approveAllKinds`. **Web: `approveAllKinds` ∩ `allowedKinds()`** (`src/observe-command.ts:246-250`), and `allowedKinds()` is itself `xdevAi.observe.approvalKinds` ∩ the kinds agreed to on this computer, with merge, push and deploy only when the Squad view is open (`:249`). So a kind is applied from the web only if approve-all allows it **and** the person at that computer agreed to take that kind from the web. Each is read at list time and again at apply time (part 1, step 2).
- An empty array turns approve-all off on every surface: the tools answer "off", the board hides the button, the web gets no `all` offer. An empty intersection does the same on the web only.
- `push` and `deploy` are not values in this version. Adding them is a spec change (open question 4).
- **Locked from MCP clients.** `lockedSetting` (`src/mcp-settings.ts:26-29`) covers `xdevAi.mcp.*`, `xdevAi.observe.*`, `xdevAi.knowledge.*`, names ending in `Executable` or `Cli`, and `xdevAi.squad.codegraphIndex`; this key is added next to the last one, so a lead cannot widen the kinds with `xdev_settings_set`.
- A kind removed while a snapshot waits is `refused` at apply (`stillAllowed` in `defer` does the same, `src/mcp-shared.ts:284`).

### 6. Security

**What stops a lead or a worker from approving without the reviewer, by layer:**

1. **The ask rule.** `xdev_squad_approve_all` is added to `approvalTools`, so `approvalAskSettings` asks for `mcp__xdev_ai__xdev_squad_approve_all` (`src/remote-review.ts:84-86`), `allowsApproval` refuses a settings file that allows it (`:94-98`), and `hookSeesApproval` counts it when it warns about hooks that could answer for the reviewer (`:101-110`, `:138-139`; a hook is only warned about, as the file says, `:117`) **[Inference]** from reading that the functions iterate `approvalTools`. The bypass session passes the rule with `--settings` (`src/remote-review-command.ts:265`); a non-bypass session uses the asking permission mode.
2. **`count` and `kinds`.** The server checks them against the snapshot, so the prompt's arguments bound what is applied (part 2).
3. **The dialog outside a recognised review session.** The tool exists only at `squadControl: run` (`src/mcp.ts:59-66`, `src/mcp-squad.ts:208`). A call without the review token gets a VS Code dialog with the whole list, which the AI client cannot answer (`package.json:887`, the `vscode` value of `confirmIn`).
4. **The board needs a click** and a VS Code dialog; the webview cannot name refs. **The web needs** a signed-in session, the person's right for every kind of the batch, the computer's own agreement per kind, and a batch offer this window made (part 2).
5. **A worker** reaches `xdev_ai` only if the project grants it as a worker MCP server (`xdevAi.squad.mcpServers`, listed by `xdev_squad_mcp_servers`, `src/mcp-squad.ts:450`); worker tools are fixed per role (`src/squad-worker.ts:252`). Whether any worker can reach it today is **[Unverified]**; the tests assert that a worker's arguments never carry the tool and its environment never carries a review token.

**It never widens what the reviewer saw:**

- Refs must come from the snapshot; a foreign ref refuses the whole call with nothing done.
- Seals are checked at apply time; changed or new items are not approved. The methods' own checks are the last guard (part 1, step 4).
- Kinds are limited to the setting (on the web, to the intersection), read at list time and at apply time; the setting is locked from clients.
- No typed text, no approver argument (the setting's approver is used and is in the list), no target or title for a push.
- Same entry points as the single buttons, so every refusal of today holds (`stop` finding, chat busy, a run limit, an unfinished verify).
- Each snapshot is used once and expires in 10 minutes.

**What it does not stop.** Within the bounds of `count` and `kinds`, the reviewer's yes is on what the lead says the items are. The Allow-once prompt names the refs and the counts, not their content **[Unverified]**; a lead that misreports a list can still get a yes for items of those kinds that it described wrongly. This is the same trust as `approve_plan` today, where the prompt shows only a plan id, and a batch makes one misreport cover several items. The limits are `count` and `kinds`, the 20-item cap, the instruction to show `text` as it is, the notice in VS Code after the batch, and the audit log.

### 7. Remote Review changes

- `approvalTools` gets `xdev_squad_approve_all` (`src/remote-review.ts:12-15`).
- The launch makes the review token for the session (part 2).
- `reviewerPrompt` (`:145-157`) gets one rule: when several approvals wait, call `xdev_squad_pending_approvals`, show its `text` as it is, ask once, and call `xdev_squad_approve_all` with the snapshot, the refs, and the `count` and `kinds` the list ends with; never without a yes to that list; never a ref they did not see. The existing tests loop over `approvalTools` and expect each name in the prompt (`test/remote-review.test.cjs:67`, `:103`), so the prompt must name it.
- `README.md` (the Remote SDLC Review section, from `:626`) and `docs/sdlc-standard.md` get a short paragraph: a batch is still the reviewer's own act.

### 8. Risks

1. **A blind click on a batch.** The Allow-once prompt names refs and counts, not content **[Unverified]**. Residual risk stated in part 6. `count` and `kinds` bound it; a notice with the list in VS Code (as `defer` does through `host.notify`, `src/mcp-shared.ts:299`) would not help a reviewer who is away from VS Code, so it is not a layer here; the notice after the batch stays.
2. **One misreport covers several items.** `count`, `kinds`, the 20-item cap and the "show `text` as it is" rule reduce it; they do not remove it.
3. **Cost at once.** Up to `free` steps start together, each up to its budget, before fix rounds (up to `1 + maxFixRounds` runs per step with `stepChecks: fix`, per the efficiency spec). The list sums the budgets and says "per attempt".
4. **Seal gaps** (part 3). Until the seals cover model, effort, budget and commands, those can change between the list and the apply.
5. **Double work with a waiting confirmation.** The lead may already have called `xdev_squad_merge` or `xdev_workflow_request_approval`, which wait for `xdev_confirm`. If the batch approves the same item and the confirmation is answered later, it could run again; `guardDelivery` refuses a merge or push whose run changed (`src/run-check.ts:208-215`) **[Inference]**, a stage approval checks the draft (`src/squad-workflow.ts:167`). Closing the confirmation by tool name and arguments is the planned fix, not a read fact.
6. **Moving `execute` and `offersNow`.** A refactor of the web path that must not change it; `test/observe-command.test.cjs` guards it.
7. **Another window.** A run in another VS Code window of the same workspace (`remote`, `src/squad-chat.ts:177`): whether each guard refuses is **[Unverified]**. The methods' checks are the last guard (part 1, step 4).
8. **Hooks.** A `PreToolUse` hook can answer for the reviewer; the launch only warns (`src/remote-review.ts:101-110`, `:117`). Adding the tool extends that warning **[Inference]**.
9. **The review token.** A second credential. It is held only in memory and in one terminal's environment, and it adds nothing but skipping this one dialog; a process that can read that terminal's environment can already read the main token **[Inference]**.
10. **Phone readability.** A 4,000-character draft in a list is long; the cap is a guess **[Speculation]**.

### 9. Options turned down

| Option | Why not |
| --- | --- |
| Approve every pending `xdev_confirm` | Includes settings, deletions, a bypass terminal, and agreeing that commands run on this computer (part 0). |
| "Allow always" for the approval tools | It removes the reviewer's act; the ask rules exist so it stays (`src/remote-review.ts:11`, `:80-86`). |
| One tool that lists and approves | A tool on `approvalTools` asks, so the list would cost an Allow once too. |
| Approve through `defer` and `xdev_confirm` in client mode | A second Allow once per batch, and `xdev_confirm` would become what approves it. |
| The single Allow once for every client with `confirmIn: client` | The server cannot tell a Remote Review session from another client with the same token (part 2). |
| Standing mode "approve what waits from now on" | Approves what nobody saw. |
| Chain: approve the plan, then its steps | Widens past the list. The steps are reported as `newSince`. |
| Queue steps beyond `maxParallel` and start them when a slot frees | Starts work after the reviewer's moment, from a yes nobody renews: a timer in effect, which is a non-goal. Steps beyond the free slots are left out of the list instead, and `runStep`'s own refusal covers a slot taken in between. |
| All or nothing | An approved plan has no un-approve, and a merge would need a reset; the items are independent yeses. |
| The page sends refs and seals (board) | What is approved must not come from a webview. |
| Web: one decision per offer, each marked `batch`, re-checked by the machine | Separate decisions arrive over several looks (`readDecisions` takes 20 per answer, `src/observe-command.ts:84`), so the machine cannot order plan → stage → step, count the cap, or mark `skipped` across them without holding decisions back; and each would need the batch rules anyway, which is the core under another name. A `batch` mark on a single decision would be a label with no checks behind it. |
| A kind per setting (`approveAllPlan`, …) | One array says the same and is one thing to lock. |

### 10. Decided in this design

- **D1. Client mode.** The dialog for every caller except a Remote Review session recognised by its review token (part 2). If the review token cannot be built, the dialog stands for all.
- **D2. Titles, not briefs.** A plan or a step shows its titles, findings, model and budget; the brief is read with `xdev_squad_status` or on the board. A step is approved without its brief being shown (part 0).
- **D3. Button text.** The board uses English, as the extension's own text does (`media/kanban.js`, `media/squad-chat.js`, `src/kanban.ts`; I found no localization mechanism in the extension **[Unverified]**); the web uses Vietnamese, as the page does (`server/public/app.js`: "Duyệt", "Chờ bạn duyệt"). The reviewer can change any line when approving this spec.

| Where | en (board, MCP) | vi (web) |
| --- | --- | --- |
| Button | Approve all (N) | Duyệt tất cả (N) |
| Dialog title | Approve these N items? | Duyệt N việc này? |
| Dialog button | Approve all (N) | Duyệt tất cả (N) |
| Left-out heading | Needs you (not in this list) | Cần bạn xử lý (không nằm trong danh sách này) |
| States | done (a step: started), refused, failed, changed, gone, skipped, not started | đã duyệt (step: đã bắt đầu), bị từ chối, lỗi, đã đổi nên không duyệt, không còn, bỏ qua, chưa chạy |
| Summary | Approved 1 plan and 1 stage. Started 2 steps; they are still running. 1 changed. | Đã duyệt 1 plan và 1 stage. Đã bắt đầu 2 step, đang chạy. 1 việc đã đổi. |

- **D4. Caps.** 20 items per list, 10 minutes per snapshot (the existing confirmation and web limits), 4,000 characters per stage draft (the existing `defer` cut), at most 5 snapshots kept per window.
- **D5. Steps beyond `maxParallel`.** Left out of the list, not queued (part 1, part 9).

### 11. What the offers gain

- `shown.stage.kind` on a stage offer (`src/observe.ts:384`), so the core and the page know a Release stage. The web page does not need it for the batch (the machine's list already leaves Release out); it is shown on the single stage offer.
- Offer kind `all` (part 2), not an `ApprovalKind`.

## Files and symbols to change

- **New** `src/squad-approve-all.ts`: `pendingApprovals`, `approveBatch`, `batchText`, `refOf`, `ApproveSnapshots` (store), the item and result types, and `executeOffer` moved from `src/observe-command.ts:669-700`.
- `src/observe.ts`: `observeOffers` (`:357-426`): seals extended (step `model`, `effort`, `budgetUsd`; plan `budgetUsd`, allowed commands); `shown.stage.kind`; the offer kind `all` and its `shown` type.
- `src/observe-command.ts`: `offersNow` (`:253-281`) and `execute` (`:669-700`) call the shared module with the same behaviour; `offersToSend` (`:284`) adds the `all` offer from `pendingApprovals(approveAllKinds ∩ allowedKinds())`; `readDecisions` (`:81-92`) accepts kind `all` with `refs`; `carryOut` (`:626-662`) hands an `all` decision to `approveBatch`; `answerDecision` (`:611-619`) writes no audit entry once the core ran.
- `src/mcp-squad.ts` (read tool list) and `src/mcp-squad-run.ts` (write tool), or a new `src/mcp-squad-approve.ts` registered in `xdevMcpTools` (`src/mcp.ts:59-66`): `xdev_squad_pending_approvals`, `xdev_squad_approve_all` (level check without `squadRunTool`'s after-call audit; `count`/`kinds` check; dialog unless tagged `review`).
- `src/mcp.ts`, `src/mcp-transport.ts` (**[Unverified]**: not read): accept the review token besides the main token and tag its requests; `src/remote-review-command.ts`: make the token per session and pass it to that terminal.
- `src/mcp-shared.ts`: `PendingConfirmation` (`:100`) and `defer` (`:268-315`) keep the tool name and its arguments, so a batch that approves an item closes a waiting confirmation for the same run and kind (risk 5).
- `src/mcp-settings.ts`: `lockedSetting` (`:26-29`). `package.json`: the setting, the two tools' descriptions if they are listed there **[Unverified]**.
- `src/remote-review.ts`: `approvalTools` (`:12-15`), `reviewerPrompt` (`:145-157`).
- `src/squad-view.ts`: `approveAll()` (dialog and call), `delivery.web` reuse (`:1645-1651`); `src/squad-messages.ts`: the `approveAll` board message; `src/kanban.ts` (`kanbanPage` `:166-218`), `media/kanban.js`, `media/kanban.css`: the button.
- `src/squad-types.ts` (`GateOrigin.via`, `:473-478`), `src/squad-merge.ts` (`gateBy`, `:341-351`), `src/workflow.ts` (`RunGate.via`, `:192-209`; the stage record), `src/squad-workflow.ts` (`stageBy`, `:28`).
- `server/ops-server.cjs` (`decide`, `:586-619`: kind `all`, rights for every member kind, password if any is strong, `refs`), `server/store.cjs` (the offer and decision records **[Unverified]**: not read), `server/public/app.js` (button and drawer, `offerCard`, `openOffer`), `server/README.md`.
- `README.md`, `docs/sdlc-standard.md`, `CHANGELOG.md` (one line under **Unreleased** per pull request).
- Tests: new `test/squad-approve-all.test.cjs`; extended `test/remote-review.test.cjs`, `test/mcp-squad.test.cjs`, `test/mcp.test.cjs`, `test/mcp-settings-scope.test.cjs`, `test/kanban.test.cjs`, `test/squad-webview.test.cjs`, `test/observe.test.cjs`, `test/observe-command.test.cjs`, `test/ops-server.test.cjs`, `test/ops-web.test.cjs`, `test/sdlc-workflow.test.cjs` (the stage record), `test/squad-worker.test.cjs`.

## Acceptance checks

Test first. `npm test` (build, then `node --test`) passes; one file runs with `node --test test/squad-approve-all.test.cjs`. The core is tested with a stand-in `squad` that counts calls to `approve`, `runStep`, `approveStage` and `delivery.web.merge`.

**Core (`test/squad-approve-all.test.cjs`)**
1. With a pending plan, two runs with a pending step, a stage draft, a blocked step, a passed finished run and an unchecked finished run, kinds `plan, step, stage`, and free run slots for both steps: `items` are the plan, the stage and the two steps; `left` names the blocked step ("needs a typed answer"), both merges ("not enabled") and no call is made.
2. `approveAllKinds: []`: no items, the tool answers "off".
3. A plan with a finding of level `stop`, or with its setup check still running, is in `left` with the reason, not in `items`.
4. A Release stage, a Verify stage whose checks failed, and a draft over 4,000 characters are in `left`; a text stage with a draft of 1,240 characters is an item whose `does` holds the whole draft.
5. A ref that is not in the snapshot refuses the whole call and no method is called. An unknown, expired (fake time, 10 minutes and a second) or already used snapshot is refused; so is an empty `refs`.
6. **Ref and seal.** The same item gives the same ref in two lists taken before and after its content changes. A step's `model` (or brief) changes between the list and the apply, same run and step index: same ref, different seal, the item is `changed` and `runStep` is not called for it; the other items are `done`. A plan replaced by one with a new plan id: its ref is not found, the item is `gone`. With a stand-in hash that makes two 8-hex refs equal, every ref of that list has 16 hex; with two items of the same kind and subject, the list is refused and no snapshot is kept.
7. A step is added or a merge appears after the list: it is not approved and is in `newSince`.
8. Partial failure: the stand-in `approve` throws for the second of three items: the first and third are `done`, the second `failed` with the message (cut to 200 characters, a secret hidden), a later item of the same run is `skipped`, and no undo call is made.
9. A plan approved in the batch does not call `runStep` for its new steps.
10. The plan is approved with the setting's approver and `{ from, by, via: 'approve-all' }`; there is no approver argument.
11. A second `approveBatch` while one runs is refused; an aborted signal leaves the rest `notStarted`.
12. Seals: changing a step's `model`, `effort` or `budgetUsd`, or a plan task's `budgetUsd` or allowed commands, changes the offer's `seal` and not its ref (`test/observe.test.cjs`).
13. With `merge` enabled: a `passed` run is an item; `unchecked`, `failed` and `overridden` are in `left`; a checkout that moved gives a `failed` item with the existing message.
14. A task title with a token in its brief shows the token hidden in `text`.
15. More than 20 pending items: 20 are listed and `left` says how many more.
16. **Run slots.** With `maxParallel` 3 and 1 run working, 4 pending steps: 2 are items, 2 are in `left` ("waits for a free run slot"). If a run starts between the list and the apply, the stand-in `runStep` throws the `requireFree` message for the second step: it is `refused` with that message, and nothing is queued (no later `runStep` call after a slot frees).
17. **"Started" wording.** A step item that is `done` has a message that says "started" and "running"; the summary counts it under `started`, not `approved`.
18. **Last guard.** The stand-in changes the state after the seal check and before the call (a `stop` finding appears) and its `approve` refuses: the item is `refused` with the method's message; the other items go on.

**Audit and record**
19. A batch of 3 refs writes **exactly 4** audit entries, in this order: `approve_all` (written before the first method call, with `snapshot`, `surface`, `count: 3`, `kinds`), then three `approve_all_<kind>` entries in apply order (plan, stage, step), each with `via: 'approve-all'`, the snapshot, the ref and the subject id; a failed item has `ok: false` and the error. Through the MCP tool there is no `squad_approve_all` entry. A call refused as a whole writes exactly 1 entry (`approve_all`, `ok: false`). No entry has more than 20 keys.
20. The plan gate of a run made in a batch has `via: 'approve-all'` and the surface's `from`; a stage approved in a batch has it on its record; a run approved alone has neither (`test/sdlc-workflow.test.cjs`, `test/mcp-squad.test.cjs`).

**MCP and Remote Review**
21. `approvalTools` includes `xdev_squad_approve_all` and not `xdev_squad_pending_approvals`; every name is a tool the server offers; `approvalAskSettings().permissions.ask` has `mcp__xdev_ai__xdev_squad_approve_all`; `allowsApproval` is true for a rule that names it; `reviewerPrompt` names it (`test/remote-review.test.cjs:42-47`, `:67`, `:94-103`).
22. The approve tool exists only at `squadControl: run`; the pending tool at `read` and `run`.
23. **`count` and `kinds`.** A call whose `count` is not the number of refs, or whose `kinds` differ from the kinds of those refs in the snapshot (one missing, one extra, `["plan"]` for a list with a step), is refused as a whole, no method is called, and one `approve_all` entry with `ok: false` is written.
24. **Dialog or not.** Without the review token, with `confirmIn: vscode` and with `confirmIn: client`: `host.confirm` is called once with the whole list text, a "no" changes nothing, and no `needsConfirmation` is returned. With the review token (a request tagged `review`): no `confirm` call, no `needsConfirmation`, and the call acts. Any other tool called with the review token behaves as with the main token (`test/mcp-squad.test.cjs`, `test/mcp.test.cjs`).
25. `xdev_settings_set` for `xdevAi.squad.approveAllKinds` is refused as locked (`test/mcp-settings-scope.test.cjs`). `workerArguments` for each role never contains a rule or tool that names `xdev_squad_approve_all`, and a worker's environment never contains a review token (`test/squad-worker.test.cjs`).
26. With `merge` enabled, a batch that merges a run closes a waiting `xdev_squad_merge` confirmation of the same run; a stage approved in a batch closes a waiting `workflow_request_approval` confirmation.

**Board and web**
27. The board page has the button, hidden when `items` is empty. The `approveAll` message with extra fields (`refs`, `seals`) ignores them; the dialog shows the list; Cancel calls nothing; yes calls `approveBatch` with the snapshot that the dialog showed (`test/kanban.test.cjs`, `test/squad-webview.test.cjs`).
28. **Web kinds are the intersection.** With `approveAllKinds` `["plan", "step", "stage"]` and `xdevAi.observe.approvalKinds` plus the computer's agreement allowing `["step", "merge"]`, the `all` offer lists only steps; with `approveAllKinds` `["plan"]` and the agreement `["step"]`, there is no `all` offer; a kind removed from either between the offer and the decision makes those items `refused` at apply (`test/observe-command.test.cjs`).
29. **Web batch through the core.** The page shows the button with the number of items of the `all` offer and sends **one** decision with the offer's id, seal and refs; the server keeps one decision with `refs`; it refuses the decision (403) when the person lacks the right for one member kind, and asks for the password when a member kind is a strong kind. The machine calls `approveBatch` once with the snapshot it made, the items follow plan → stage → step order, a Release stage, a draft over 4,000 characters, a plan with a running check, steps beyond the free slots and a 21st item are never carried out, a later item of the same run is `skipped`, and the machine's entries are the 1 + N of check 19 with surface `web` (`test/ops-web.test.cjs`, `test/ops-server.test.cjs`, `test/observe-command.test.cjs`).
30. **Forged batches.** Each is carried out as follows and the stand-in methods count no extra call: a decision of kind `all` naming an offer this window did not make → refused "This computer did not offer this."; a decision on the real `all` offer with a ref not in its snapshot → refused as a whole, nothing done; a decision on the real `all` offer whose `refs` name a Release stage or a merge that is not in the snapshot → refused as a whole; a single `step` decision carrying `batch: true` and `refs` of other offers → carried out exactly as a single decision for its own offer, the other refs ignored; the same `all` decision a second time → "This yes was carried out before." (`test/observe-command.test.cjs`, `test/ops-server.test.cjs`).
31. A state or a payload from before this change loads: no `via`, no `refs`, no `all` offer; offers with the old seals are refused as "did not offer this" once.

## Open questions

**Decided by the reviewer, 2026-12-15:** (1) all four surfaces, in the recommended order, as four pull requests; (2) default kinds `plan`, `step`, `stage`; Release stays out; (3) **merge may join a batch**, only for a run whose check state is `passed` and only when the person turned it on in `xdevAi.squad.approveAllKinds` (off by default; never `unchecked`, `failed` or `overridden`); (4) push and deploy stay out of every batch in this version; (5) **add `xdev_squad_run_step` to `approvalTools`**, so starting a step in Remote Review asks for Allow once too (a separate small change, with its test in `test/remote-review.test.cjs`). The questions below are kept for their reasons.

Only the reviewer can answer these.

1. **Surfaces and order.** Recommended: core, MCP tool (with the review token), board button, web button, as four pull requests. Or only some?
2. **Kinds by default.** Recommended `plan`, `step`, `stage`. Does `step` stay (it starts workers and spends, and is approved without its brief being shown, part 0)? Does Release ever join (it commits in every worktree)?
3. **Merge in a batch?** Recommended: not by default; if the reviewer allows it, only for a run whose check state is `passed`, switched on by `approveAllKinds`, never `unchecked`, `failed` or `overridden`. And if "CI not green" must mean a pipeline, not only the verify commands, that needs new code to read the pipeline **[Unverified]**.
4. **Push and deploy in a batch, ever?** Recommended: not in this version. If yes later: which extra act (a second Allow once through `xdev_confirm`; the password on the web; a separate dialog on the board)? Deploy only opens a merge request that people merge in GitLab; is that enough to treat it differently from push?
5. **`xdev_squad_run_step` is not in `approvalTools`.** In Remote Review the lead can start a step with no Allow once today **[Inference]**. Leave it (this design does), or add it (that changes the default two-layer prompt, which this document does not do on its own).

## Files changed by this document

Only `docs/specs/2026-12-15-approve-all-design.md`. No code, no setting and no other document is changed.
