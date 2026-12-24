# Every workspace folder is a project (T1): the code plan

Status: settled on 2026-12-23 with the recommended option of each choice, as the reviewer allowed the same day. Branch: `feat/folder-projects`, from `feat/service-install`.

Source of truth: `docs/specs/2026-12-23-folder-projects-design.md` (**the spec**), its acceptance checks 1 to 12. Where the code asks for something the spec does not say, the choice is in the table below. Rows 13 to 31 come from the independent review of step 6: it found 24 faults, each was shown by a test that failed, and all are repaired.

## Steps, each with its tests first

1. The server: `source` in pictures and in the request for decisions (`server/store.cjs`, `server/push.cjs`, `server/ops-server.cjs`), and changes in two projects on **Giá trị** (`server/value.cjs`, `server/public/app.js`). Tests: `test/ops-source.test.cjs`, `test/value.test.cjs`. Checks 8, 9 and 10.
2. The record of the folders and the project of a run (`src/observe-projects.ts`). Test: `test/observe-projects.test.cjs`. Checks 1, 2, 4 and 5.
3. Sending one picture for each project, its offers and its decisions (`src/observe.ts`, `src/observe-link.ts`). Tests, against a real `ops-server.cjs`: `test/observe-project-folders.test.cjs` for checks 1 to 9 and 11, `test/observe-project-folders-unsent.test.cjs` for choices 13 to 21 and 30, `test/observe-project-folders-once.test.cjs` for choices 22 to 29.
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
| 13 | The record of the folders is lost or damaged | The agreement of each host keeps a copy. With the home folder alone it is written back. With more, nothing is sent: **Team** and a notice ask to choose again, starting from what was chosen last | To read it as "nobody chose": every run would go to home, also one in a folder that is not sent |
| 14 | A run of the workflow that was removed | The workflow keeps when it began and its repositories, so what may be sent of the workflow stays the same | To judge by the runs that are left: the plan and the report would go out once the run in the folder that is not sent is cleaned up |
| 15 | The evidence file of a release, as an artifact of the library | It keeps the repositories it tells of and goes only when all of them are sent. One from an older version goes on only when the site has that text already | To send it as any artifact: it tells of the runs in that folder |
| 16 | Folders that are one place, or that take the place of another: two in one git repository, one that was moved, one inside home, the only one replaced | One choice for each git repository, since a run keeps only its repository. A folder with the remote of a recorded one that is gone from the disk is that one, moved. Any other folder that nobody chose is not sent, also inside a sent one | To go by the path alone: a run in the second folder of a repository would be sent although the agreement says it is not |
| 17 | An audit error about a run that is not sent | Sent without its text when it has the title, the branch or the id of that run | To look for the names of folders only |
| 18 | A plan with a task in a folder that is not sent | It is not counted on the site either, so no phone is told of it | To send the number of its tasks: a phone would call a person to something that the site cannot show |
| 19 | The choice changes while a picture is made or the library is synced | The picture is made again; the sync stops and starts again | To send what was allowed when it began |
| 20 | The knowledge repository is a folder that is not sent | Its address, and the paths and titles of its documents, go with the team library as part 3 says. The question, the agreement and **Team** say so | To hold the list back, as check 5 taken by the word asks: the team would lose it by a choice about runs |
| 21 | A path from another folder into one that is not sent, such as `../quarry/a.ts` | It reads `<folder>`, as a whole path does | To hide whole paths only: people and agents write the short one |
| 22 | A run that only the other host of the computer may send | The picture has its id in `elsewhere`, and the site leaves it as it is | To say nothing: the site would take it for removed at each change of turn |
| 23 | A run that the site has in another project of the same person, as when a remote is added later | It moves with its log and its cost. Only for a machine that sends `source` | To keep both: its cost would count twice |
| 24 | The check of a run that went into a run of another project | The state of that run, without its reasons | Its own state: the work was checked after it was combined |
| 25 | **Folders…** is answered in both hosts at once | The answer is put into the record as it is by then: home, the time of a first yes and folders that the question did not name stay | The last answer replaces the record: runs would move |
| 26 | A project is taken off while a yes to it is on its way | One last picture with the answer and nothing of its runs. An answer that did not arrive is not taken to another site | To drop the answer: the site would show the yes as waiting |
| 27 | The name of the repository of a deploy | The project of its folder | The home project: wrong once the order of the folders changed |
| 28 | A folder that is picked after the workspace was connected | The question and the agreement say that its earlier runs go to home, as part 2 has it | "Its runs go to a project of their own", which is not so for those |
| 29 | The notice after **Connect** and **Folders…** | It names the projects that arrived, and says of each other one why not | One sentence for all of them |
| 30 | More than twenty folders | Those that were chosen before come first. The agreement, **Team** and a notice name the ones left out, with the reason | To leave them out without a word |
| 31 | A window that never comes back | Its working runs and open workflows end after 30 days without a picture; the next picture brings them back | To wait for the same source for ever, as part 6 alone would |
