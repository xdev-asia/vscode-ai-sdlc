# What is sent to the operations web

Every request xDev AI makes to an operations web, and every field in it. VS Code and the standalone daemon send the same: both use `src/observe-link.ts`. Nothing is sent before a person connected the project to that address and agreed to it.

`test/observe-fields.test.cjs` reads this file. It fails when a field is sent that has no row here, when a row names a field that nothing sends, and when a type of the source has a field without a row.

**In every text of `POST /api/ingest` and `POST /api/machine/knowledge`:**

- The folders of this computer are replaced: a folder of the project by its name, xDev AI's data folder (it holds the folders of the AI accounts) by `<data>`, and the home folder by `~`. This holds for the usual ways programs write a path, also in an address or after `\n`, for one that was cut with `…`, `...` or `[truncated]`, and for the name Claude Code gives a project's folder. Like the net for secrets, it is no guarantee. A folder at the root of the disk, such as `/app` in a container, is replaced only in a path into it.
- The usual shapes of a secret (API keys, tokens, `password=…`, credentials in an address) are replaced by `***` in titles, notes, errors, log lines, drafts and documents. That is a net for the usual shapes, not a guarantee.

**The library is sent as it is written**, because it comes back to other computers: a skill, a note or an artifact that names a folder or holds a secret takes it along.

**Never sent:** AI accounts' sign-in and folders, API keys, the daemon's key, sessions of the page, terminal output, source code, diffs, prompts and chat text. The token of the machine goes in the `Authorization` header of each request to the address it was made for, and in no other place.

A path such as `runs[].steps[].model` means the field `model` of each step of each run. A field that starts with `?` is in the address.

## `POST /api/connect`

Sent when a person connects and chooses to sign in in the browser. It carries no token.

| Field | What it is |
| --- | --- |
| `label` | The name of this computer, with `(xDev AI web)` after it when the daemon asks. The person who allows the machine sees it |

## `POST /api/connect/poll`

Asked until the person allowed the machine in the browser. It carries no token.

| Field | What it is |
| --- | --- |
| `secret` | The secret this operations web gave this computer for this one request to connect |

## `GET /api/ingest`

Checks the address and the token when a person connects. It has no fields.

## `POST /api/ingest`

The picture of a project, sent when it changed and at least every five minutes.

| Field | What it is |
| --- | --- |
| `v` | The version of this format |
| `sentAt` | When the picture was made |
| `extension` | The version of xDev AI |
| `source` | A random id of this workspace, made on this computer. It tells the site which picture is the next one of the same window, and names nothing |
| `project.id` | A hash of the host and path of the git remote, or of the folder's name when there is none |
| `project.name` | The name of the repository, or of the folder |
| `elsewhere[]` | The ids of runs, and of the workflow, that belong to this project and that only the other one of VS Code and the daemon on this computer was allowed to send: the site leaves them as they are. Nothing else is said of them |
| `planTasks` | How many tasks wait in a plan that is not approved |
| `runs[].id` | The id of the run |
| `runs[].title` | The title of the run, or the start of its task: at most 120 characters |
| `runs[].status` | Active, done or stopped |
| `runs[].state` | What the run does now, such as working, blocked or failed |
| `runs[].step` | The number of its current step |
| `runs[].startedAt` | When it started |
| `runs[].finishedAt` | When it was finished |
| `runs[].branch` | The branch of its first worktree |
| `runs[].note` | The question of a blocked step, or the summary of a failed one: at most 200 characters |
| `runs[].mergeRequest` | The link of its merge request |
| `runs[].verify.at` | When its checks ran |
| `runs[].verify.passed` | How many passed |
| `runs[].verify.failed` | How many failed. The commands and their output are not sent |
| `runs[].check.state` | Whether anything checked the work |
| `runs[].check.reasons[]` | Up to five reasons. Failed commands are counted, not named |
| `runs[].check.actions[]` | What a person went ahead with although it was not checked: merge, push |
| `runs[].deliveredAt` | When it was merged or pushed after its last commit |
| `runs[].batch` | The id of the parallel plan it is a task of |
| `runs[].combinedInto` | The id of the run it was merged into |
| `runs[].spans` | Its change has runs that are not in this project, so the site shows no saving for it |
| `runs[].costUsd` | What it cost, with the reviews of an AI approver |
| `runs[].deploys[].repo` | The repository that was deployed |
| `runs[].deploys[].from` | The branch it came from |
| `runs[].deploys[].to` | The branch it went to |
| `runs[].deploys[].mergeRequest` | The link of the deploy merge request |
| `runs[].deploys[].open` | The address a person opens to see it. The health address is not sent |
| `runs[].deploys[].time` | When the deploy was asked for |
| `runs[].deploys[].health.status` | The HTTP status of the last health check |
| `runs[].deploys[].health.time` | When it was checked |
| `runs[].deploys[].state` | What GitLab says of the deploy |
| `runs[].deploys[].mergedAt` | When its merge request was merged |
| `runs[].deploys[].liveAt` | When this version went live |
| `runs[].deploys[].pipeline.status` | The status of its pipeline |
| `runs[].deploys[].pipeline.url` | The link of its pipeline |
| `runs[].steps[].role` | The role of the step |
| `runs[].steps[].model` | Its model |
| `runs[].steps[].effort` | Its effort |
| `runs[].steps[].status` | Its status |
| `runs[].steps[].attempts` | How often it was tried |
| `runs[].steps[].costUsd` | What it cost |
| `runs[].steps[].tokens` | The tokens it used |
| `runs[].steps[].ms` | How long it worked |
| `runs[].steps[].account` | The name of the AI account it ran on. An email address in it is shortened to its first letter and domain |
| `workflow.id` | The id of the workflow |
| `workflow.title` | The title of its issue or spec, or the start of its brief |
| `workflow.stages[]` | The names of its stages |
| `workflow.stage` | How many are approved |
| `workflow.draft` | Whether a draft waits for a yes |
| `workflow.planWaiting` | Whether its plan waits for a yes |
| `workflow.startedAt` | When it started |
| `workflow.issue` | The number of its issue |
| `workflow.runs[]` | The ids of its runs |
| `accounts[].name` | The name of an AI account, with an email address shortened as above |
| `accounts[].provider` | Its provider |
| `accounts[].plan` | Its plan, such as Max |
| `accounts[].state` | Whether it can be used now |
| `accounts[].windows[].label` | A quota window, such as 5h |
| `accounts[].windows[].usedPercent` | How much of it is used |
| `audit[].at` | When something was done in this project. An entry of another project, or one that names none, is not sent |
| `audit[].source` | Who asked for it: a person, a tool of Lead, the web |
| `audit[].action` | The name of the action |
| `audit[].ok` | Whether it worked |
| `audit[].error` | Why it did not: at most 200 characters. The details of an entry are not sent |

Only with the **live log** on (`xdevAi.observe.activity`):

| Field | What it is |
| --- | --- |
| `live[].run` | The run of a step that works now |
| `live[].step` | The number of the step |
| `live[].role` | Its role |
| `live[].since` | When it started |
| `live[].counts.reads` | How many files it read |
| `live[].counts.edits` | How many files it edited |
| `live[].counts.commands` | How many commands it ran |
| `live[].counts.problems` | How many of its calls failed |
| `live[].items[].n` | The number of a line |
| `live[].items[].kind` | What the line is: a read, an edit, a search, a command |
| `live[].items[].text` | The file, the search or the command: at most 240 characters. The content of a file is not sent |
| `live[].items[].time` | When it was |

Only with **stage documents** on (`xdevAi.observe.documents`):

| Field | What it is |
| --- | --- |
| `documents[].workflow` | The id of the workflow |
| `documents[].name` | The stage, `Report` or `Evidence` |
| `documents[].text` | The approved result of the stage, the report, or the evidence file, which names who approved each gate |

Only with **approvals** on (`xdevAi.observe.approvals`), for the kinds a person chose on this computer:

| Field | What it is |
| --- | --- |
| `offers[].id` | The id of something that waits for a yes |
| `offers[].kind` | Plan, step, stage, merge, push, deploy, or all |
| `offers[].run` | The run it is about |
| `offers[].plan` | The plan it is about |
| `offers[].workflow` | The workflow it is about |
| `offers[].title` | The title of the run or the workflow, or how many tasks or items there are |
| `offers[].seal` | A hash of everything the yes depends on |
| `offers[].check.state` | Whether the work of a merge or a push was checked |
| `offers[].check.reasons[]` | Up to five reasons, as for a run |
| `offers[].shown.tasks[].role` | The role of a task of the plan |
| `offers[].shown.tasks[].title` | The first sentence of its brief: at most 100 characters |
| `offers[].shown.tasks[].repo` | Its repository |
| `offers[].shown.tasks[].model` | Its model |
| `offers[].shown.findings[].level` | How serious a finding of the setup check is |
| `offers[].shown.findings[].text` | The finding |
| `offers[].shown.checking` | Whether the setup check still runs |
| `offers[].shown.approver` | Who approves each step: a person or AI |
| `offers[].shown.parallel` | Whether the tasks run side by side |
| `offers[].shown.step.role` | The role of the step |
| `offers[].shown.step.title` | The first sentence of its brief |
| `offers[].shown.step.index` | Its number |
| `offers[].shown.step.count` | How many steps the run has |
| `offers[].shown.step.model` | Its model |
| `offers[].shown.stage.name` | The name of the stage |
| `offers[].shown.stage.index` | Its number |
| `offers[].shown.stage.kind` | Its kind |
| `offers[].shown.stage.draft` | The whole draft that waits for a yes |
| `offers[].shown.trees[].repo` | A repository of a merge or a push |
| `offers[].shown.trees[].branch` | Its branch |
| `offers[].shown.trees[].files` | How many files changed. The changes are not sent |
| `offers[].shown.target` | The branch a push asks to be merged into |
| `offers[].shown.title` | The title of its merge request |
| `offers[].shown.deploys[].repo` | The repository to deploy |
| `offers[].shown.deploys[].from` | The branch it comes from |
| `offers[].shown.deploys[].to` | The branch it goes to |
| `offers[].shown.kinds[]` | The kinds that Approve all covers |
| `offers[].shown.items[].ref` | A short hash that names an item of Approve all |
| `offers[].shown.items[].kind` | Its kind |
| `offers[].shown.items[].title` | Its title |
| `offers[].shown.items[].does` | What a yes to it does, in full |
| `offers[].shown.left[].kind` | The kind of an item that is not covered |
| `offers[].shown.left[].title` | Its title |
| `offers[].shown.left[].why` | Why it is not |
| `decided[].id` | A decision from the web that this computer answered |
| `decided[].ok` | Whether it was carried out |
| `decided[].message` | What was done, or why nothing was: at most 200 characters |

## `GET /api/machine/decisions`

Asked while something waits for a yes, with approvals on.

| Field | What it is |
| --- | --- |
| `?project` | The id of the project. With several folders, each project that has an offer is asked for |
| `?source` | The random id of this workspace, as in the picture: it is given only the yes to its own offers |

## `GET /api/machine/library`

The first request of a sync, with the **library** on (`xdevAi.observe.library`).

| Field | What it is |
| --- | --- |
| `?project` | The id of the project |

## `GET /api/machine/artifact`

Fetches the text of an artifact that a teammate changed.

| Field | What it is |
| --- | --- |
| `?project` | The id of the project |
| `?name` | The name of the artifact |

## `POST /api/machine/library`

What changed here since the last sync, with the library on. Spec digests stay on the computer.

| Field | What it is |
| --- | --- |
| `v` | The version of this format |
| `project.id` | The id of the project |
| `project.name` | Its name |
| `skills.upsert[].name` | The name of a skill |
| `skills.upsert[].description` | Its description |
| `skills.upsert[].instructions` | Its whole text |
| `skills.upsert[].seen` | The version of that skill the site had when the sync began, 0 for none, so that a newer one of a teammate is not replaced |
| `skills.remove[]` | The name of a skill that was removed here |
| `skills.removeVersions[]` | The version of that skill the site had when the sync began, so that a newer one stays |
| `memory.upsert[].id` | The id of a memory note |
| `memory.upsert[].text` | Its whole text |
| `memory.upsert[].source` | Who wrote it: a role, or a person |
| `memory.upsert[].pinned` | Whether it is pinned |
| `memory.upsert[].time` | When it was written |
| `memory.upsert[].repo` | The repository it is for. The site does not keep it yet |
| `memory.upsert[].paths[]` | The paths it is for. The site does not keep it yet |
| `memory.upsert[].roles[]` | The roles it is for. The site does not keep it yet |
| `memory.upsert[].tags[]` | Its tags. The site does not keep it yet |
| `memory.upsert[].base` | A hash of the text both sides last agreed on, so that the server sees a change on both sides |
| `memory.remove[]` | The id of a note that was removed here |
| `memory.removeVersions[]` | The version of that note the site had when the sync began, so that a newer one stays |
| `artifacts.upsert[].name` | The name of an artifact |
| `artifacts.upsert[].kind` | Its kind |
| `artifacts.upsert[].description` | Its description |
| `artifacts.upsert[].content` | Its whole text |
| `artifacts.upsert[].base` | A hash of the text both sides last agreed on |
| `artifacts.remove[]` | The name of an artifact that was removed here |
| `artifacts.removeVersions[]` | The version of that artifact the site had when the sync began, so that a newer one stays |

## `POST /api/machine/knowledge`

The list of documents of the knowledge repository, with the library on and a repository chosen. The documents are not sent.

| Field | What it is |
| --- | --- |
| `v` | The version of this format |
| `project.id` | The id of the project |
| `project.name` | Its name |
| `knowledge.remote` | The address of its `origin`, without sign-in data |
| `knowledge.branch` | Its branch |
| `knowledge.head` | The commit the list was read at |
| `knowledge.headDate` | The date of that commit |
| `knowledge.recent[]` | The newest commits of the branch, so that an older clone does not replace a newer list |
| `knowledge.entry` | The document a reader starts with |
| `knowledge.total` | How many documents there are |
| `knowledge.entries[].path` | The path of a document in the repository |
| `knowledge.entries[].title` | Its first heading, or its file name |
| `knowledge.entries[].size` | Its size |
| `knowledge.entries[].hash` | Its git blob id |
| `knowledge.entries[].commit` | The commit that changed it last |
| `knowledge.entries[].date` | The date of that commit |
