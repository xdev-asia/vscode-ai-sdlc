# Every workspace folder is a project (T1): design

Status: draft for the reviewer. Nothing here is built. T1 of `docs/sdlc-roadmap.md`, approved on 2026-12-09 as "Each folder with a repository connects as its own project, with one consent for the workspace" (`docs/specs/2026-12-09-platform-gaps-design.md`). The reviewer asked for it on 2026-12-23.

Read from `feat/team-store` at `d2ef812`. A claim about the code cites `file:line`. **[Inference]** marks what was not read or run.

## Goal

A window or a daemon project with several folders shows each repository's runs under that repository's own project on the operations web. A teammate who opens only that repository finds them there.

## What exists today

| What | Today | Source |
| --- | --- | --- |
| The project that is sent | The first folder. Runs in every other folder go under it too | `src/observe-link.ts:291`, `:439` |
| A run | Has the paths of its repositories from the moment its plan is approved | `src/squad-plan.ts:492` |
| The token | One per computer, good for any project | `server/ops-server.cjs:613` |
| Skills, notes, documents, the workflow, the plan | One set for the whole workspace, with no folder on them | `src/observe-link.ts:533`, `:476` |
| Two windows that send the same project | Each picture marks the other window's working runs as stopped and closes its workflow | `server/store.cjs:458`, `:480` |

The last line is a fault of today. It was run on 2026-12-23 against `server/store.cjs`:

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

The first folder's project is the **home project**: what is sent today stays there, except the runs of other folders.

### 1. Which project a run belongs to

A run belongs to the folder of its first repository (`run.trees[0].repo`): the folder it is, lies in, or contains, the longest path first. It keeps that project for good. A run with no repository belongs to the home project.

A run that changes two repositories is one record with one cost, so it is shown once, in the project of the first one. Its branches in the other are named there as today.

Two folders of the same git remote, such as two worktrees, are one project.

### 2. What goes where

| What | Project |
| --- | --- |
| Runs, their live log, and offers about them (step, merge, push, deploy) | The run's |
| The workflow with its documents and stage offers; a waiting plan and its offer | Home |
| The workflow's name and stage, without documents and offers | Also each project that has one of its runs, so that the page **Giá trị** groups them into one change |
| Skills, notes, artifacts, the list of the knowledge repository, audit entries | Home |
| Accounts and quotas | Every picture, because the server keeps the last list of a computer (`server/store.cjs:501`) |

**Approve all** makes one offer per project, with that project's items only. A person who may see one project never says yes to work in another.

### 3. The agreement

What was agreed on this computer is never widened by a setting or an update.

- **Connect** lists the folders with a repository, each with the project it becomes, all picked. The confirmation names the picked ones. One yes covers them. At most 20.
- The agreement keeps for each folder its path, its project and the time of the yes. That record stays after **Disconnect**.
- **A run that started before the yes to its folder stays in the home project.** Moving it would leave a copy and count its cost twice.
- **A folder that is not picked, or was added to the workspace later, is not sent.** The section **Team** names it, with the button **Folders…**; a notice says it once.
- **A workspace that is connected already** goes on exactly as today until a person chooses the folders. With several folders it gets the notice once.

### 4. Sending

`createObserve` keeps one `ObserveSender` for each project instead of one, so each has its own retry, documents and log position. An unchanged project sends nothing until its usual five minutes. A project that the server refuses, such as one that belongs to another workspace of the site, does not hold up the others; **Team** names it with the reason. A refused token stops all, as today. The turn between VS Code and the daemon stays one for the whole workspace.

Decisions are asked for each project that has a fresh offer. A yes is carried out by the same code and checks as today.

### 5. The server

Each picture gains `source`: which workspace of the computer sent it, as a hash of its state key and the machine's token. It names no folder. The server then compares like with like:

- A run is gone, or a workflow is closed, only when the **same source** no longer reports it.
- Offers are kept per source, and count while that source has sent in the last 15 minutes. A run is "máy im lặng" by its own source too.
- "Started to wait" for phones is worked out per source, so two windows cause no repeated notifications.

A picture without `source` is treated as today. An older server ignores the field: folders become projects there too, but the fault between two windows stays until the server is updated.

### 6. What a person sees

- **Team**: "Connected to …: shop-api, shop-web", the folders that are not sent, and **Folders…** (`xdevAi.observe.folders`).
- `xdev_observe_status` lists `projects` with the last send and error of each; `project` stays the home project.
- The site needs no new page.

### Turned down

- **Sending a run to every project it touches**: its cost would count in each.
- **Splitting a run's steps by repository**: a change would have two half runs, with step numbers that fit neither the offers nor the log.
- **Moving old runs to their folder's project**: see part 3.
- **A connection per folder**: several questions for one workspace, and T1 asks for one consent.

## Files and symbols to change

| File | Change |
| --- | --- |
| `src/observe-projects.ts` (new) | Pure: `folderOf(run, folders)`, `splitByProject(snapshot, folders, since)` |
| `src/observe-link.ts` | `Consent.folders`, `project` → `projects`, `payload`, `senderFor`, `round`, `offersToSend`, `batchOffer`, `askDecisions`, `askToConnect`, `status`, `line`, new `folders()` |
| `src/observe.ts` | `ObservePayload.source`; the name of a repository in `deploys`; `observeConsent` names the folders |
| `src/squad-approve-all.ts` | `LeftOut` gains the run it is about |
| `src/observe-command.ts`, `src/host.ts`, `src/squad-html.ts`, `package.json`, the daemon's bridge | The command and button **Folders…** |
| `server/store.cjs`, `server/push.cjs` | `source`, in part 5 |
| `docs/operations-web-fields.md`, `README.md`, `server/README.md`, `CHANGELOG.md`, `docs/sdlc-roadmap.md` | The new field and behaviour |

## Acceptance checks

`npm test` passes, with tests against a real `ops-server.cjs` that show:

1. Two folders with two remotes: each project has its own runs, and the costs of both add up to the workspace's.
2. A run in two repositories shows once.
3. A connected workspace after the update sends the same picture as before, apart from `source`, until folders are chosen.
4. After folders are chosen, a run from before stays in the home project and a new one goes to its folder's. No run is in both.
5. A folder that is not picked, or is added later, is never sent, by name either as a project or in a run.
6. A yes on the web to a run of the second folder is carried out once. A person who sees only one project is offered nothing of the other, in **Approve all** too.
7. A workflow with runs in both folders is one change in each project, with that project's cost; its documents are in the home project only.
8. The example above with two windows: every working run stays active and both workflows stay open; a run removed in one window is gone. No phone is told twice.
9. The new extension with the server of 0.44.0, and the extension of 0.44.0 with the new server, both work as described in part 5.
10. The second project refused by the server: the first goes on, and **Team** says why.
11. The same through a daemon with a `.code-workspace` project. All e2e suites and `npm run test:browser` pass.

## Open questions

1. **Skills, notes and documents.** Recommended: they stay with the home project. They carry no folder today, so nothing can tell which belongs where. A teammate who opens only the second repository does not get them; what is meant for every project can be put on the workspace's shelf on the site.
2. **A folder added later.** Recommended: not sent until a person says yes. Today its runs are sent under the first folder without a question.
3. **A run in two repositories.** Recommended: whole, in the project of its first repository.
4. **Several repositories below one folder**, such as `work/` with `work/api` and `work/web`. Recommended: they stay one project, as T1 was approved. If your team opens such a parent folder, T1 changes nothing for it: say so, and the unit becomes the repository instead of the folder. The rest of this design holds.
