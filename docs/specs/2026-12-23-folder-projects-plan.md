# Every workspace folder is a project (T1): the code plan

Status: settled on 2026-12-23 with the recommended option of each choice, as the reviewer allowed the same day. Branch: `feat/folder-projects`, from `feat/service-install`.

Source of truth: `docs/specs/2026-12-23-folder-projects-design.md` (**the spec**), its acceptance checks 1 to 12. Where the code asks for something the spec does not say, the choice is in the table below.

## Steps, each with its tests first

1. The server: `source` in pictures and in the request for decisions (`server/store.cjs`, `server/push.cjs`, `server/ops-server.cjs`), and changes in two projects on **Giá trị** (`server/value.cjs`, `server/public/app.js`). Tests: `test/ops-source.test.cjs`, `test/value.test.cjs`. Checks 8, 9 and 10.
2. The record of the folders and the project of a run (`src/observe-projects.ts`). Test: `test/observe-projects.test.cjs`. Checks 1, 2, 4 and 5.
3. Sending one picture for each project, its offers and its decisions (`src/observe.ts`, `src/observe-link.ts`). Test: `test/observe-project-folders.test.cjs`, against a real `ops-server.cjs`. Checks 1 to 9 and 11.
4. The questions of **Connect** and **Folders…**, the notice, the section **Team**, the command, the daemon. Checks 5, 6 and 12.
5. `docs/operations-web-fields.md`, `README.md`, `server/README.md`, `CHANGELOG.md`, `docs/sdlc-roadmap.md`.
6. The new xDev AI with the server of `v0.44.0`, and the `v0.44.0` client with the new server, once by hand (check 10); an independent review; the whole test run.

## Choices

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 1 | Where `spans` is | On each run of such a change, not on the workflow. A parallel plan without a workflow has the same double saving, and a workflow has a row on **Giá trị** only through its runs | On the workflow: a plan with one task in each repository, the usual case, would save the baseline twice |
| 2 | A change in two projects on **Giá trị** | Counted, with its time and cost; only the saving is left out, and it is not named as one without a cost | Not counted: the page would hide work that was delivered and checked |
| 3 | A change of which one run is not sent | It has `spans` too, as its cost on the site is not whole | To show a saving that leaves out work |
| 4 | A repository that several folders lie in, or that lies in several | A folder that the repository is or lies in comes before folders inside it. Of several folders inside it: one that is sent, then the first | The longest path in every case: a folder deep in the home repository that was not picked would stop every run of home |
| 5 | A workflow with a run, or a waiting plan, in a folder that is not sent | Its documents and drafts up to the plan are sent. From the plan on they name repositories and runs, so they stay here, with the report and the evidence file, and its later stages are approved on the computer | To send them: they would hold the name of that folder |
| 6 | An audit error that names a folder that is not sent | Sent without its text | To send the name |
| 7 | The record keeps the project of a folder | It is read from git again every ten minutes, as today, and kept in the record for the day the folder is gone | To keep the first one: a remote that is added later would never count |
| 8 | A folder that was picked, taken off and picked again | The time of the first yes stays | A new time: its runs from between would move to home |
| 9 | VS Code and the daemon pick different folders | The record has the last choice. A host sends a folder only when the record and its own agreement both say so | A choice for each host: a run would come and go with the turn |
| 10 | A decision that a window without `source` asks for | It is given only what was offered without one | By machine, as before: an old window beside a new one would take its yes and refuse it |
| 11 | Pictures that are due together | Sent side by side, one for each project | One after the other: a site that does not answer would hold each up for 15 seconds |
| 12 | What of a run that went into a run of another project is sent | The time that run was delivered; its id only when it is sent too | The id of a run that is not sent |
