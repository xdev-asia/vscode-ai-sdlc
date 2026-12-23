# Every workspace folder is a project (T1): design

Status: approved by the reviewer on 2026-12-23, with the recommended answer to each of the four questions at its end. The plan is settled by Lead with the recommended options, as the reviewer allowed the same day. T1 of `docs/sdlc-roadmap.md`, approved on 2026-12-09 as "Each folder with a repository connects as its own project, with one consent for the workspace" (`docs/specs/2026-12-09-platform-gaps-design.md`). The reviewer asked for it on 2026-12-23. This revision takes in an independent review of the first draft (`270e34f`).

Read from `feat/team-store` at `d2ef812`. A claim about the code cites `file:line`. "Run" was run on 2026-12-23 against `server/store.cjs` or `server/push.cjs` with a temporary folder.

## Goal

A window or a daemon project with several folders shows each repository's runs under that repository's own project on the operations web. A teammate who opens only that repository finds them there.

## What exists today

| What | Today | Source |
| --- | --- | --- |
| The project that is sent | The first folder. Runs in every other folder go under it too | `src/observe-link.ts:291`, `:439` |
| A run | Has the paths of its repositories from the moment its plan is approved | `src/squad-plan.ts:492` |
| The token | One per computer, good for any project of its workspace on the site | `server/ops-server.cjs:613` |
| Skills, notes, documents, the workflow, the plan | One set for the whole workspace, with no folder on them | `src/observe-link.ts:533`, `:476` |
| VS Code and the daemon on one computer | Hold the same runs and take turns. Each has a token and an agreement of its own | `src/observe-link.ts:322`, `src/observe-turn.ts` |
| Two windows that send the same project | Each picture marks the other window's working runs as stopped and closes its workflow | `server/store.cjs:458`, `:480` |

The last line is a fault of today (run):

```text
window 1 sends: run-window1:active | wf-1:open
window 2 sends: run-window1:stopped(gone) run-window2:active | wf-1:closed wf-2:open
window 1 sends: run-window1:active run-window2:stopped(gone) | wf-1:open wf-2:closed
```

It needs one repository open in two windows with different folders. T1 makes that common, so its repair is part of T1.

## Non-goals

- Splitting skills, notes and documents by folder (question 1).
- A project for each repository *below* one folder (question 4).
- One Squad board per folder.

## Design

The first folder's project is the **home project**. What is sent today stays there, except the runs of other folders.

### 1. The record of the folders

One record per workspace and address of the site, in `squad-state/<key>.folders.json` beside the state that VS Code and the daemon share. It holds:

- `source`: a random id of this workspace (part 6).
- Which folder is home: the first one when the record is made. It stays home when the order of the folders changes, or its notes would move to another project's shelf.
- For each folder that a person was asked about: its path, its project, whether it is sent, and since when.

It is not part of the agreement: it stays after **Disconnect**, so that connecting again does not move a run. It says **where** a run goes. Each host's own agreement still says **whether** that host may send it.

### 2. Which project a run belongs to

Folders are compared by `pathKey` (`src/squad-worktree.ts:129`), since git gives real paths. The folder of a repository is the longest path in the record that it is, lies in, or contains. The first line that fits decides:

| Case | The run goes to |
| --- | --- |
| No record yet: connected by an older version, and nobody chose folders | Home, as today |
| It has no repository | Home |
| One of its repositories is in a folder that is not sent, or that nobody was asked about yet | Nowhere: it is not sent |
| It started before the yes to the folder of its first repository | Home |
| Otherwise | The project of the folder of its first repository |

- **On a first connect the yes covers all runs**, since the site has none of them. Where the workspace was connected before, the time of the yes counts: moving older runs would leave a copy and count their cost twice (run). One case cannot be told apart: a workspace that was disconnected before this update and is connected again after it. Its older runs in other folders then show twice.
- A folder that is taken out of the workspace stays in the record and its runs stay where they are.
- A run that changes two repositories is one record with one cost. It shows once, in the project of the first, with its branches in both, as today.
- Two folders of one git remote, such as two worktrees, are one project. A repository without a remote is known by its folder's name, so a teammate's folder of the same name is the same project (`src/observe.ts:275`). **Connect** says so beside such a folder.

### 3. What goes where

| What | Project |
| --- | --- |
| Runs, their live log, and offers about them (step, merge, push, deploy) | The run's |
| The workflow with its documents and stage offers; a waiting plan and its offer | Home |
| The workflow's name, stage and runs, without draft, documents, waiting plan or offers | Also each other project that has one of its runs, so the page **Giá trị** groups them |
| Skills, notes, artifacts, the list of the knowledge repository, audit entries | Home |
| Accounts and quotas | Every picture, because the server keeps the last list of a computer (`server/store.cjs:501`) |

- A project is sent from the yes on, also while it has no run. Its first picture tells no phone (`server/push.cjs:202`), so without this the first run would wait unnoticed; and its last run could never be taken off.
- **Approve all** makes one offer per project, with that project's runs only.
- **A waiting plan is offered on the site only when every folder it works in is sent.** Otherwise it is approved on the computer.
- A yes to a plan, or to a run in two repositories, reaches every repository that the offer names, as today. A yes to anything else reaches only the project it is shown in.
- The copy of a workflow has no draft and no waiting plan, or phones would be told twice (run).

**The page Giá trị.** A workflow with runs in two projects is a change in each, with that project's cost. The baseline of both would then be saved twice: 6 hours of today became 6 and 6 (run). Such a change shows its time and cost, and no saving, with the reason "Thay đổi làm ở nhiều dự án". The copy and the original say so with `spans`. A run that was combined into a run of another project is sent with that run's delivery time, or it would never count as delivered.

### 4. The agreement

What was agreed on this computer is never widened by a setting or an update.

- **Connect** lists the folders with a repository, each with the project it becomes, at most 20. Home is always sent and is shown as such. The others are picked beforehand, except the folder of the knowledge repository. The confirmation names what is sent; one yes covers it.
- **A folder that is not picked, or was added later, is not sent.** The section **Team** names it, with the button **Folders…**; a notice says it once.
- In a text of a run that is sent, a path into a folder that is not sent reads `<folder>`, not its name.
- **A workspace that is connected already** goes on exactly as today until a person chooses the folders. With several folders it gets the notice once.
- **The second host.** When VS Code has chosen the folders and the daemon's own agreement is from before, the daemon sends the home project's runs only, and **Team** says that the other folders need a yes there too. It never sends them to home. A host that is still on 0.44.0 knows neither the record nor the turn: VS Code and the daemon on one computer are updated together, and the README says so.

### 5. Sending

`createObserve` keeps one `ObserveSender` for each project, so each has its own retry, documents and log position. An unchanged project sends nothing until its usual five minutes. A project that the server refuses, such as one that belongs to another workspace of the site, does not hold up the others; **Team** names it with the reason. A refused token stops all, as today. The turn between VS Code and the daemon stays one for the whole workspace.

### 6. The server

Each picture and each request for decisions carries `source`, the random id of the record. It names nothing. The server then compares like with like:

- A run is gone, or a workflow is closed, only when the **same source** no longer reports it.
- Offers and decisions carry the source. A window is given, and answers, only the yes to its own offers. Today's rule by project would let the other window take a yes and refuse it: "This computer did not offer this" (run). When VS Code and the daemon change turns, an offer and its waiting yes go along, as today.
- Offers count while that source has sent **that project** in the last 15 minutes. A run is "máy im lặng" by the same measure.
- "Started to wait" for phones is worked out per source, so two windows cause no repeated notifications.

Without `source`, from an older xDev AI or in what the server kept from before, everything is compared as today; the first picture with a source that reports a run or a workflow takes it over. An older server ignores the field: folders become projects there too, but the faults between two windows, and the double saving, stay until the server is updated.

### 7. What a person sees

- **Team**: "Connected to …: shop-api, shop-web", the folders that are not sent, and **Folders…** (`xdevAi.observe.folders`).
- `xdev_observe_status` lists `projects` with the last send and error of each; `project` stays the home project.
- The site needs no new page.

### Turned down

- **Sending a run to every project it touches**: its cost would count in each.
- **Splitting a run's steps by repository**: a change would have two half runs, with step numbers that fit neither the offers nor the log.
- **An agreement shared by VS Code and the daemon**: each has its own token and says for itself what it sends.
- **A connection per folder**: several questions for one workspace, and T1 asks for one consent.

## Files and symbols to change

| File | Change |
| --- | --- |
| `src/observe-projects.ts` (new) | Pure: the record, `projectOfRun(run, record)`, `splitByProject(snapshot, record)` |
| `src/observe-link.ts` | `Consent.folders`, `project` → `projects`, `payload`, `hide`, `senderFor`, `round`, `offersToSend`, `batchOffer`, `askDecisions`, `askToConnect`, `status`, `line`, new `folders()` |
| `src/observe.ts` | `ObservePayload.source`, `workflow.spans`; the name of a repository in `deploys`; `observeConsent` names the folders |
| `src/squad-approve-all.ts` | `LeftOut` gains the run it is about |
| `src/observe-command.ts`, `src/host.ts`, `src/squad-html.ts`, `package.json`, the daemon's bridge | The command and button **Folders…** |
| `server/store.cjs`, `server/push.cjs`, `server/ops-server.cjs`, `server/value.cjs`, `server/public/app.js` | `source` in part 6; the reason on **Giá trị** |
| `docs/operations-web-fields.md`, `README.md`, `server/README.md`, `CHANGELOG.md`, `docs/sdlc-roadmap.md` | The new fields and behaviour |

## Acceptance checks

`npm test` passes, with tests against a real `ops-server.cjs` that show:

1. Two folders with two remotes: each project has its own runs, and the costs of both add up to the workspace's. A first connect sends older runs to their own project.
2. A run in two repositories shows once.
3. A connected workspace after the update sends the same picture as before, apart from `source`, until folders are chosen.
4. After folders are chosen, an older run stays in home and a new one goes to its folder's project. Disconnecting, connecting again, taking the folder out of the workspace and changing the order of the folders leave every run in one project.
5. A folder that is not picked, or is added later, is not sent: no request holds its name, its path or a run in it. A run in it and in a sent folder is not sent, and a plan with a task in it is not offered.
6. VS Code with chosen folders and a daemon with an older agreement, taking turns: no run is in two projects, and the cost is counted once.
7. A yes on the web to a run of the second folder is carried out once. A person who sees only one project is offered no run of the other, in **Approve all** too.
8. A workflow with runs in both folders is one change in each project, with that project's cost and no saving. Its documents are in home only, and a phone is told of its draft once.
9. The example above with two windows: every working run stays active and both workflows stay open; a run removed in one window is gone. A yes to an offer of one window is carried out by that window, whichever asks first. No phone is told twice. A window that closes: its offers end after 15 minutes while the other goes on.
10. The new xDev AI with the server of 0.44.0, and xDev AI 0.44.0 with the new server, both work as described in part 6. A run that was active before the server's update and is removed after it is gone.
11. The second project refused by the server: the first goes on, and **Team** says why. A second project without a run is on the site after the yes.
12. The same through a daemon with a `.code-workspace` project. All e2e suites and `npm run test:browser` pass.

## Open questions

1. **Skills, notes and documents.** Recommended: they stay with the home project. They carry no folder today, so nothing can tell which belongs where. A teammate who opens only the second repository does not get them; what is meant for every project can be put on the workspace's shelf on the site.
2. **A folder added later.** Recommended: not sent until a person says yes. Today its runs are sent under the first folder without a question.
3. **A run in two repositories.** Recommended: whole, in the project of its first repository.
4. **Several repositories below one folder**, such as `work/` with `work/api` and `work/web`. Recommended: they stay one project, as T1 was approved. If your team opens such a parent folder, T1 changes nothing for it: say so, and the unit becomes the repository instead of the folder. The rest of this design holds.
