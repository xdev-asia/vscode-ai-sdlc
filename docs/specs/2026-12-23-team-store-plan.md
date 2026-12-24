# The team's store in the daemon (W2): the code plan

Status: settled on 2026-12-23 with the recommended option of each choice, as the reviewer allowed on 2026-12-22. Branch: `feat/team-store`, from `feat/auto-approve`.

Source of truth: `docs/specs/2026-12-22-standalone-server-design.md` (**the spec**), its part 4 and its acceptance checks 9 to 11, and `docs/specs/2026-12-12-standalone-web-design.md` (**the design**), its part 4. Where the code asks for something neither says, the choice is in the table below.

## Goal

1. A project on the daemon's page is connected to the operations web as a VS Code window is: what it sends, the library, approvals from the web, and the knowledge repository.
2. T2: no text of a teammate is lost when two machines change the same note or artifact, and the earlier versions can be read on the site.
3. T6: one command makes a backup of the operations web, and one restores it.

## Not in this plan

- W3 (a public address of the daemon) and W4 (VS Code as a window onto the daemon).
- A button that puts an earlier version back. The site shows its text; a person saves it again. The spec asks that it can be read.
- The fields of a note that the server does not keep today (`repo`, `paths`, `roles`, `tags`). They are sent, as before, and are on the written list.
- Notion, Spec Kit, the Overview and the audit page of the design's phase 3.

## What the code says

1. **`src/observe-command.ts` needs `vscode` for** settings, trust, the first folder, state, secrets, dialogs, the progress notice and seven commands. Everything but the commands and the question to reload an old window is on `Host`.
2. **A conflict is found on the machine, not on the server.** `planLibrarySync` compares three hashes; with both changed, "this machine's copy wins" and is sent. A teammate's change that lands between the read and the send of one sync is overwritten without either side knowing.
3. **A first sync has no common version.** A machine that joins with an artifact named as one on the server replaces it.
4. **`Library.apply` keeps one text of each item.** An artifact is written over in place; a crash in the middle leaves half a file.
5. **The notice "restored from an older copy" exists already**: a server whose revision went back is filled again from the machines, and nothing is deleted on them (`server/README.md`).
6. **The files of the server are written at different moments.** `store.json` follows up to a second after a document. A copy taken by hand can hold a document that its record does not know, or half of one.
7. **The daemon keeps one audit log for all of its projects** (`src/daemon/main.ts`), and the error of an entry can name a folder of this computer. Both would go to the site of one project.
8. **The daemon opens a project when a page shows it.** After a restart nothing is sent until then.
9. **The daemon may use code-server's data folder** (W0), so VS Code and the daemon can hold the same runs. The design's part 4 asks for one sender at a time.

## Choices

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 1 | Who finds a change on both sides | The server, while it writes: each note and artifact is sent with `base`, the hash both sides last agreed on (empty: none). When the text it holds is neither that one nor the new one, it is kept as a copy | The machine: it cannot see what landed after it read. A machine of an older version sends no `base`; then the earlier version is kept and no copy is made |
| 2 | Which text keeps the name | The one that comes later, as today; the teammate's becomes the copy | The other way round: the file a person just saved would change under them |
| 3 | What a copy is | An item like the others, so every machine has both texts: a note with an id made from the text, its source naming the author; an artifact named `<name> (kept copy)`. Only a text that differs is copied, not a pin or a description | A copy on one machine, as skills have: the spec wants both machines to end the same |
| 4 | Skills | A change on both sides stays the disabled "(sync copy)" of today; the server keeps the earlier versions | A shared copy: every agent would get two sets of instructions |
| 5 | A server that was restored from an older backup | It is filled from the machines as today, with no `base`: earlier versions, no copies | Copies: every item changed since the backup would be there twice |
| 6 | How many versions | The newest 20 of an item, at most 2,000,000 characters. Those of a deleted item stay 90 days | All of them: 100 documents of 200,000 characters grow without end |
| 7 | Who reads the versions | Members, Leads and Admins who see the project, and it is in the record of reads. A Viewer does not | A new right |
| 8 | A secret that was saved by mistake | An Admin or a Lead removes the earlier versions of an item with **Xoá các bản cũ**. Until now deleting the item was enough | To keep them whatever happens |
| 9 | Where the versions are | One file per item in `library/<shelf>/history/`, so removing a project removes them | In `library.json`: it is written whole at each change |
| 10 | How a backup is taken | By the command itself, with the server running or not: it reads a record, then each document it names. A document that changed in between is newer than its record, so the record in the backup gets its hash and size | An address of the server that makes it: a new way to get everything out at once. A stopped server: nobody would do it every day |
| 11 | The file | `.tar.gz`, mode `0600`, with a list of the files and their SHA-256 at the end. The command never writes over a file | A format of our own: nobody could look into it |
| 12 | What a backup holds | Everything in the data folder that the server made, also the hashes of passwords and tokens and the push key. The command and the README say so | To leave them out: every person and machine would have to be let in again |
| 13 | Where a restore goes | Only into a data folder with no records. Every file is checked before the first one is put in place | `--force`: one wrong path would delete the team's data |
| 14 | Where the page has the commands | A section **Team** on the Project tab of Squad, in VS Code too: the operations web (Connect, Sync now, Open, Disconnect) and the knowledge repository (Choose, Update) | A page of its own: the same dialogs, one more place |
| 15 | The names in the messages | VS Code names its commands, the page names the button and the tab | One sentence for both: the page has no command palette |
| 16 | A daemon that restarts | It opens the trusted projects that are connected (`xdevAi.observe.enabled`), so they go on without a page | To wait for a page: on a server nobody would notice |
| 17 | VS Code and the daemon on one data folder | One sends: `squad-state/<key>.observe.json` names the host, renewed every 30 seconds; the other says who sends and waits until it is 90 seconds old (the design, part 4) | Both: every run would be there twice |
| 18 | The audit log of several projects | In the daemon an entry names its project, and a project sends its own entries and those of no project | A file for each project: the log is one record of this computer |
| 19 | Folders of this computer in a text | The home folder, the data folder and the folders of the project are replaced by `~`, `<data>` and the folder's name in every short text that is sent | To trust that no message names one |
| 20 | The knowledge repository of a project with one folder | As in VS Code: a folder of the project. The team's documents beside the code need a `.code-workspace` file with both folders | Any folder of the computer: the setting names a folder of the workspace |
| 21 | The written list of fields | `docs/operations-web-fields.md`, a table a person can read; the test reads the same file | A list in the test only: nobody would read it |

### Settled while building

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 22 | Two VS Code windows of one project | Both send, as before: the turn of choice 17 is between VS Code and the daemon only | One of them: a window that sleeps would hold the others back for 90 seconds |
| 23 | Disconnect on the tab | It asks first; the VS Code command does not, as before | No question: the button is beside **Open** |
| 24 | What a machine keeps as agreed after a sync | The server's text only when this machine had it during the sync. Else the text agreed before stays, so the next sync sees a change on both sides | The server's newest list, as before: a teammate's change that arrived during the sync, or that the memory folder refused, was written over by the old text at the next sync |
| 25 | A copy that was made | The machine syncs again at once, so that it has the copy too | To wait for the next minute |
| 26 | The order of the checks before sending | Trust first: the daemon does not read the settings of a project that is not trusted, and would say that sending is turned off | The setting first |
| 27 | Documents and stage drafts | The usual shapes of a secret are hidden in them too, and at the end of a text that was cut | Live log, titles and errors only, as before |
| 28 | The library | Sent as it is written, folders and all, because it comes back to the machines as instructions | To replace folders: each sync would change the text of its author |
| 29 | The sentence of the consent about a plan's briefs | "read in Squad on this computer or in the Lead session", for VS Code and the page. `test/observe.test.cjs` follows it | "in VS Code": wrong on the page |
| 30 | A new field that no test sets | A test reads the types of what is sent and wants each of their fields on the list | To trust the example project of the test: it missed eight fields |
| 31 | `xdev_audit_log` of a project | Reads the whole log of the computer, as before; only what is sent is filtered (choice 18) | To filter it too: it is this person's own log |

### Settled after the review

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 32 | How a machine sees that the server was restored (adds to 5) | `restore` writes `restored`, the time, into `library.json`, and the server sends it. A machine that knows another one takes nothing that is missing there for deleted. A text that a teammate wrote since the restore is kept as a copy | The number of changes alone, as before: once the others had made more changes than the machine knew, its newer texts were replaced by the old ones |
| 33 | An item that is changed while its removal is on the way | A removal names the version the machine saw (`removeVersions`). A newer one stays and comes back to that machine | To remove it: the change would be among the earlier versions only, and nobody would be told |
| 34 | How many deleted items are listed (changes 6) | The newest 1,000 of a project | 200: clearing a memory of 200 notes took the versions of everything deleted before |
| 35 | A note in the record of reads | Its id. The record is kept for a year, and a note has no name but its text | Its first 80 characters, which can be the secret that was erased |
| 36 | Who erased versions | A security entry `versions` with the project, the kind and the name; a Lead sees those of their projects | No trace |
| 37 | The size of a backup | At most 1 GiB a file and 64 GiB in all, checked when it is made too | To find out at the restore |
| 38 | A restore that fails halfway | What was put in place is taken away again; when the computer went off, the next try says so | To leave it: the folder would be refused with a message about other data |
| 39 | Which entries of the audit log are sent (changes 18) | Those that name the project. VS Code names it too now, so its windows no longer send what was done in other projects | Also those of no project: VS Code wrote all of its entries so, and one can be about any project |
| 40 | Skills and notes beyond the limits of a computer (40 and 200) | What is here stays, what does not fit is left out, the summary counts it, and the next sync asks again. The skills folder follows the same rule | To cut the list: the next sync read the cut ones as deleted, and removed them for the whole team |
| 41 | A sync under way when the person disconnects, takes the trust back or stops sharing the library | It ends before its next request and its next write | To let it end: it still sent documents |
| 42 | What was agreed on with the site | One record for VS Code and the daemon, `squad-state/<key>.library.json`, beside the skills and notes it is about | A record for each host: a person's own changes in the other host looked like a teammate's |
| 43 | A host whose token is refused | It gives the turn to the other host and does not take it again until it is connected anew | To keep it: then nobody sends |
| 44 | Offers, decisions and log entries that two hosts of one person send | An offer belongs to the host that sent it last, and a yes that waits goes along; an entry is there once | To keep both: a yes went to the host that was closed |
| 45 | The id of a copied note (changes 3) | Of the shape of a UUID, so that a memory folder keeps it | `copy-…`: the folder gave it another id, and a deleted copy came back |
| 46 | A second conflict on a skill | A second copy, "(sync copy 2)" | No copy and no word about it, as before |
| 47 | A folder at the root of the disk, such as `/app` or `/data` | Hidden only in a path into it | To hide the name itself: "Serve the UI at /app" lost its meaning, and the name says nothing about the person |
| 48 | A project that is removed from the page, added again and trusted | It goes on as it was agreed, as a folder does that is closed and opened in VS Code | To ask again: **Disconnect** is there for that |
| 49 | An artifact that a person saves while a sync writes it | The store compares and writes in one step, and takes the text of the site as it is, also without a description | Two steps: a save in between was lost |
| 50 | Two syncs that send the same skill at the same moment (changes 4) | A skill is sent with `seen`, the version the site had when the sync began. The site does not replace a newer one and names it in `overtaken`; the machine reads again at once, and keeps both as at any conflict | To replace it: the teammate's text was then only among the earlier versions, and nothing said so. A copy on the site: every agent would get two sets of instructions |
| 51 | A note that is added when 200 are there | The oldest one that is not pinned makes room, as always. A merge pushes nothing out | To refuse it: no worker could note anything any more |
| 52 | What a sync with the skills folder does not take (changes 40) | It stays in the folder: a skill or a note with no room here, a note the filter refuses, and the other text of a conflict that has no room for a copy | To write the folder from what is here: a teammate's text was gone without git |
| 53 | The skills folder and the question to push | The skills are merged into the list as it is at that moment, and after the push only the line of the sync is written | To write the list from before the question: what came from the team meanwhile was lost, for everyone |
| 54 | The memory folder is turned on or off | What was agreed on about notes is kept for each place they are kept in. A place that is new starts with nothing agreed on, so the team's notes come into it | One record: the notes the folder did not have yet were read as deleted |
| 55 | Files that leave the memory folder by themselves (a branch switch, a stash) | No deletion. The notes are left alone on both sides until the files are back; when the person closes the line about them, they come back from the team. Only a note that is deleted in Squad is deleted for the team | To read them as deleted: a branch switch deleted the notes of everyone |
| 56 | The repository moved to another address | Another project on the site: nothing is agreed on there yet | To go on with the old record: what the new library did not have was deleted here |
| 57 | Two windows of one data folder that sync at the same moment | What was agreed on is read before the site is asked, and a newer record is not replaced | A lock: a window that died would hold the others |
| 58 | A sync that takes more than 90 seconds | It renews its turn, so the other host does not begin beside it | A longer turn: a host that died would be waited for |
| 59 | A wait that two hosts of one person tell the site of | The phones are told once | Once for each host |
| 60 | An empty library on the site, and a computer whose own data was lost | An empty library counts as lost only when its number of changes went back or it was restored, so the last item can be deleted. The machine guards the other side: the state file has a mark since the first sync, and without it, or without a readable list of artifacts, nothing of that file was deleted | To read each empty library as a lost one: the last item came back, and one artifact was enough to turn the guard off while a machine with a lost state file deleted every skill and note of the team |
| 61 | Older files that git puts back into the memory folder | The last five texts of a note that both sides agreed on are kept, for 1,000 notes of a folder. A file that has one of them, which nobody wrote in Squad since, is left alone and not sent, also when the team deleted the note meanwhile. A deletion that git undid before it was sent is none. The summary says how many, and a person who syncs by hand is offered the team's text | To send it as a change: `git stash` undid the edits and deletions of the team. To overwrite it: the branch may be meant to have it |
| 62 | How a memory folder is named in the record | As the setting names it | By its path: VS Code writes `c:\` and the daemon `C:\`, and each found nothing agreed on |
| 63 | The notes the editor still holds from before the folder | Agreed on as well, as far as they are the same text | To know nothing of them: on a branch without the setting, notes the team had deleted came back |
| 64 | The list of notes a host saw in the folder | One for VS Code and the daemon, in the state file | One for each: what one host saw leave was written into the other branch by the other host |
| 65 | When a wait counts as told by the other host (changes 59) | While that run or workflow still waits here. A plan without a workflow is told by each computer, since it has no id | For good: the same step that asked again later was not told of |
| 66 | A person who goes on from an older text that git put back | Both texts are kept, as when two people change a note, and a deletion of the older text takes the team's text instead. For this the machine remembers the text each edit in Squad began with, on each branch | To take it as a change of the team's text: a pin on an old branch replaced it, without a copy |
| 67 | An earlier text that this computer never saw, as in a new clone or a commit of someone else | A note from the memory folder that nobody wrote in Squad is sent with `fromFile`. The site does not take it when it is among the earlier versions of that note, also of a deleted one, and names it in `earlier` | To compare on the machine only: old texts and deleted notes came back from each new clone |
| 68 | A sync that fails halfway | What it took from the team is written down before it fetches documents, and again before it sends | At the end only: a note nobody touched here became a conflict |
| 69 | Two files with the same words | The newer file goes, as before, and that is no deletion for the team | To count it as one: the older file can be one that git put back, which the team does not get |
| 70 | What stays open with a memory folder in git | An older text that is typed into the file by hand is not sent; saving the note in Squad sends it. A text that is written into the file by hand on another branch can replace a newer one, which is then among the earlier versions on the site. A newer commit that comes while a note was left alone is kept beside the team's text | To keep a copy at each change of a file: everyone who edits the files by hand would get one each time |
| 71 | On Windows, a file that another program reads while the server replaces it | The server tries again for up to a second (`server/files.cjs`, for every file it replaces), then it answers with an error | An error at once: a machine that sent while a backup read the same document was told “Server error.” |

## The parts

### The server keeps versions (T2)

`server/library.cjs`:

- Every item has `version`, also skills and notes. Before a text is replaced or removed, the item is added to its history file: `{ kind, key, name, versions: [{ version, by, updated, … }] }`, written beside and renamed. The same text saved again adds nothing.
- `shelf.removed`: `{ kind, key, name, by, at }`, the newest 1,000. An item that comes back leaves the list and goes on counting its versions.
- `versions(project, kind, key)`, `forgetVersions(project, kind, key)`, `prune()` (called with the daily prune of the store).
- `apply` answers `kept: [{ kind, key, copy }]`: what was changed on both sides, and the key of its copy. With a full library there is no copy, `copy` is missing, and the text is in the earlier versions.

`server/ops-server.cjs`: `GET /api/library/versions?shelf&kind&key` and `POST /api/library/versions/forget`; `GET /api/library` lists `removed` for those who may read versions. `server/public/app.js`: **Bản cũ** on each item that has more than one version, and a list of deleted items.

### The machine says what it knew

`src/observe-library.ts`: `base` for each note and artifact that is sent (what the server holds when it went back, choice 32), and `removeVersions` for each that is removed. `src/observe-link.ts` sends them, names what was kept twice in the summary, and syncs again at once when a copy was made. A note or an artifact that changed here while the sync was asking is not written over: the next sync sees both changes.

### Backup and restore (T6)

`server/backup.cjs`: `createBackup(dataDir, file)`, `restoreBackup(file, dataDir)`. Commands: `node server/ops-server.cjs backup <file> [--data …]` and `restore <file> [--data …]`. `store.cjs` and `library.cjs` write documents beside and rename them (`server/files.cjs`).

### The link over the ports

- `src/observe-link.ts`: `createObserve(host, squad, audit, parts)` with what `registerObserve` does today; gives `connect`, `disconnect`, `open`, `sync`, `status`, `line` and `dispose`. `src/observe-command.ts` keeps the seven VS Code commands and the question to reload.
- `src/knowledge-manage.ts`: the same for `src/knowledge-command.ts`.
- `src/observe-turn.ts`: who sends (choice 17).
- `HostCommands.observe(action)`; `HostCommands.knowledge` works in the daemon.
- `ProjectCore` makes both; `ProjectCores.openConnected()` (choice 16). The machine is labelled `<hostname> (xDev AI web)`.

## Steps

Each step starts with its tests. `npm test` after each; workers do not commit.

1. **Versions and copies on the server.** `test/ops-library.test.cjs`: a replaced and a deleted text of each kind can be read; the same text adds none; 20 versions and the character limit; a note and an artifact changed on both sides are kept twice, once however often it is sent; a pin alone makes no copy; no `base`, no copy; a full library; a Viewer and another workspace read nothing; the record of reads; **Xoá các bản cũ**; the 90 days; a data folder of today opens. `test/ops-web.test.cjs` for the page.
2. **The machine.** `test/observe-library.test.cjs`, `test/observe-command.test.cjs`: both machines end with both texts; a change that lands between the read and the send; a first sync with the same name; a restored server; a local change during the sync.
3. **Backup and restore.** `test/ops-backup.test.cjs`: check 11 of the spec with the real program; a server that writes during the backup; a cut, a changed and a hostile file (`../`, an absolute path, a link) change nothing; a folder with records is refused; modes.
4. **The link over the ports.** `test/observe-command.test.cjs` and `test/knowledge-command.test.cjs` stay as they are and must pass. `test/daemon-observe.test.cjs`: connecting from the page with the browser sign-in and with a token; a project that is not trusted; a project that is removed; a restart; two hosts on one data folder; a yes on the web.
5. **The Project tab.** `test/view-messages-ask.test.cjs`, `test/squad-webview.test.cjs`.
6. **What is sent.** `test/observe-fields.test.cjs`: check 10 of the spec, in both directions: a field that is not on the list fails, and so does a line of the list that nothing sends.
7. **Check 9.** `test/team-store.test.cjs`: two daemons and `node server/ops-server.cjs` as programs of their own.
8. **A real browser.** `e2e/run-web-view.cjs`: the section Team, connecting, and the state after it.
9. **Docs.** `README.md`, `server/README.md`, `scripts/pack-web.cjs`, `CHANGELOG.md`, the design's tables, the allowlist.
10. **Review** by an agent that did not write it; its findings fixed and tested.

## Acceptance

Checks 9 to 11 of the spec; `npm test`, the seven extension host suites and `npm run test:browser` green; no expectation of `test/observe-command.test.cjs`, `test/knowledge-command.test.cjs` and `test/ops-server.test.cjs` changed, apart from a field the answers gained.

## Limits that stay

- A machine with an older version of xDev AI sends no `base`: its later text wins and the earlier one is among the versions, without a copy.
- A backup is as new as its last run. When and where it runs is the team's own schedule.
- A backup of a running server is up to a second behind for the records, and a document that was saved in that second has the name of who saved it before.
