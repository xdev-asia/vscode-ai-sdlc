# Changelog

## Unreleased

### Added

- The desktop app shows a menu item "Version X is available: Download" when a newer desktop release exists on GitHub (checked at start and every 24 hours; nothing is installed by itself). Turn it off with `"checkUpdates": false` in `desktop.json`.
- **The standalone daemon (preview) can be used on a server, through an SSH tunnel.** `xdev-ai open --print` prints the address with its one-time code instead of opening a browser; on Linux without a display `start` and `open` start no browser and say so. The new setting `xdevAi.web.terminalPort` (the daemon's own, 0 by default) keeps the port of the terminals, so that a tunnel can name it. `xdev-ai status` shows that port, the `ssh` command that reaches the daemon from another computer, why the terminals do not run, and a warning when other users may read the data folder.
- **Squad, its Board and the SDLC workflow are in the page of the standalone daemon and the desktop app (preview).** Choose a trusted project at the top of **Squad**: a request, the plan, the workers, the review, and merge, push and deploy work as in VS Code, with the questions on the page. The state is that of the extension when both use one data folder.
- **Each trusted project of the standalone daemon has its own MCP server and token.** The project's terminals get its address and token, and the page asks for the confirmations.
- **The team's operations web and knowledge repository are in the standalone daemon and the desktop app.** The section **Team** on the Project tab of Squad, in VS Code too, connects a project, says what is sent and when, syncs the library, and chooses and updates the knowledge repository. A connected project goes on without a page, also after the daemon starts again. When VS Code and the daemon use one data folder, one of them sends a project at a time.
- **The operations web keeps the earlier versions of skills, notes and artifacts**: the newest 20 of each, and 90 days for a deleted one. **Bản cũ** in **Thư viện** shows them; an Admin or a Lead removes them with **Xoá các bản cũ**, for a secret that was saved by mistake, and **Truy cập** says who did.
- **Backup and restore of the operations web**: `node server/ops-server.cjs backup <file> --data <folder>` makes one file while the server runs, and `restore` puts it into an empty data folder after checking all of it. The machines see that the site was restored and fill it again, without deleting anything.
- **The standalone daemon can start with the computer (Linux with systemd).** `xdev-ai service install` sets it up for your user, also for the time when nobody is signed in, and `xdev-ai service remove` takes it back. After a crash it starts again and the terminals stay; a restart of the computer ends them and the working steps. With it, `xdev-ai start` no longer ties the daemon to the terminal it was typed in, such as one of code-server.
- **Every folder of a workspace is its own project on the operations web.** Connect asks which folders to send, and **Folders…** in the section **Team** changes it. A run goes to the project of the folder it works in; a folder that is not picked, or is added later, is not sent. A workspace that is connected already goes on as it was until you choose. Update the server and the machines.
- **[docs/operations-web-fields.md](docs/operations-web-fields.md) lists every field that is sent to the operations web.** A test compares it with what is sent.
- **Product owner mode (off by default).** You write an idea and settle the requirements; the team goes on to a waiting Release draft, also with one Claude account. Lead's draft comes with at most five questions and recommended answers, and **Send back** asks for a new one with your answers and a comment; Design and Plan get both. One card at the top of the Workflow tab shows what needs you, and keeps what you typed when you close the view. A review by the account that did the step is marked "same account", and a review that asks for changes, or a plan that cannot be read, gets one more try before you are asked. Turn it on with **xDev AI: Choose Auto Approve Mode** (`xdevAi.squad.autoApprove`: `afterRequirements`). Merge, push, deploy, Release and every deletion still ask.
- **Auto approve (off by default).** With `xdevAi.squad.autoApprove` set to `all`, work goes from the first draft to a waiting Release draft without a question, as long as every AI review and every check passes. Merge, push, deploy, Release and every deletion still ask, and so does a teammate's yes to Release, whatever `xdevAi.squad.team.teammateApprovals` says. Turn it on with **xDev AI: Choose Auto Approve Mode** or on the Workflow tab. A project or an MCP client cannot turn it on.
- **The Project tab of the Squad view lists the project's own check, worktree set-up and service commands**, with whether you agreed to them on this computer, and has the buttons to review them and to withdraw the agreement. In the standalone daemon and the desktop app this is also how they come to run; an agreement given in VS Code does not count there.
- **`xdevAi.web.editorCommand`** (standalone daemon): the program that opens the folder of a run, such as `code`.
- **The standalone daemon and the desktop app find xDev AI's data in code-server**, so accounts and runs are shared with the extension there.

### Changed

- **A note or an artifact that two people changed is kept twice.** The text that syncs later keeps its place and the other one is added as a copy on every machine; before, it was gone. Update the server and the machines: an older one keeps no copy.
- **The folders of your computer are not sent to the operations web.** The home folder reads `~`, xDev AI's data folder `<data>` and a project's folder its name, in titles, questions, errors, log lines and documents. The usual shapes of a secret are now hidden in stage documents too, and at the end of a text that was cut.
- **A run or a workflow that no computer reported for 30 days ends on the operations web**, as after a workspace was deleted. The next picture of it brings it back.
- **Stop on the Squad view says when the work is in another window**, where it has to be pressed. It did nothing before.
- **Stop counts sooner.** With `xdevAi.squad.planApproval` set to `auto`, a **Stop** pressed right after you send a request, before Lead begins, now keeps the plan from starting. It was lost before.
- **Squad asks before more of what changes your repositories, settings or accounts**, in VS Code and on the page: approving a plan (the button and the board), combining runs, finishing a run, syncing the team board, changing an MCP setting, saving a project setting, and saving skills while they are written to the account folders.
- **A question about commands writes out characters that hide or turn text**, such as a right-to-left mark, so that a command reads as what runs.
- **The evidence file names a yes given on the page of the standalone daemon as “xDev AI page”.**
- **On a computer with both VS Code and code-server, the standalone daemon asks which data folder to use** (`--data`), and the desktop app shows its dialog, as with several editors before.
- **On a computer with code-server's data folder only, the standalone daemon now uses that one** instead of its own. If it was used with its own folder before, it says so and names the `--data` that goes on with it.
- **A new data folder of the standalone daemon can be read by its owner only.** One that exists keeps its mode.

### Fixed

- **The forms of Squad work in the page of the standalone daemon.** **Send** in the chat, the start and the approval of a workflow, the role's settings, the hand-off, skills, notes, and the MCP port did nothing there: the browser held them back. A form still cannot send anything to an address.
- **A plan approved on the operations web right after it was made is no longer refused with “What was approved changed on this computer”.** Its setup check was still running, and the end of the check changed the plan. The plan shows on the web when the check is done, within about a second.
- **Two windows of one computer with the same repository no longer take each other's runs for removed** on the operations web, nor each other's approvals.
- **A run shows once on the operations web when its folder gets a git remote, or another one.** It stayed under the old project too, and its cost counted twice.
- **A change with runs in two projects does not save its baseline twice** on the page **Giá trị**: it shows its time and cost in each, and no saving.
- **A teammate's change to a note or an artifact is no longer lost when it arrives while your machine syncs**, nor when your memory folder's filter refuses it. The next sync wrote the old text over it. One that a teammate deletes at that moment stays deleted, and does not come back from your machine.
- **Only what was done in the connected project is sent from the audit log.** VS Code sent the log of the whole computer, so a failed action of another project could show on the site.
- **A sync that is under way ends when you disconnect, take the trust back, or stop sharing the library.** It went on to its end and still sent.
- **Skills and notes that do not fit stay in the skills folder.** A skill beyond the 40 of a project was read as deleted at the next sync, and removed for everyone who uses the folder; a note beyond the 200, and one that the filter of the memory folder refused, was gone from the folder, and notes from the folder pushed out those of the project.
- **What the team changes while you are asked to push the skills folder is kept.** After **Push**, the list of skills from before the question was written back, and the next library sync sent it to everyone.
- **Turning on `xdevAi.memory.folder`, switching to a branch without its files, or `git stash` no longer deletes the team's notes or turns them back** in the library of the operations web and on every machine. A note is deleted for the team when you delete it in Squad. An older text that git puts back, or that comes with a new clone, stays in your branch and is not sent; **Take the Team’s Notes**, offered when you sync by hand, replaces it. When you go on from such a text, both are kept.
- **A computer whose state file was lost or damaged takes the library of the team again.** It sent that every skill and note was deleted.
- **A sync that fails halfway remembers what it took.** A note that only a teammate changed became a conflict with the next sync.
- **The last skill, note or artifact of a library can be deleted.** It came back with the next sync.
- **A project whose repository moved to another address no longer loses notes, skills and artifacts** that the library at the new address does not have.
- **Documents beyond the 100 of a project are named in the summary of a sync.** It said “In step”, and fetched them again each time.
- **A yes on the web is carried out by the machine that goes on with the project**, also when the token of the first one was withdrawn. A phone is told once of what waits, and again when the same step waits anew.
- **Two people who change the same skill and sync at the same moment keep both texts.** The text that came first was replaced on the site, and was left only among the earlier versions. The site and the machine both need this version.
- **A second conflict on the same skill is kept as “(sync copy 2)”.** The other text was dropped without a word. A description of a shared artifact that someone clears stays cleared.
- **Connect can be pressed again while the notice of the last connection is open.**
- **Sending to the operations web by hand says what it did.** It could answer “nothing new to send” after it had sent, when a sync in the background ended meanwhile.
- **The question of Discard Changes on a finished run reads right again:** it ended with “A new local commit records view.”
- **The standalone daemon starts again after a power cut.** The lock that was left could name a program that runs now, and the daemon said that it already runs.
- **Two starts of the standalone daemon at the same moment leave one daemon.** The second could take the lock of the first, so two ran on one data folder, and `xdev-ai` said that something else holds the port.
- **A relative `--data` of the standalone daemon works for the terminals too.** They did not start, because the terminal host looked for that folder in the home folder.
- **`xdev-ai stop --terminals` ends the terminal host also right after a start, or while another `stop` is under way.** It could fail, or find nothing, and leave that program running.
- **On Windows the operations web tries again when another program reads a file that it replaces**, such as a backup or a virus scanner. A machine that sent something at that moment was told “Server error.”
- **The quota of a Claude Code account shows without Node.js on the `PATH`.** The status line that reads it needed `node` in the terminal's `PATH`. Without one, as in a code-server that starts as a service, it failed without a word, and the account never showed a quota. It now runs on the Node of VS Code, code-server or the daemon. On Windows without Git Bash it still needs Node.js on the `PATH`.
- **The first reply of a Claude Code session updates the quota where the status line runs in bash**, as with Git Bash on Windows. The run at the start of a session has no quota yet, and it made the next 30 seconds show the old reading; a short session left it in place.
- **A quota window that has reset no longer disappears** from the hover of the status bar and from the Accounts page of the standalone daemon. It shows 0% until the next request starts it, as in the sidebar.

## 0.44.0 - 2026-12-16

### Added

- **Sign-in with the company's identity provider.** The operations server signs people in through an OpenID Connect provider such as Keycloak (`--oidc-issuer`, `--oidc-client-id`, `--oidc-client-secret-file`, `--public-url`). A first sign-in waits until an Admin adds the person to a workspace; an account an Admin made with the person's email is linked at the first sign-in with that verified email. Only the owners of the server keep a password, for when the provider fails, and every use of it is told to every owner. A merge, a push or a deploy from the web asks for a fresh sign-in at the provider. **Truy cập** shows who read which document, log or artifact, and every sign-in and account change, for a year.

### Changed

- **The draft of a stage is read when its approval opens**, from the new `/api/offer`, and no longer sent with every refresh of the page.
- **The name of a deleted account is not given to a new one by accident**: an Admin reuses it only on purpose.

## 0.43.1 - 2026-12-16

### Changed

- **The operations server has the first part of company sign-in (OIDC), not turned on yet.** Two new modules: one checks sign-in with the company's identity provider (discovery, signing keys, code exchange with PKCE, ID token checks), and one keeps the record of reads and the security log as monthly files. Nothing calls them in this version, so the operations web works as before; the next parts connect them.

## 0.43.0 - 2026-12-16

### Added

- **The Squad board has an Approve all (N) button.** It shows in the header only while something waits that approve-all can approve (plans, stages and step starts by default; `xdevAi.squad.approveAllKinds` names the kinds, and `[]` turns it off). A click shows one VS Code dialog with the whole list, as the MCP tool does, and Cancel changes nothing and writes one `approve_all` entry with ok false; after a yes each item goes through the code its own button uses, with the same rules as `xdev_squad_approve_all` (an item that changed since the list, a Release stage and a push are not approved), and the board's status line gives the summary. The page sends only the click, no refs or seals, so what is approved is the list the dialog showed. The audit log has the same `approve_all` and `approve_all_<kind>` entries as the MCP tool, with surface `vscode`.

- **The operations web has "Duyệt tất cả (N)".** It shows in **Chờ bạn duyệt** for the kinds that are in both `xdevAi.squad.approveAllKinds` and the kinds agreed to on that computer (`xdevAi.observe.approvalKinds`). It opens the list the computer made (each item and what it would do, and what the list leaves out and why), and one confirm sends one decision for the whole list. The computer checks every item again through the same rules as the board and the MCP tool, and the answer shows in the decision record. A merge, push or deploy right and the password rule apply per member kind: a Lead or an Admin may say yes to a list of plans, steps and stages, and a list with a merge needs the machine's owner and a recent password.

### Changed

- **`xdevAi.squad.approveAllKinds` also sets the kinds of the Squad board's Approve all button and of the operations web's "Duyệt tất cả (N)"** (together with the kinds the computer agreed to).

- **A confirmation that waits for `xdev_confirm` (a merge, a stage approval) is closed when an approve-all batch already approved the same thing.** Its notice in VS Code closes, one `confirm_superseded` entry is written to the audit log, and `xdev_confirm` answers `done: false` with the reason that it was approved in an approve-all batch, so answering it later does nothing twice. A batch item that was changed, refused, failed or skipped closes nothing.

## 0.42.1 - 2026-12-15

### Fixed

- **The desktop app (preview) is packed with its terminal library.** The installer build left `node_modules` out of the daemon folder, so its terminals could not start; the build of 0.42.0 stopped on that check and published no installer. The library is now copied, and the build checks that the bundled Node loads it on Windows and macOS.

## 0.42.0 - 2026-12-15

### Added

- **Move the Squad memory notes from the editor's storage into the project folder, with `xdevAi.memory.folder` set.** When the folder is usable and the editor's storage holds notes that have no file (also when `squad/` already has notes from a teammate), one question asks "Move N notes into <folder>?" with **Move**, **Start empty** and **Not now**, once at each start of the window. Move runs every note through the filter and writes the ones that pass as files with the same id, pin and scope; the editor's storage is not changed. A note the filter refuses (an email address, an absolute path or an account name) is not written and not lost: the Memory view lists it under **Local, not moved**, pinned ones first, each with its reason (the kind and the place, never the matched text), and you can pin it, reword it (the new text goes through the same filter), move it alone, or **Delete** it (after a confirmation; it is only in the editor's storage and cannot be brought back). A note whose words and scope a file already has counts as already in the folder (and its pin is given to the file's copy). **Start empty** leaves the notes in the editor's storage and stops the offer for them; **Not now** remembers nothing, and the Memory view and the memory folder field in Squad → Project say "N local notes are not in the project folder: Move" until they are moved. The command **Move Squad Memory into the Project Folder** does the same at any time; with the folder off it says why. The Memory view also says "N notes that were here are gone: they were not committed (git clean, stash or a branch switch). `git stash pop` brings them back from a stash." when note files this machine saw in the folder are gone (it restores and deletes nothing, and the line goes when the files are back or when you press **Dismiss**, which only hides it). The list is kept for one folder: changing the folder, or turning it off and on, starts it again, and a duplicate that Squad itself deletes is not counted.

- **Two MCP tools approve several things at once: `xdev_squad_pending_approvals` lists what waits, and `xdev_squad_approve_all` approves that list after one yes.** The list names each plan, stage and step start with what a yes does, what it leaves out and why, and ends with the count and kinds the approve call must carry. The call is refused as a whole, with nothing done, when its count or kinds do not match the refs, the snapshot is unknown, used or older than ten minutes, or a ref is not in it; each item then goes through the code its own button uses, and an item that changed since the list is not approved. `xdev_squad_approve_all` is an approval tool of **Start Remote SDLC Review**: Claude Code asks **Allow once** for it, and the lead is told to show the list and ask once. A client that is not a review session gets a VS Code dialog with the whole list. The audit log has one `approve_all` entry and one `approve_all_<kind>` entry per item. The Squad board and the operations web have no approve-all button yet.

- **A setting, `xdevAi.squad.approveAllKinds`. The MCP tools `xdev_squad_pending_approvals` and `xdev_squad_approve_all` use it; the board and the operations web do not yet.** It lists the kinds of approval one approve-all yes may cover (`plan`, `step`, `stage`, `merge`; default `plan`, `step`, `stage`). It is a `machine` setting, so a workspace file cannot change it, and an MCP client cannot set it. A merge joins only for a run whose check passed; a push, a deploy and a Release stage never join.

- **A setting for a project memory folder, `xdevAi.memory.folder`, and a memory filter. With the setting set, Squad memory notes are files in the folder (see Changed below).** The setting is edited in **Squad → Project** (placeholder `docs/memory`) and saved to the project's `.vscode/settings.json`; a value in user settings is ignored, and so is any value in an untrusted workspace. It is a relative path inside the project folder, at most 200 characters, with no folder name that starts with `.`, no symbolic link or junction on the path, and (on Windows) no device name such as `CON`; a bad value (or one that is not text) is refused with the reason when it is typed in the form, set by an MCP client or the daemon's Settings page, or saved in a recommended-settings change, and a bad value already in a settings file shows in the field as "refused: <reason>". An MCP client that sets it writes the project, never the user settings; in a multi-root workspace the form and MCP save it to the first folder's own settings when its value is there. The standalone daemon reads it from the project only, refuses to write it at the user level (`import-settings` skips it and says why), and its Settings page shows a user-level value as ignored. The filter (`checkMemoryText`) and `scripts/check-memory.cjs` find an email address, an absolute path or an account name in text; Squad memory calls the filter on every write when the folder is set (see Changed below), and keeps its notes in the editor's storage as before when it is not.

- **A desktop app (preview): CI builds unsigned installers for Windows x64 and macOS arm64.** The app is an Electron window over the daemon, which runs under a Node that the installer bundles. It uses one instance and one data folder (a dialog lists several editors' folders, with the `--data <folder>` to pass to `xdev-ai`, and keeps the choice in `desktop.json`), reuses or starts the daemon (the terminals' `PATH` is read once from the login shell on macOS and Linux), and loads `http://127.0.0.1:<port>/#code=…` with the sandbox on, no preload, requests, navigation and redirects limited to the daemon's and the pty host's ports, `window.open` always denied (an http or https link goes to the system browser), every permission refused, a save dialog for a download, and `XDevAIDesktop/<version>` in the user agent. The menu has Sign in again, Open in browser, Show data folder, Copy status, Stop xDev AI daemon, Stop daemon and terminals (after a question), a restart item when the running daemon is older than the app, Edit and Quit; every 5 seconds the app checks that the daemon still answers and asks before it starts one again. `node scripts/desktop-stage.cjs` (or `npm run desktop:stage`) stages `build/desktop/` (the daemon package folder, the `@lydell/node-pty` packages of this platform, a Node binary with its LICENSE, and `stage.json`) and bundles the app into `desktop/app/main.js`; `--strict` fails unless that Node is major version 24 and has a LICENSE, and `--smoke` makes the smoke build, whose `--smoke` flag runs the app against a new temp data folder and prints one JSON line (the release build holds no smoke code). `npm run desktop:pack` stages and then packs with `desktop/electron-builder.yml`: an NSIS installer and a macOS disk image with an ad-hoc signature (no certificate), the `RunAsNode` and node CLI inspect fuses off, and no Linux target. `.github/workflows/desktop.yml` runs on a `v*` tag (or `workflow_dispatch` with the tag): it checks the tag against the package version, downloads Node from nodejs.org and checks it against `SHASUMS256.txt`, type-checks and packs the app, runs the packed app with `--smoke` (it must print its own `ok` line), checks that the release bundle holds no smoke code and no `runCli(`, makes the installer, checks `spawn-helper` on macOS (also inside the `.dmg`), writes the installer size to the job summary, and keeps the installer as a workflow artifact. A pull request that touches the desktop files builds and smoke-tests only. The installers go to the tag's GitHub Release, with `SHA256SUMS` and the same notes as the extension's release, only in this repository and only when the repository variable `DESKTOP_RELEASE` is `true`. SmartScreen and Gatekeeper warn about the unsigned installers (the README's "Desktop app (preview)" section says how to open the app); there is no auto-update. The packed app has not been run in CI yet, and the 256x256 `media/icon.png` is smaller than the 512x512 that electron-builder needs for the macOS icon.

- **A delivered run can be saved as a plan template, and Lead can be given the one that fits.** **Save as template** on a run that is done, merged or pushed in every repository and whose checks passed (or `xdev_squad_template_save`, which asks first; any member may save, nothing is saved by itself) keeps its tasks (role, brief, model, effort; the brief the plan gave a step, not one edited at start, which Squad now keeps as `plannedBrief`) with a name and a `when` of up to 300 characters, at most 50 per project; the same name replaces the template. With the new window setting `xdevAi.squad.templates` (`off` by default), `suggest` scores the request against each template's name, `when` and tasks with the word scoring of `memorySelection` (no model call; below 4 points nothing) and gives Lead the best one (`template`, at most 3,000 characters) with one sentence to adapt it, not copy it; the plan and its runs record `template`, and its `uses` and `delivered` counts (and the median cost of its delivered runs) are kept, shown by `xdev_squad_templates` (`xdev_squad_submit_plan` takes `template: id`; `xdev_squad_template_remove` asks first). **`suggest` adds input tokens to a Lead turn that has a match and does not shorten Lead's output; whether it saves anything is not measured.** Templates stay in this window's workspace state and are not synced.

- **The standalone daemon has an Accounts and quota API and its own settings (preview, phase 1).** `GET /api/accounts` lists the terminal accounts of the data folder (Claude, Codex, Gemini) with a Claude account's quota; `add`, `rename`, `remove` (which first closes the account's terminals), and `open` (open, bypass, or sign in) start the CLI in the pty host as the extension does, with at most `xdevAi.quotaCapture.terminalsPerAccount` Claude terminals per account running the quota status line, (a folder needs to be listed in `trust.json` only for a bypass session and for the quota status line; any other open works without it). Settings are read as JSON with comments at the user level (`settings.json` in the data folder) and the workspace level (`.vscode/settings.json`); a `machine` or `application` setting is read from the user level only, and a write keeps comments. `xdev-ai import-settings <file>` copies the `xdevAi.*` keys of a VS Code user `settings.json`, checking each value against the setting's schema and asking y/N for each key that `lockedSetting` names (programs, MCP, observe, knowledge, the CodeGraph index).

- **The standalone daemon has a projects, trust, and settings API (preview, phase 1).** `GET /api/projects` lists the projects the page keeps in `projects.json` (a folder, or a `.code-workspace` file for several folders; the path is kept as typed, and two projects that lead to one real folder are listed with a warning); `add` takes an absolute path of an existing folder or workspace file, `remove` takes it out, and `trust` adds the project's folders to `trust.json` (the file the bypass session and the quota status line check) or removes them. `GET /api/settings` lists every `xdevAi.*` setting of `package.json` with its type, allowed values, default, description, and scope, and its value at the user level and, for a project, the workspace level; `POST /api/settings/set` checks the value against that schema and writes it, keeping comments, but refuses the workspace level for a `machine` or `application` setting. `/api/accounts/open` takes an optional `project`: the workspace settings are then read from its root, and a folder outside it is refused.

- **The standalone daemon serves a web page with Terminals, Accounts, Projects, and Settings (preview, phase 1).** `xdev-ai open` now opens a React page built on `@xdev-asia/ui`, in dark and light, in place of the placeholder: **Terminals** attaches to each terminal of the pty host with xterm.js (fit, links, search; a paste loses `ESC [ 201 ~` and over 1 MB is refused; the size follows the tab that types), **Accounts** lists each provider's accounts with quota bars and opens a terminal (open, bypass after a second question, or sign in) in a project folder, **Projects** adds, removes, and trusts folders after a confirm that says what trust allows, and **Settings** edits the user and workspace levels with a field per type and a confirm before a setting that names a program, or sets MCP, observe, or knowledge, changes. The page is bundled with esbuild into `dist/daemon/web/`; its CSP gains inline styles only, which xterm.js needs, and scripts stay `'self'`. The daemon takes a `project` only if you added it (else 404), removing a project drops the trust entries of its own folders, trusting a workspace needs the folder list the page showed (409 when the file changed), settings are not written through a `.vscode` or `settings.json` link, and the extension package (VSIX) does not hold `dist/daemon/web/`.

- **The standalone daemon has an npm package, `@xdev-asia/ai-web` (preview, phase 1).** `npm run pack:web` builds `build/ai-web/` (about 0.6 MB packed): the `xdev-ai` command, the daemon and the pty host bundled with esbuild (`ws`, `jsonc-parser`, `vscode-uri`, xterm.js's headless parts), the page, `media/`, a README and the licenses of what is bundled; its one dependency is `@lydell/node-pty` 1.2.0-beta.19, which lists prebuilt binaries for Windows, macOS and Linux on x64 and arm64, so nothing is compiled at install. The pty host tries `@lydell/node-pty`, then `node-pty` (found only in a source checkout: the package does not depend on it); when neither loads, the pty host ends and the daemon's terminals answer 503 with its reason, which names the platform and CPU and where to report it. `npx @xdev-asia/ai-web` with no command, or with only `--data`, `--port`, `--no-open`, starts the daemon when none runs and opens the page; an unknown option prints the usage and exits 2, and `--version` prints the version. A tag `ai-web-v<version>` on a commit of `main` runs `.github/workflows/publish-web.yml` in this repository only, in the GitHub environment `npm` (tests, packs, `npm publish --provenance`); nothing has been published yet. The package was run on Windows only; macOS and Linux are not tried. The Windows check (Vietnamese text, an emoji and a resize through ConPTY) passed on Windows 11 only; Windows 10 22H2, and Claude Code drawing its screen after a resize (by hand), are not done.

### Changed

- **In Remote SDLC Review, starting a step (`xdev_squad_run_step`) now asks Allow once like the other approvals.**

- **With `xdevAi.memory.folder` set in a trusted workspace, Squad memory notes are files in `<folder>/squad`, one Markdown file per note.** Every write (Lead, steps, MCP, the Memory view, team sync, the operations web library) refuses an email address, an absolute path or an account name and says why, never repeating the matched text: a step's refused note is dropped with one chat line and the step is not failed, `xdev_memory_add` and `xdev_memory_edit` throw the reason, and a team sync or library sync summary says "N memory notes refused: <reason>". `xdev_memory_list` also shows a file in the folder that the filter holds back, with `refused: true` and the reason, and workers are not given it. The folder is read again before each Lead turn, step, workflow stage and memory tool, and when a file in it changes (for example after `git pull`). Notes already in the editor's storage are moved with **Move** (see Added above) and are not given to workers while they are only there, so a person who turns the setting on and does nothing else sees no old notes in a task until they are moved. With the setting empty nothing changes.

- **The standalone page tells the desktop app's user to use the app menu, not a command.** When the page runs in the xDev AI desktop app (its user agent carries `XDevAIDesktop`), every text of the page that named `xdev-ai open` names "Choose Sign in again in the app menu" instead: not signed in, the daemon could not prove itself, the code was not accepted, the sign-in screen's title and hint, "Your session ended", "Signed out", and the descriptions of **Sign out** and **Sign out everywhere** in Settings. In a browser they are unchanged.

### Fixed

- **On Windows, closing a terminal in the web page or the desktop app no longer opens an empty console window.** node-pty ends a terminal on Windows by starting a helper program, and the terminal host has no console of its own, so each helper opened a visible console (a Windows Terminal tab) that stayed open. The terminal host now starts it hidden.
- **The knowledge repository's checks and Update no longer run git together.** The check every 15 minutes, the status and **Update Knowledge Repository** now take turns on the clone, so a fetch and an update cannot move its refs at the same time.
- **The quota status line's clock can be fixed with `XDEV_AI_QUOTA_NOW`** (seconds; anything that is not a number is ignored). The tests use it so a slow shell start cannot make a fresh stamp look old.
- **A takeover finds the old worker's transcript when the file's time lags the clock.** When a worker stopped without naming its session, the transcript written right after the step started could be missed on Windows, where a file's time can be a few milliseconds behind the clock, so the new account got no `progress`. Squad now allows 100 ms of lag, which can also take a transcript written up to 100 ms before the step began.

## 0.41.0 - 2026-12-14

### Added

- **xDev builds and refreshes the CodeGraph index.** The setup check notes a folder that has no CodeGraph index, and **xDev AI: Build CodeGraph Index** builds it (or refreshes or rebuilds one that exists) after you confirm, with Cancel and a 20-minute limit. With `xdevAi.squad.codegraphIndex` set to `auto` (user settings only; default `ask`; `off` says nothing), a trusted workspace gets a missing index built and the others refreshed in the background, one folder at a time and never in a worktree, when HEAD changed and `xdevAi.squad.codegraphRefreshMinutes` (default 30) passed; a plan never waits for it. `.codegraph/` goes into `.git/info/exclude` only, and the Project tab shows the last build's time and the index size.
- **A task can get the memory notes that fit it.** With the new window setting `xdevAi.squad.memorySelection` (`recent` by default, which sends what it always did), `relevant` chooses a task's notes without a model call: pinned notes first, then notes scored by a path glob that matches a file the task changes or names (+4), the repository (+3), words shared with the task (+2 each, at most 6), the role (+1) and age over 90 days (-1), then general notes newest first. A note of another repository or of other roles is left out. A note can now carry `repo`, up to 5 `paths` globs (no `..`, no absolute path), `roles` and up to 5 `tags` of 24 characters; set them with `xdev_memory_edit` (the Memory view shows them as text); a note a step writes gets the step's repository and up to 3 folders of the files it changed (a reviewer: the files it read about); a worker cannot set them. Notes with none are general, and a project whose notes have none gets the same notes as `recent`. New application-scope setting `xdevAi.squad.memoryChars` (500 to 12,000, default 3,000) is the most characters of notes one task gets. Whether `relevant` finds the right notes in real projects is not measured; the check on a made-up set of 200 notes is in `test/squad-memory-select.test.cjs`.
- **Squad keeps a Review step's findings.** A Review step's summary keeps up to 6,000 characters (other steps 2,000, as before), the AI review's reason up to 4,000, and the next worker gets up to 2,000 characters of an earlier summary.
- **Squad names the stray files a worker leaves.** Workers that edit files are told to remove their temporary files (logs, scratch scripts, test output). A step that ends done names, in the chat, up to 10 untracked files its worker did not report and that were not there before the step, and sends the list to the AI review as `unreported_files` so it can ask for their removal. A reported folder covers the files in it. Nothing is deleted.
- **A step can be checked before its AI review, and fix its own failures.** With the new application-scope setting `xdevAi.squad.stepChecks` (`off` by default until measured), the verify commands (`xdevAi.sdlc.verifyCommands`) run in the worktree after an Implement or Tests step of Claude Code ends done. `report`: a failed check sets the step's review to changes by **Checks** and skips the paid AI review. `fix`: with an approver other than `human`, the worker's own session gets only the failed checks (the last 2,000 characters of each, at most 4) and fixes them, before any review; the rounds stop at `xdevAi.squad.maxFixRounds` (2 by default, 1 to 5), when a round leaves the same failures, on Stop, or when no session can be resumed. A check that could not run is said once and is no failure. Passing checks reach the AI review as evidence. The step shows "Checks: passed (…)" or "Checks: failed (…)", in the Squad view and in `xdev_squad_run` (`checks`, `fixes`); the run's own check state (Run Checks) is not changed. The new application-scope setting `xdevAi.squad.stepMaxUsd` (0, no cap, by default) stops a fix round or a continue that could take a step past it, and the plan view shows it when set.
- **A step that stopped can continue where it was.** When a headless Claude Code step stops at its time limit, its budget or turn limit, on an exit of Claude Code, or because you pressed Stop, Squad now keeps its session, and the step offers **Continue** (resume the session in the same worktree) and **Start over**; nothing continues by itself. `xdev_squad_run_step` continues such a step and takes `fresh: true` to start over, and a failed step in `xdev_squad_run` shows `canContinue` and `cause`. The new application-scope setting `xdevAi.squad.maxContinues` (2 by default, 0 to 5, `0` turns it off) bounds the continues per step; after that the step starts over and says why. A continue keeps the same budget per run, so after a budget stop a step may spend up to (1 + `maxContinues`) × its budget. A resumed run that stops at its time, budget or turn limit or at a usage limit is no longer followed at once by a fresh run of the whole task, and the cost of a failed run, and of a failed AI review, is now added to the step and the run when Claude Code reports it. A failed continue's reported cost is shown apart (`resumedCostUsd`) and not added, since it may hold the session's earlier runs.
- **A retry can run at a higher effort, then a stronger model.** With the new application-scope setting `xdevAi.squad.escalateOnRetry` (`off` by default until measured), a fix round after failed checks and the step Request changes adds are raised one level of effort each time after the first (fix round 1 and the first review-feedback step keep the step's effort), up to `xdevAi.squad.escalationMaxEffort` (`high` by default); with `effort+model`, a step already at that cap moves to the next entry of `xdevAi.squad.escalationModels` (empty by default, so the model never changes without a choice). With no effort known the first raise goes to `high` (and nothing is raised when the cap is below `high`), and the chat says so. When no rung is left, one chat line says the ladder ended. A round with a new model does not resume the session (whether `--resume` works with another `--model` is not verified): it gets the brief and the failed checks in a new session, and the chat says so. A continue, an answered question and a takeover keep the level, and `--max-budget-usd` and `xdevAi.squad.stepMaxUsd` are unchanged. A Codex step is raised within `low`, `medium` and `high` and keeps its model. Each raise is one chat line and is shown in `xdev_squad_run` (`escalated`).
- **The AI review can use a cheaper model and effort.** New settings `xdevAi.squad.gateModel` and `xdevAi.squad.gateEffort` (empty by default, which keeps Lead's settings) choose the model and effort of the AI review of a step, and the step's review line now shows what the review cost when it is known.
- **Workers get a digest of a long spec that two tasks name, not the whole file twice.** When two or more Claude Code tasks of one plan name the same `.md` file in the repository, and it has at least `xdevAi.squad.specDigestMinLines` lines (120 by default, at least 20) and more characters than `xdevAi.squad.specDigestMaxChars` (3,000 by default, 500 to 20,000), every step of those tasks gets `spec_digest` in its prompt: the title, Goal, Non-goals, Design, Files and symbols, Acceptance checks and Open questions kept (a long one cut at a line), every other section reduced to its heading and first paragraph, and the cut headings listed as `Cut: …`. Squad makes it itself, with no model call, and tells the worker that the full file is the authority. The digest is made again from the step's own worktree when the spec changed there, and a step that continues its session gets none. The digests of one prompt total at most twice the cap. Each is kept as an artifact `Digest: <path> (<plan id>)` (author `Squad digest`, at most 12 in all, best effort at the limit of 100 artifacts) that is removed when the plan's last run is finished or removed; workers' own artifact list does not show it, and the name prefix `Digest: ` can no longer be used by `xdev_artifact_save` or a worker's report. The setting `xdevAi.squad.specDigest` (on by default) turns it off.
- **Workers can read only the failures of a long test run.** With the new setting `xdevAi.squad.filterTestOutput` (off by default until its saving is measured), Implement and Tests workers of Claude Code are told to run an allowed command by its id, `xdev-run t1`, with plain extra arguments such as a test name. They read one line with the exit code and the time, the counts and failure blocks of `node --test`, vitest or pytest (or the last 60 lines, 80 when the command failed, for other output), and the path of the full log, which lies in a read-only folder of the run (at most 20 MB, removed with the run). `xdev-run` takes an id, never a command, refuses any argument that is not one plain word, and starts the program with no shell, so it runs nothing `xdevAi.squad.workerAllowedCommands` does not allow. The preflight reads `xdev-run t1` in a brief as the allowed command of id `t1`.
- **Workers can get one system text per role, with the prompt ordered for a shared cache prefix.** With the new window setting `xdevAi.squad.stablePrompt` (`off` by default until measured), `prompt` gives every headless worker of a role and a CLI the same system text (the CLI's instructions, the notes on data and artifacts, the role and its instructions); the repository, the other repositories, the service variables, the CodeGraph path, the test runner and spec digest notes and a Codex reviewer's notes move to a `context` text in the prompt, whose keys are ordered with what is stable first and the task last. A fix round, a continue and a resume keep the shape of their prompts and use the same system text; a takeover by another account, and a fix round on a new model, send the full prompt in the stable order, with `context`. A session that started with the setting `off` is resumed with the old system text. `prompt+flag` also starts Claude Code with `--exclude-dynamic-system-prompt-sections`, only when `claude --help` (5 seconds at most) lists it: an answer is kept per executable, a failure is retried at most once a minute, and the chat says once per run when the help could not be read. Whether the cache gains from this is not measured; with `off` nothing changes.
- **An account that takes a step over after a usage limit gets a summary of the work done.** With the new window setting `xdevAi.squad.takeoverHandoff` (`summary` by default, `none` keeps the one sentence of before), `taken_over` in the prompt of the new account is an object Squad builds with no model call: `from` (the account that stopped), a `note`, `progress` (the last text the old worker wrote, read by the extension from its transcript, at most 1,500 characters, left out when the session is unknown or the file unreadable), `last_actions` (the last 15 entries of the live log, each at most 160 characters) and `changed_files` (names and counts from git, at most 50). The whole is at most 3,000 characters, each part is cut on its own, and `Cut:` names what was cut. It also applies to a takeover onto another CLI and to a fix round (the failed checks, the note and the commands stay whole); a Review step keeps its one sentence. No session is copied or resumed, so the new account still starts its own, and `taken_over` is named in the data note as text from another worker. The step records it as `handoff`. Whether it saves tokens is not measured.
- **Terminals in the standalone daemon (preview, phase 1).** The `xdev-ai` daemon now finds or starts its pty host when it starts, and the page opens, lists, resizes, and closes terminals through `/api/terminals`, all behind the session secret. A tab attaches to a terminal on the pty host's own port with a ticket that is good once, so terminal output never passes through the daemon; the page gets each terminal's opened, exited, activity, and closed events on `/ws`. Stopping or restarting the daemon leaves the terminals running, and the next daemon lists them again. The daemon keeps a record of each terminal it opened in `state/terminals.json`, a file only you can read: it is removed when the terminal is closed or its program ends, and kept when the pty host itself stops until the next pty host starts. The page never gets a terminal's environment, which can hold tokens. A session that passes 12 idle hours or 7 days is closed on the page, and its terminal streams end, without waiting for a request. `xdev-ai open` hands the one-time code to the browser through a file only you can read, not on a command line. `xdev-ai stop --terminals` stops the pty host and every terminal.
- **A plan is checked for accounts that cannot start, and a task can have its own budget.** Before a plan is approved, Squad now asks each Claude Code account of the plan whether it can start a step: an account that is signed out, or whose organization turned off Claude Code, is a `stop` finding (code `account`, one per account, with the task numbers) that refuses the approval. A check that cannot tell never stops a plan. The new setting `xdevAi.squad.accountCheck` is `status` by default (runs `claude auth status`, free), `call` adds one small headless call per account (smallest model, at most $0.02; its cost and time are not measured yet, so it is opt-in) and `off` checks nothing; an answer is remembered for 10 minutes (1 minute when bad), and the probe runs in a minimal environment with no project `.env` values, and the CLI's own text is never stored, shown or logged. A task in `xdev_squad_submit_plan` can also set `budgetUsd`, the most one attempt of that Claude Code task may spend; it replaces `xdevAi.squad.workerBudgetUsd` for the task and is refused above the new application-scope setting `xdevAi.squad.taskBudgetMaxUsd` (5 by default) or on a Codex account. The plan view and the Squad plan card show each task's budget or the default, and the preflight has a `budget` note with the most the plan may spend per attempt.
- **Squad keeps the four token counts of a step and shows how much came from the prompt cache.** For Claude Code steps, a gate, and Lead's turns, xDev AI keeps new input, cache writes, cache reads, and output apart, and the sum (`tokens`) is what it was. A step, a run, each account, and each role group in the Overview show a cache hit rate (cache reads over everything read; output is left out) with the four counts in the title, and `xdev_squad_run` and `xdev_squad_status` return `usage` with `cacheHitRate` for a step and a run, and `usageByAccount` for a run. A step or run saved before this has the sum only: no split and no rate are estimated, and a group that mixes the two says "of 2 of 3 steps". A Codex step shows its sum and says no split is reported. A step that took over after a usage limit counts only the attempt that finished it, as its cost does today.

## 0.40.0 - 2026-12-12

### Added

- **A run has a check state.** A run is not checked, checked, checks failed, or merged or pushed unchecked. It is read from the verify commands xDev AI ran, not from a worker's own report. A run becomes checked when the verify commands (`xdevAi.sdlc.verifyCommands`) pass after its last step: run them with **Run Checks** on the run, with `xdev_squad_verify`, or in the Verify stage of an SDLC workflow. A step or a discarded file after that makes the run not checked again; the release notes xDev AI writes itself do not. Merging or pushing a run that is not checked, or whose checks failed, warns first, names what was not checked, and says how to check it. The warning and the answer are both written to the audit log, with who asked. A yes covers one action: a confirmed merge does not cover a later push, and each is asked once for the same work. Checks that are running can be stopped with **Stop Checks** on the run or with `xdev_squad_stop`, and a verify command that runs past its time limit is now ended together with the processes it started. The state shows in the Squad view, on the board, in the Overview, and on the operations web, and `xdev_squad_run` returns it. A run without a worktree has no check state in these views. The operations web gets failed checks as a count, without the text of a command.

- **A window that is older than the installed xDev AI says so.** VS Code can update xDev AI while a window stays open; that window then cannot save newer settings and misses newer features. xDev AI now notices this when it starts, when the installed extensions change, and when the window gets focus, and offers to reload the window.

- **Checks per repository in a workspace with several folders.** The new setting `xdevAi.sdlc.repositoryVerifyCommands` gives a repository its own verify commands, keyed by folder name or path, and by `"."` for the first folder (its own name never matches). The list replaces `xdevAi.sdlc.verifyCommands` for that repository, and an empty list means it has no checks, so a run of that repository stays "not checked" and merging and pushing it warn. A list with a command that cannot be used is ignored as a whole, and the Project tab says so. A folder after the first that has no list still gets `xdevAi.sdlc.verifyCommands`, as before, but no longer falls back to the workspace's allowed commands. **Squad → Project** shows each folder with its checks, where they come from, and its allowed commands.

- **Workers get the services their tests need.** The new setting `xdevAi.squad.services` declares, per repository, a `start` command, an optional `ready` check, an optional `stop` command, and `env` variables, such as a database and its `DATABASE_URL`. The service starts once in the run's worktree before its first step, every worker of the run in that repository gets the variables, and the service stops when the run is finished or removed. `${runId}` in the commands and values is the first 8 characters of the run's id, so a database name can be unique per run. A `start` that fails, or a `ready` that never passes, fails the step before any worker starts. The commands follow the rules of the allowed commands and do not run in an untrusted workspace; a name such as `PATH`, `HOME` or `ANTHROPIC_*` in `env` leaves the entry unused. The verify commands (Run Checks, `xdev_squad_verify`, the Verify stage) get the service and its variables too, started for the checks and stopped after them when the run has none running, so a run whose tests need a database can be checked. A service that is still running is asked with its ready command before each step and before the checks, and is started again when it does not answer. A start command that leaves a process running no longer keeps the step waiting, the values of a service's variables are not written to the chat, the run or the audit log, and `xdev_settings_set` lists the commands of a setting first. On Windows, names of variables are compared without regard to case. A service that did not answer its ready check gets its stop before it is started again, the output of the checks is masked too, a value is masked only where it is not part of a longer word, and a confirmation lists each command on one line and names the variables of a service. `xdev_squad_run` returns the services of a run.

- **The setup is checked before a plan is approved.** The plan card lists, under its tasks, what would go wrong in the run: allowed-command and verify entries that workers do not get (with the reason and the setting), Review on the same account as Implement, a command in a brief's backticks that Implement or Tests may not run in that repository, and a refused `xdevAi.squad.services` entry; a repository with no verify command is a quiet note that says why. Repositories that only Codex tasks use are checked too, a command in a brief is read with its sentence ("do not run", "rename", "script" and versions are not asked for), and reading a plan never starts the check. On Windows, when a task runs on Claude Code, Git Bash is also started once; when it hits the `add_item … errno 1` fault, approving the plan is refused until the fault has passed. Other findings only warn. The check runs again at approval, for the repositories you chose. `xdev_squad_submit_plan` returns the findings as `preflight`, `xdev_squad_status` shows them later, and the new command **xDev AI: Check Setup** runs the same check for every repository of the workspace, without a plan.

- **The operations web shows what each change took, and what it saved.** The new page **Giá trị** lists each change: a workflow with its runs, the tasks of one parallel plan, or a run alone. For each it shows the time from the request to the merge request, the time the workers ran, the most the change waited for a person, the AI cost, the tries, and the check. An Admin, or a Lead of the project, enters one baseline per project: the person-hours a change took before the tool, optionally its hours on the clock, the cost of a person-hour, and the currency with its dollar rate. With one project chosen, a change that was delivered and whose checks passed is set against that baseline: hours faster, hours saved, and money saved, shown below zero when the change waited longer. A change merged or pushed unchecked is listed and not counted, and every change that is not counted says why. Every role sees the figures, the rate included, and **Tải CSV** downloads them. To give the page these figures, a machine now also sends, for each run, when it was merged or pushed after its last commit, the ids of its parallel plan and of the run it was merged into, and its whole cost; a machine that is already connected is not asked again. `xdev_workflow_metrics` returns the same measured figures over MCP, without the baseline.

- **An evidence file for each release.** When the Release stage is approved, xDev AI keeps a file that a person outside the team can check, as the shared artifact `Evidence · <workflow title> · <date>`, and writes `evidence_written` with its SHA-256 to the audit log. It is written from xDev AI's records: a summary; each requirement with its tasks, the branches and commits of its runs, and their check state; each gate in order of time with who said yes, when, and where, and whether the run was not checked or its checks failed; the checks; and what is not covered, always, as "Nothing." when nothing is open. To make this possible, a run now keeps a gate for the approval of its plan and for each merge, push, and deploy, and each approved stage keeps the same: where the yes was given (VS Code or MCP) and the person, as `git config user.name` of the repository names them then (the workspace's first folder for a stage). A yes from the team board names the teammate, and a stage Squad completes by itself says so. git gets at most 3 seconds to answer, so it never holds an approval; without its answer the gate says "no name in git". A run or a stage from before has no such record and says "not recorded". **xDev AI: Export Evidence File** saves the Markdown and the JSON form to a folder you pick, at any stage, headed "Draft: not released" before Release; the Markdown ends with the SHA-256 of the JSON. `xdev_workflow_evidence` returns either form, and with `xdevAi.observe.documents` the operations web gets the Markdown as the document **Evidence** beside **Report**. A failure to save the artifact does not stop the release; the chat says so.

- **The deployed result of a run opens from the operations web, with a QR code.** A deploy target in `xdevAi.squad.deployTargets` takes an `open` address, the address a person opens for the deployed app. It must be an `http` or `https` address without a user name or password, of at most 300 characters; another value is ignored, and **Squad → Project** says why. The operations web shows it in the detail of a run under **Bản đã deploy**, with where the deploy stands, and a QR code that the page draws itself only once this run's version is live on the environment and answers. The window that asked for the deploy follows it in GitLab with `glab` (`xdevAi.sdlc.gitlabCli`, with its own sign-in), once a minute for 2 hours: the deploy merge request, or without `to` the run's own merge request into `from` ("Chờ merge yêu cầu deploy", or closed without a merge), then the pipeline of the commit the merge left on the branch ("Đang deploy · pipeline running", or "Pipeline lỗi" with its link), and only then the health address ("Đang chạy · 200 · 2 phút trước" with the code, or "Không trả lời · 503"). A merge with no pipeline 15 minutes later counts as the deploy, and the page says so. Without `glab`, on a host that is not GitLab, with a merge request link it cannot read, or after three errors in a row from GitLab, the page says it does not know which version runs, and shows the link alone. **Check health** and `xdev_squad_health` start a watch that stopped again. Before, a 2xx from the version before the run could show the code as soon as the deploy merge request was opened. The address is that of the environment, and the page says that it also holds what else was merged there. The operations web gets each deploy's repository, branches, merge request, address, state, merge and live times, pipeline link, and last health status, never the health address. `xdev_squad_run` returns the same, and why a state is unknown.

- **Approve on the operations web.** A computer connected to the operations web can now take a yes from the site for what it offers: approve a waiting plan, run the next step of a run, approve the draft of a stage, and, for the kinds its user adds, merge, push with that user's git sign-in, and ask for a deploy. It is off until it is picked when connecting (**Approve on the web**, `xdevAi.observe.approvals`), and `xdevAi.observe.approvalKinds` (default plan, step, stage) is agreed to at the computer too; MCP clients cannot change either. The site shows a button only to a person who may press it: the machine's owner for every kind it allows, a Lead or an Admin for plan, step, and stage on any machine of the workspace; merge, push, and deploy ask for the password again after 10 minutes. The page shows what is approved as text, with the warning VS Code shows for a run that is not checked. The computer checks every yes again before it carries it out (it made the offer, nothing changed since, less than 10 minutes old, not carried out before), never opens a dialog for it, shows a notice, and writes it to the audit log with source `web` and the person's name. **Audit** on the site lists every decision for Admins and Leads, and `xdev_observe_status` reports the approvals. The run and the evidence file name the person who said yes on the site, as `web: <name>` with the place "Operations web", not the person git names on the computer that carried it out.

- **The operations web as an app on a phone, with notifications.** The site installs to a phone's home screen and opens full screen (**Cài ứng dụng** on Android; **Chia sẻ → Thêm vào MH chính** on an iPhone with iOS 16.4 or newer). In the new **Thông báo** menu a member turns notifications on for that phone and picks what notifies them: a plan or a stage draft that waits, a question, a run that waits for its next step, a failed step, and, on their own machine only, a merge, a push, or a deploy offered for approval. The owner of the machine and the Leads and Admins of the workspace are notified; Viewers and other workspaces are not. A tap opens the app at that run or workflow, where it can be approved. A push carries no content: the phone asks the server what waits, so the push services learn only that a push was sent. The server needs `--push-subject` (or `XDEV_OPS_PUSH_SUBJECT`) for the team's address, and HTTPS access to the push services of Google, Mozilla, Apple, and Microsoft.

- **A step continued in a terminal gets the knowledge repository, and the Squad view shows when the clone is behind.** **Open in terminal** now gives the Claude Code session the team's knowledge repository as a headless worker gets it: the session may read it with its read tools, rules refuse edits there and every command that names the folder, the session starts in the `default` permission mode whatever your settings choose, and its instructions say where it is and where to start. A repository that no rule can protect, or that git cannot check when the terminal opens, is not given, and Squad says why once. **Mark step done** compares the repository with how it was when the terminal opened, and the step says so when it changed, or when git could not check it any more. Because you can have any role edit in a terminal, a repository that holds the run's worktree is not given to a terminal of any role. `xdev_squad_step_terminal` returns whether the session got the repository, and why not. The Chat tab of the Squad view now shows the Overview's line when the clone is behind its remote, with **Update** when nothing of yours would be touched, and a line with **Choose Knowledge Repository** when a repository you chose is not used any more, also when its setting now names another folder or was removed. Nothing shows while all is well.

- **The knowledge repository in a resumed session, at Skip step and Finish run, and through MCP.** **Resume … session** now gives a worker's Claude Code session the knowledge repository as **Open in terminal** does, with the same rules, or says once why not; a session whose instructions name the repository still gets the rules that refuse edits there when git cannot check it. The chat says whether the repository changed once the terminal closes, without saying again what a step of the session said; while the session's own step is still in a terminal, that step compares the repository for both. A session counts only for the step whose worker ran it. **Skip step**, **Finish run** and **Remove run** compare the repository of a step continued in a terminal, as **Mark step done** does; for a removed run the chat says it. A headless Implement or Tests worker on Claude Code no longer gets a repository git cannot check first, and a step says when git could not check it afterwards. The new MCP tool `xdev_knowledge_update` does what **Update Knowledge Repository** does, after your yes, which holds only for the repository the question names, and returns the state of the clone; `xdev_squad_session_resume` returns whether the session got the repository.

### Changed

- **Service commands from a workspace file need your agreement.** An entry of `xdevAi.squad.services` from `.vscode/settings.json` or a workspace file runs nothing until you read its commands and agree on this computer, and again when they change. A plan for a repository whose commands are not agreed to is not approved; the setup check says so. A running service is stopped with the `stop` that was agreed when it started. Through MCP, `xdev_squad_agree_commands` asks for the same agreement.

- **Worktree set-up and check commands from a workspace file need your agreement too.** The commands that `xdevAi.squad.worktreeSetupCommands`, `xdevAi.sdlc.verifyCommands` or `xdevAi.sdlc.repositoryVerifyCommands` give a repository from `.vscode/settings.json` or a workspace file run nothing until you read them and agree on this computer, and again when they change. While the verify commands are empty, the allowed commands that look like checks are asked the same way. Until then a step there fails before its worker (set-up), or its checks give one failed check that names the setting. The commands are now **xDev AI: Review Workspace Commands** and **Withdraw Agreement to Workspace Commands**. `xdev_settings_set` of these settings is the agreement too, `xdev_squad_workspace_commands` lists every kind, and `xdev_squad_service_commands` still answers for the services.

- **Several folders in one workspace: Set up for this folder asks which folder, and CodeGraph is used per folder.** **Set up MCP for This Folder** (and the button on the MCP tab, which then reads **Set up a folder…** and lists which folders are set up) asks which folder when the workspace has several; the command also takes a folder as an argument. The permissions you pick apply to every folder; only the `.mcp.json` is written in the chosen one. Squad explores a plan with CodeGraph in each repository that has an index, those the request names first, within the same time limit and the same size limit in total, and a worker gets CodeGraph only when its own repository has an index. After a timeout, only a folder that had at least half of the time to itself is paused for 10 minutes, not CodeGraph for all folders.

### Fixed

- **Many Claude Code terminals no longer start a shell for every status line update.** The quota status line (what xDev AI reads usage from) used to run `node` in every Claude Code terminal after each update; with many busy terminals that was a steady load on the machine. Now the status line skips starting node when its last reading is under 30 seconds old, and it runs in at most two terminals per account in a window. The new setting `xdevAi.quotaCapture.terminalsPerAccount` sets that number (`0` for none, `-1` for every terminal, as before). A terminal keeps what it was started with: when the terminals that report are closed, the quota is read again only after a new terminal of that account opens, and the usage tooltip says when a reading is old.

- **The README names the right VS Code version.** xDev AI needs VS Code 1.104 or later, or a code-server release built on it; the README said 1.95.

- **Squad workers keep the knowledge repository unchanged.** The folders a worker is only given to read, the team's knowledge repository among them, are now closed to its tools by rules, not only by its instructions. A step also compares the knowledge repository before and after it ran and tells you when it changed. A knowledge repository that the rules cannot protect is not given to the worker, and Squad says why. A program started by an allowed command is still only detected, not stopped.

- **Squad on Windows: a worker whose shell cannot start no longer works blind.** Git Bash sometimes cannot start for a few minutes (its error names `add_item` and `errno 1`), and every command of a worker then fails. Before a work step starts, xDev AI now checks that Git Bash can start. It tries four times, 15 seconds apart, and then stops the step and says what to do, before the worker spends anything. A step whose commands hit this says how many did not run.

- **Windows: Git Bash keeps starting while xDev AI runs.** Git Bash could stop starting for minutes (`fatal error - add_item … errno 1`), which stopped workers, the status line of Claude Code terminals, and the team sync. The cause is a fault in Git for Windows: a Git Bash program that is ended while it starts leaves the state all of them share broken, and with one of them already running this does not happen. So each trusted window now starts one idle `bash.exe` when xDev AI activates and keeps it while the window is open. It uses no processor time and ends with the window. When it cannot start, xDev AI tries again after 60 seconds, then less often; **xDev AI: Check Setup** and the check of a plan then have a note, and `xdev_overview` returns the state as `gitBash`. The new setting `xdevAi.gitBashHolder` turns it off; it is read from your user settings only, and `xdev_settings_set` writes it there.

## 0.39.1 - 2026-12-09

### Changed

- **Your choice of a knowledge repository covers what is listed.** **Choose Knowledge Repository** now shows the patterns of the documents that are listed (`include`) and the file agents start with, and remembers them with the folder. When those settings change afterwards, the repository is not used until you choose again; `xdev_knowledge_status` says so. A folder chosen on 0.39.0 with the default patterns stays chosen. When a chosen repository is not used any more, a warning says so once and offers to choose again.
- **An `include` without a usable pattern lists nothing** instead of every Markdown file, and the status says that the patterns are not usable.
- **The operations web names the host of the repository** on its button (**Mở kho · host**), and links each document only on `github.com` and on hosts named `gitlab.…`.

### Fixed

- **The knowledge repository is read more strictly.** Only regular files of the commit are listed. A title is taken only from a Markdown file that is as its commit has it, outside code blocks; other files show their file name. Folder names enter the agents' instructions only when they are short and plain, and the instructions always end with the line that says to change nothing there.
- **xDev AI starts the git that is on `PATH`,** also when a repository's folder holds a program with that name. On Windows, a machine without git on `PATH` now gets “git was not found on PATH.”
- **Update Knowledge Repository** says when the remote could not be asked, instead of "up to date", and refuses when git cannot tell whether the clone has changes.
- **Operations web:** a folder you opened in the knowledge list stays open when the page refreshes; of two clones on different commits the later one is kept by time, whatever the time zone of the date; a date that is no date or lies in the future is not kept; a machine that was removed is no longer named with the list; a project, run or workflow id that is not a string is refused or left out.

## 0.39.0 - 2026-12-09

### Added

- **A knowledge repository for every agent.** **xDev AI: Choose Knowledge Repository** names the git repository that holds your team's shared documents. Squad's Lead and every worker may read it and are told where to start; nothing of it is copied into a prompt. A clone that is behind its remote is offered **Update Knowledge Repository** (a fast-forward, only when nothing of yours would be touched). With the team library on the operations web, the paths and titles of the documents are listed in **Thư viện** with links to GitHub or GitLab and the commit each machine is at; document content is not sent. `xdev_knowledge_status` reads the same over MCP. Needs an operations web updated to this version to show the list.

## 0.38.0 - 2026-12-09

### Added

- **Operations web.** A site your team runs (`server/ops-server.cjs`, Node.js without dependencies) where members sign in and see every machine's runs, the SDLC stage of each workflow, cost by role, model, effort, member and project, account quotas, and the audit log, and where history stays after a machine cleans up. Accounts have the roles Admin, Lead, Member, and Viewer; each computer sends with its own token. The site only shows: approving, merging, and deploying stay in VS Code and MCP. `node server/demo.cjs` shows it with sample data. See `server/README.md`.
- **Sign a machine in with the browser.** **xDev AI: Connect Operations Web** now opens the operations web: you sign in there with your own account, compare the code with the one VS Code shows, and allow the machine. No token is typed. Admins, Leads, and Members can allow their own machines; an admin sees every machine and can revoke it. Pasting a token an admin issued still works.
- **Changes reach the web within a second.** The extension sends a change in a run or the workflow on its next look, one second later, and the log of a working step every two seconds. The server tells open pages at once (server-sent events), so the page no longer waits for its next poll; a page that cannot listen polls as before.
- **Tokens, in total and per AI account.** A step now records the tokens of a Claude Code run too (input with prompt-cache reads and writes, plus output), not only of Codex. The operations web shows the total and, in **Chi phí**, the tokens, steps, and cost of each account; a member sees the accounts of their own machines.
- **Workspaces on the operations web.** A workspace is one team with its own people, roles, machines, projects, and figures; the page works in one at a time and a box at the top switches. Whoever made the first admin owns the server, is Admin everywhere, and makes or removes workspaces; an Admin of a workspace runs that one and sees no other. A person with an account can join another workspace with a role of its own. A machine sends into the workspace it was let into, which the browser sign-in asks for and VS Code names before you confirm; a project belongs to one workspace. An Admin can now remove a project with what was kept of it. Data from before workspaces opens as one workspace. `xdev_observe_status` returns `workspace`.
- **A library the whole workspace shares.** Next to each project's shelf, a workspace has one for what every project needs. In **Thư viện**, an Admin or a Lead adds a document (typed or from a file), shares a skill, a note, or a document of a project, and takes one back. Every machine of the workspace receives these with its next sync; a project's own item of the same name wins there.
- **Watch a task from the web.** With `xdevAi.observe.activity`, the **Giám sát** view shows each working step with its log as it happens (files read and edited, searches, commands), and the full log of a run stays readable afterwards. File contents are never sent, and common secret shapes in a command are hidden before the line leaves the machine.
- **Team library.** With `xdevAi.observe.library`, a project's skills, Squad memory, and shared artifacts are kept on the operations web and synced to every member's machine about once a minute: changes go up, teammates' changes and deletions come down, and a skill both sides changed is kept as yours plus a disabled “(sync copy)”.
- **Connect Operations Web.** **xDev AI: Connect Operations Web** asks for the address, the machine token (kept in VS Code secret storage, bound to that address), and your agreement for this project. Settings alone send nothing. Also **Disconnect Operations Web**, **Send to Operations Web Now**, **Sync Library with Operations Web**, and **Open Operations Web**; settings `xdevAi.observe.*`, which MCP clients can read but not change; and the MCP tools `xdev_observe_status`, `xdev_observe_push`, and `xdev_observe_sync_library`.
- **Default skills for writing tasks.** Every workspace starts with **Tasks: Superpowers plan** (small test-first steps with exact files and commands) and **Tasks: Spec Kit** (steps by user story, tied to the spec's requirements). Lead receives the enabled skills whose name starts with `Tasks:`, picks the one that fits the request, and names it in its reply; add your own the same way. A default you delete stays deleted until **xDev AI: Add Default Skills** or `xdev_skills_add_defaults`. `xdev_skills_list` marks these skills with `taskSkill`.
- **Spec first.** Both default task skills now plan the spec before the code when a request adds behaviour with no spec: **Tasks: Spec Kit** writes `specs/<NNN-feature>/spec.md`, **Tasks: Superpowers plan** writes `docs/specs/<YYYY-MM-DD>-<topic>-design.md`, and the code plan follows once the reviewer approves it. A bug fix or a clear refactor goes straight to steps. A workspace whose default skill text was never edited gets the new text when VS Code starts, and `xdev_skills_add_defaults` returns `updated`. The lead of **Start Remote SDLC Review** is told to route every task through the task skills and this order. See `docs/sdlc-standard.md`.
- **Squad in a workspace with several folders.** A plan can name a repository of any workspace folder, not only of the first one. Repositories of the first folder keep their names; those of another folder are named after it (`tools`, `tools/api`), and Lead can read those folders to write its briefs. With several repositories in the workspace, a task that names none asks you to choose before the plan is approved.

- **Continue a Remote SDLC Review after VS Code restarts.** A review that was open when VS Code closed is remembered. A notification offers **Continue** or **Forget**, and starting a review in the same folder offers **Continue It** or **Start New**. Continue runs every check again, shows the bypass warning again for a bypass session, and resumes the conversation with the lead. Nothing starts by itself.
- **Remote SDLC Review across the workspace.** In a workspace with several folders, the session can work in the other folders too (`--add-dir`); the start dialog names them.

### Fixed

- **Remote SDLC Review in another folder.** The review adds the xDev AI server to the `.mcp.json` of the folder you chose for the session. It was written to the first workspace folder.
- **Remote SDLC Review on Windows with a `claude.cmd` CLI.** The session did not start: PowerShell reads the typographic apostrophe in the reviewer instructions as a quote, so the command line was cut. Every such character is now escaped, also for the quota check.
- **Connect Operations Web in a window that opened before an update.** Such a window runs the new xDev AI with the old list of settings, so VS Code refused to save the connection (“xdevAi.observe.url is not a registered configuration”) after the machine was already let in on the web, and nothing was sent. The command now asks to reload the window first, before the address and the token.

## 0.37.0 - 2026-12-08

### Added

- **Effort per task.** A task of a plan may name an `effort` (`low`, `medium`, `high`, `xhigh`, `max`) next to its `model`, through `xdev_squad_submit_plan` or from Squad's own Lead, which is told to choose the cheapest model and the lowest effort that can do each task. `xdevAi.squad.workerEfforts` sets the effort of each role. Claude Code workers get it as `--effort`; Codex workers get `low`, `medium`, or `high`. The plan and each step show it.
- **Where usage went.** The Project Overview and `xdev_overview` group the steps that ran by role, model, and effort, the most expensive first, with steps, tries, tokens, cost, time, and share. When one group took half or more, the page says that a cheaper model or a lower effort there saves the most.
- **Cheaper Review and Tests in the recommended settings.** **Squad → Project → recommended settings** (and `xdev_project_apply_preset`) set Review to `sonnet` with `medium` effort and Tests to `haiku` with `low` effort. A role the project already chose a model or an effort for keeps it. The Project form edits both as `Role: value` lines.
- **End-to-end tests** for the Project Overview, a step watched while it works, and AI terminals after VS Code is quit and started again.

### Fixed

- **Team board sync on Windows.** When Git for Windows fails to start `sh.exe` for a credential helper (`fatal error - add_item`, then `could not read Username`), the git command runs again, up to four times. The same applies to Squad's fetch, push, and merge.

## 0.36.0 - 2026-12-08

### Added

- **Commands in a folder.** An allowed command can name its folder: `{ "cwd": "api", "command": "python -m uv run pytest" }` or `"cd api && python -m uv run pytest"`. The worker gets the `cd` form, and Claude Code's permission rule covers the command part.
- **What each worker gets.** Every task of `xdev_squad_submit_plan` and `xdev_squad_approve_plan`, and every step of `xdev_squad_run`, carries `effectiveAllowedCommands` and `droppedCommands` (the entry, its setting, and why it was left out). **Squad → Project** lists left-out entries under **Not given to workers** and shows that a repository's list adds to `workerAllowedCommands`.
- **`xdevAi.squad.worktreeSetupCommands`.** Commands such as `uv sync` or `npm ci` run once in each new worktree before its first worker. The run shows their exit codes and output; a failing command fails the step and no worker starts.
- **Commit messages.** Implement writes the commit message, following `xdevAi.squad.commitConvention` or the repository's own convention. `xdevAi.squad.commitTrailers` adds lines such as `Co-Authored-By:` to the commit of each run and the release commit. A commit message is no longer cut at 200 characters.
- **AI terminals open again.** The AI terminals that were open when VS Code closed open again in that workspace the next time, each with its account and folder. Claude Code continues the same session, Codex continues the most recent session of the folder, and Gemini CLI starts a new one. A bypass session asks for confirmation again. A terminal you closed yourself stays closed. `xdevAi.restoreTerminals` turns this off. Over MCP, `xdev_terminals_list` lists them, `xdev_terminals_reopen` opens the ones that are not open, and `xdev_terminal_close` closes one and forgets it.
- **Project overview.** **xDev AI: Open Project Overview** opens one page for this window: what waits for you, each terminal account with its quota and state, the AI terminals, the SDLC workflow stage, the pending plan, every Squad run, the role accounts, MCP, and recent changes. Its buttons open a terminal, sign in, reopen or close AI terminals, and go to the board, workflow, memory, skills, project settings, MCP, and the audit log. With a shared team board (`xdevAi.squad.team.enabled`), the **Team** section lists every member from the team branch: their workflow stage, how many runs work, are blocked, failed, or are done, what waits on their machine, and when they last published. Teammates' requests to you come first under **Needs you**. Over MCP, `xdev_overview` returns the same picture.
- **Follow an AI terminal over MCP.** `xdev_terminal_session` returns what was asked, said, and done in the Claude Code session of an AI terminal. Called with `after` and `waitSeconds`, it returns as soon as there is a new entry, so a client away from VS Code can watch the session as it happens. It needs account control `manage`.
- **More of xDev AI over MCP.** Accounts: `xdev_account_add`, `xdev_settings_get`, `xdev_settings_set`, `xdev_audit_log`. Squad: `xdev_squad_chats`, `xdev_squad_new_chat`, `xdev_squad_open_chat`, `xdev_squad_delete_chat`, `xdev_squad_assign_role`, `xdev_squad_step_terminal`, `xdev_squad_complete_step`, `xdev_squad_session_resume`, `xdev_squad_discard_file`, `xdev_squad_remove_run`, `xdev_squad_health`, `xdev_memory_list`, `xdev_memory_add`, `xdev_memory_edit`, `xdev_memory_remove`, `xdev_skills_list`, `xdev_skill_save`, `xdev_skill_remove`, `xdev_artifact_remove`, `xdev_notion_status`, `xdev_notion_publish`. Workflow: `xdev_workflow_reset`. Deleting, discarding, publishing to Notion, adding an account, and changing a setting ask you first. A client cannot change `xdevAi.mcp.*` or the path of a program xDev AI starts.
- **Watch a task on the Squad Board.** Click a task to open its live view: each file the worker reads or edits and each command it runs, as it happens, and the session and result once the step has ended. Over MCP, `xdev_squad_step_activity` returns the same; with `after` and `waitSeconds` it returns as soon as there is a new entry.
- **Project, team, and chat over MCP.** Read: `xdev_squad_worktrees`, `xdev_squad_storage`, `xdev_project_preset`, `xdev_squad_mcp_servers`, `xdev_spec_kit_status`, `xdev_squad_team_board`. Run: `xdev_skills_sync`, `xdev_squad_team_sync`. After you confirm: `xdev_squad_clean_worktrees`, `xdev_squad_clean_storage`, `xdev_project_apply_preset`, `xdev_squad_mcp_server_remove`, `xdev_spec_kit_setup`, `xdev_squad_team_request`, and `xdev_workflow_approve_override` (approves Verify although checks failed). With account control `manage`, `xdev_chat` sends one message to an API profile and returns the reply; it spends that profile's quota. Adding an MCP server for workers stays in VS Code.
- **`xdev_squad_verify`.** Runs the verify commands in every worktree of a run and returns each exit code and the end of its output.

### Changed

- **MCP arguments.** `xdev_squad_wait` takes `waitSeconds`, like the other tools; `seconds` still works. A tool refuses an unknown argument, naming it and listing the valid ones.

## 0.35.0 - 2026-12-08

### Added

- **GitHub Spec Kit.** **xDev AI: Set Up GitHub Spec Kit** asks for a folder and an agent (Claude Code, Codex, or Gemini CLI) and runs `specify init --here --integration <agent>` in a terminal there, or `specify integration install <agent>` when the folder already has `.specify`. When `specify` is not found, it offers `uv tool install specify-cli` or the install guide.
- **Start SDLC Workflow from Spec.** Pick `specs/<feature>/spec.md` and add to the brief if you like. The spec becomes the brief, with the other files of the feature folder named, and its `FR-###` and `SC-###` items become the first Requirements draft as `REQ-n: FR-001 …`. The draft notes `[NEEDS CLARIFICATION]` markers that are left. The workflow report shows the spec. Over MCP, `xdev_workflow_start` takes `spec`.
- **Start Remote SDLC Review (Bypass Permissions).** Starts the review session with `--permission-mode bypassPermissions`: file edits and commands run without prompts. Every xDev AI approval tool still asks, through `permissions.ask` rules passed with `--settings` for this session only. The dialog warns before it starts, and the audit log records the mode.
- **Notion for shared documents.** **xDev AI: Connect Notion for Shared Documents** stores a Notion integration secret in secret storage and the documents page in `xdevAi.notion.parentPage`. **Publish Document to Notion**, **Publish SDLC Report to Notion**, and **Publish Shared Artifacts to Notion** publish Markdown as Notion blocks, one page per document under that page. Publishing again replaces the content of the page with the same title, so its link stays the same. `xdevAi.notion.syncArtifacts` publishes shared artifacts on save, and `xdevAi.notion.publishReportOnRelease` publishes the report when Release is approved; both are off by default.
- **Notion MCP for agents.** **xDev AI: Add Notion MCP Server to .mcp.json** adds the hosted Notion MCP server and keeps the other servers. Grant it to Squad workers in **xDev Squad → MCP**.

### Fixed

- **Multi-root workspaces.** Opening an AI terminal and starting a remote SDLC review ask which workspace folder to use, the active editor's folder first, instead of taking the first folder.

## 0.34.0 - 2026-12-07

### Added

- **Answer teammates' requests through MCP.** With `xdevAi.squad.team.teammateApprovals` at `ask`, `xdev_squad_team_requests` lists the requests from teammates on the shared board that wait for you. `xdev_squad_team_answer` applies or declines one after you confirm, in the AI client or in VS Code. A request answered this way is not run again when the VS Code question is answered later. A request the teammate withdraws, or one that no longer fits the board, stops waiting.
- **Remote SDLC review** tells the lead to ask before answering teammates' requests, and stops at permission rules that would allow `xdev_squad_team_answer` without asking.

## 0.33.0 - 2026-12-07

### Added

- **Merge, push, and deploy through MCP.** `xdev_squad_merge`, `xdev_squad_push` (optional `target` and `title`), and `xdev_squad_deploy` do what the Squad Board buttons do, so a remote SDLC review can take a run all the way to a merge request. Each asks you first every time, in the AI client or in VS Code, with the same title and detail as the buttons. A confirmation that waits stops if you lower `xdevAi.mcp.squadControl`. Merging a deploy request in GitLab stays with people.
- **Remote SDLC review** tells the lead to ask before merging, pushing, and deploying, and stops at permission rules that would allow these tools without asking.

### Changed

- **A merge checks the checkout again** just before it runs and stops if the branch moved while you decided.

## 0.32.0 - 2026-12-07

### Added

- **Start Remote SDLC Review.** One command opens a Claude Code session with Remote Control whose lead runs the SDLC through xDev AI MCP, while you review and approve from claude.ai/code or the Claude app. It checks the folder and its trust, an open session, the account and its sign-in, the CLI's `--remote-control` and asking permission mode, and permission rules that would approve xDev AI requests without asking. It lists the MCP settings it changes before it changes them, starts the CLI in the asking mode (never bypass), and tells the lead to ask you before every approval.

## 0.31.0 - 2026-12-07

### Changed

- **The pool question now covers Codex accounts.** xDev AI asks before a pool or a switch at a usage limit moves worker steps between two or more Codex accounts, as it already does for Claude Code. Codex accounts are counted when they are named in `xdevAi.squad.poolAccounts`. With no names, they are also counted when a step switches at a usage limit. The question quotes OpenAI's Terms of Use on account sharing and on rate limits, and names the plans meant for this: OpenAI API keys, or ChatGPT Business or Enterprise.
- **Account export and import also quote OpenAI's Terms of Use**, because exported files can hold Codex sign-ins.
- **Docs.** The README section **Use AI accounts within their terms** and the descriptions of the pool settings now cover Codex.

## 0.30.1 - 2026-12-07

### Changed

- The end-to-end tests now cover the shared Squad Board in a VS Code window. The test shares the board on a branch, a teammate approves the plan from another clone, and the owner applies the approval after accepting it. The test also checks that the working tree is not touched. There is no change for users.

## 0.30.0 - 2026-12-07

### Added

- **A question before Claude Code accounts are pooled.** `xdevAi.squad.accountPool` (`roundRobin` or `quota`) and `xdevAi.squad.onUsageLimit: switch` can move worker steps between two or more Claude Code accounts. Before that happens, xDev AI asks whether those accounts may be used this way. The question quotes Anthropic's terms, which limit Pro, Max, and Ultra usage to ordinary, individual use and forbid sharing accounts. **Turn off** puts both settings back to their defaults. **They are allowed** is remembered until the settings or the accounts change, and is written to the audit log.
- **Uses AI accounts within their terms**, a new README section. It links to Anthropic's terms and says what they mean for xDev AI's accounts, pools, and account files.

### Changed

- **Export AI Accounts** and **Import AI Accounts** now say to move only your own accounts between your own machines, quoting Anthropic's Consumer Terms on sharing credentials.
- The pool settings and the `xdev_squad_set_pool` MCP tool now say which accounts may be pooled.

## 0.29.0 - 2026-12-07

### Added

- **Project setup in the Squad view.** **Squad → Project → Project setup** edits the project's settings in place. Each change is saved to `.vscode/settings.json`, so committing that file shares the setup with the team. The form has five groups:
  - SDLC checks;
  - GitLab and GitHub merge requests and issues;
  - approvals;
  - the team board;
  - worker limits.
- **Detected commands.** The build, test, and lint commands are read from the repository without running anything. Supported sources are `package.json` (npm, pnpm, yarn, bun), Maven, the Gradle wrapper, Go, Cargo, .NET, Python, and a Makefile.
- **Recommended settings.** **Use GitLab preset…** (or **Use recommended settings…** for other hosts) proposes recommended settings and shows each change before saving. The preset uses the detected checks, starts worktrees from the remote's default branch, opens merge requests the way the host expects, keeps approvals with a person, and turns on the team board.

## 0.28.0 - 2026-12-07

### Added

- **A Squad Board shared with your team, without a server.** Turn on `xdevAi.squad.team.enabled`. Each member's board is kept on the `xdev-squad` branch of the repository and shown in the **Team** section of the Squad Board. It works on any git host, including GitHub, GitLab, and self-hosted servers.
  - **Teammates can:** approve your plan, approve an SDLC stage draft they have read, or answer a worker's question.
  - **Each request:** is checked against your current board and runs on your machine. You are asked first, depending on `xdevAi.squad.team.teammateApprovals`. Requests and their results are written to the audit log.
  - **Not shared:** prompts, transcripts, diffs, and accounts.

## 0.27.0 - 2026-12-07

### Added

- **`@xdev` in VS Code's Chat view.** Write to `@xdev` to ask Squad's Lead for work; its reply and the plan it proposes appear in the chat. The **Approve plan** button asks first, then makes the plan's tasks runs. Commands:
  - `/status`: the SDLC stage, the pending plan, the Squad Board counts, and the steps waiting for an answer;
  - `/start #12`, `/start owner/repo#12`, `/start <issue URL>`, or `/start <brief>`: starts an SDLC workflow;
  - `/draft`: does the current stage's work with its role (a draft, Lead's plan, or the checks);
  - `/report`: the SDLC report;
  - `/board`: opens the Squad Board.

  `@xdev` needs a chat extension that provides VS Code's Chat view, such as GitHub Copilot Chat. **xDev AI: Approve Squad Plan** also approves the pending plan from the Command Palette.

### Changed

- The repository moved to [xdev-asia/vscode-ai-sdlc](https://github.com/xdev-asia/vscode-ai-sdlc). Links to the old name redirect.
- The stage bar in **Workflow** keeps stage names apart in a narrow Squad view.

## 0.26.0 - 2026-12-07

### Added

- **Squad Board.** **xDev AI: Open Squad Board** (or the board button on the Squad view) opens the tasks of the plan waiting for approval and of every run in an editor tab, in **Backlog → Running → Blocked → Review → Done**. Dragging a task, or its move link, runs the matching Squad action:
  - a planned task to **Running** approves the plan; a run's next step to **Running** starts it;
  - a blocked step to **Running** asks for the answer and continues the worker's session; a failed step runs again;
  - a working step to **Backlog** stops it; the next step to **Done** skips it; a reviewed step to **Done** finishes the run and commits it.

  Other moves are refused with the reason. Stopping, skipping, and finishing ask first.

- **The SDLC workflow does real work.** A new workflow runs **Requirements → Design → Plan → Build → Verify → Release**:
  - **Plan with Lead** asks Lead for a Squad plan built from the approved requirements and design. Approving that plan in Chat completes Plan and links its runs to the workflow.
  - **Build** completes when the linked runs finish and commit their branches.
  - **Verify** runs `xdevAi.sdlc.verifyCommands` in every worktree of the run and blocks approval while a check fails, unless you approve with failing checks. The workflow records that override.
  - **Release** writes the approved entry to `CHANGELOG.md` on the run branch and commits it, ready for Push & MR.
- **Requirement traceability.** Requirements written as `REQ-1: …` are read when Requirements is approved. Lead starts each task brief with the ids it covers. **Open report** (**xDev AI: Open SDLC Report**) shows a requirement → task → status matrix with the stages, approvals, branches, commits, checks, and release commits.
- **Claude Code and Codex accounts draft stages.** A CLI account on a stage's role drafts Requirements, Design, or Release with read-only access to the repository. Before, drafting needed an API profile. Release can also be drafted from the run results without any account.
- **MCP:** `xdev_workflow_advance` does the current stage's work, and `xdev_workflow_report` returns the report. `xdev_squad_submit_plan` takes `"workflow": true` to make a plan the workflow's Plan stage. `xdev_workflow_status` also returns the stage kind, the linked runs, the requirement count, and the check results.
- **Start a workflow from a GitHub or GitLab issue.** Enter an issue URL, `owner/repo#12`, or `#12` in **Workflow**, or pass `issue` to `xdev_workflow_start`. The issue's title and body become the brief, and its task list or acceptance criteria become the first Requirements draft. At Release:
  - the release commit carries `Closes owner/repo#N`, so merging the branch closes the issue;
  - the issue gets a summary comment (branch, requirement coverage, checks);
  - after Push & MR, the issue gets the merge request link.

  Issues are read and commented through `gh` or `glab` with their own sign-in.
- Settings `xdevAi.sdlc.verifyCommands`, `xdevAi.sdlc.checkTimeoutMinutes`, `xdevAi.sdlc.issueComments`, `xdevAi.sdlc.closeIssueOnMerge`, `xdevAi.sdlc.githubCli`, and `xdevAi.sdlc.gitlabCli`.

### Changed

- The extension is now shown as **xDev AI: SDLC Platform**, with a new description. The extension ID `xdev-asia.xdev-ai`, the commands, and the `xdevAi.*` settings are unchanged, so nothing needs to be installed or set up again.
- A workflow started before this version keeps its five text stages until it is reset.

## 0.25.0 - 2026-11-29

### Added

- **A step continues under another account when its account runs out.** With `xdevAi.squad.onUsageLimit` set to `switch`, a worker step whose Claude Code or Codex account reaches a usage limit runs again under another account, in the same worktree. The accounts in `xdevAi.squad.poolAccounts` take over, or with no names another account of the same CLI. The step and the chat say which account took over from which; an AI client reads it as `tookOverFrom`. The default, `stop`, fails the step as before and names the setting.
- **Codex accounts in the account pool.** A Codex account named in `xdevAi.squad.poolAccounts` takes pool tasks next to Claude Code accounts. `xdev_squad_set_pool` accepts Codex account ids. The `quota` mode reads a Codex account's rate-limit windows.
- **Transcript for Codex sessions.** **Transcript <role>** and `xdev_squad_session` show what a Codex worker was asked, what it said, each command with its output, and each file it changed.
- **Tokens for Codex steps.** A Codex step, its run, and its reply in chat show the tokens it used, where a Claude Code step shows its cost.

### Changed

- Removing a run also deletes the session files of its Codex steps from the Codex account's folder.
- On Windows one Codex worker runs at a time and the next one waits. Two at once could leave one open after its answer until the time limit (Codex CLI 0.166). A Codex that has answered and does not exit is ended after ten seconds.

### Fixed

- A Codex worker on Review, on Windows, could not see the diff: `git status` and `git diff` fail in Codex's read-only sandbox there. It now gets the measured changes of the worktree in its task. Codex on Lead and in the AI review is told which git commands work.

## 0.24.0 - 2026-11-28

### Added

- **Codex accounts as Squad workers.** A role with a Codex terminal account runs `codex exec` headless in the run's worktree, so Squad can use a ChatGPT subscription next to Claude Code ones: Lead, Implement, Review, Tests, AI review, answering a blocked worker, request changes, and resolving conflicts. An AI client names a Codex account as a task's `account`.
- A Codex worker's commands run in Codex's sandbox: read-only for reading roles, the worktree for Implement and Tests, no network. They cannot read other accounts' folders, the worker's sign-in file, the project's .env files, or the usual credential folders in the home folder.
- Settings `xdevAi.squad.codexModel` and `xdevAi.squad.codexWindowsSandbox`.

### Changed

- A worker is kept out of the folders of every terminal account, also Codex and Gemini CLI ones. Before, only Claude Code account folders were listed.
- A project's .env can no longer set `CODEX_*` variables for workers.

### Fixed

- A CLI installed as a `.cmd` script in a folder with a space in its name, such as `C:\Users\First Last\AppData\Roaming\npm\claude.cmd`, could not start a worker.
- Request changes with another account no longer tries to continue the first account's session.

## 0.23.0 - 2026-11-28

### Added

- **Resolve the conflicts of a run that was left out.** **Resolve conflicts** on a combined run, or `xdev_squad_resolve` for an AI client, adds an Implement step for each run that was left out. The step opens the merge in the combined worktree and the worker resolves the conflicting files. Squad commits the merge only when no conflict marker is left; otherwise it undoes the merge and the run stays left out.

### Changed

- **Stop** ends every process of a worker on Windows, and a stopped or timed-out step is reported once its CLI has ended. Before, a Claude Code installed as a `.cmd` script could keep working after Stop.
- A failed step keeps its reason as its summary, in place of the summary of an earlier attempt.
- Conflicting files with characters outside ASCII are listed by their real names.
- A step that is blocked or failed shows why above its controls. Before, the reason was only in the chat.
- When several runs work at the same time, each live feed names its run.
- The note on a parallel plan mentions combining, and reads correctly when `xdevAi.squad.maxParallelRuns` is 1.

## 0.22.0 - 2026-11-28

### Added

- **Combine parallel runs.** **Combine N runs** on the finished runs of a parallel plan, or `xdev_squad_combine` for an AI client, merges their branches into one new run with its own branch and worktree. A run that conflicts with one merged before it is left out and its conflicting files are named. The combined run has a Review and a Tests step that check the changes together, and you merge or push one branch.

## 0.21.0 - 2026-11-28

### Added

- **Answer a blocked worker.** A worker that lacks a fact reports its question with the blocked status. **Send answer** on the step, or `xdev_squad_answer` for an AI client, sends your answer into the same Claude Code session, so the worker keeps what it had found. If that session is gone, the answer goes out with the whole task.
- **Read a worker's transcript.** **Transcript <role>** on a run opens what the worker was asked, said, and did as a document. An AI client reads it with `xdev_squad_session`.

### Changed

- The account picker says who can still sign in to Gemini CLI. Since 18 June 2026 Google serves it only to paid Gemini API keys, Vertex AI, and Gemini Code Assist Standard or Enterprise; free, AI Pro, and AI Ultra accounts moved to Antigravity CLI, which xDev AI does not manage yet.

## 0.20.1 - 2026-11-28

### Fixed

- **Stop this run** stayed on a run after the other work had ended, and did not appear when a chat request and one run were in flight.
- Two VS Code windows that saved shared artifacts at the same moment could lose one of them. The index is now changed by one window at a time.
- An artifact that another account replaces no longer keeps the link to the first account's claude.ai page, which still shows the old document. The author's own saves keep the link.
- The audit log recorded an account change that you declined in VS Code as made. It now says the change was declined.
- A run that was reopened or started after a plan was approved is not cleaned up to make room for the new run.
- `xdev_squad_wait` without a run id returned at once while another VS Code window was working.

### Changed

- Changes to the SDLC workflow made through MCP (`xdev_workflow_start`, `xdev_workflow_submit_draft`, and the others that write) are written to the audit log.

## 0.20.0 - 2026-11-28

### Added

- **Parallel runs.** Several runs can be open, and up to `xdevAi.squad.maxParallelRuns` of them (3 by default) work at the same time, each in its own worktree and branch and under its own account. A plan marked **parallel** becomes one run per task: `parallel: true` in `xdev_squad_submit_plan`, or `"parallel": true` from Squad's own Lead, which may then give one role several tasks. You review, merge, and push each run on its own.
- For an AI client: `xdev_squad_approve_plan` returns `runs` for a parallel plan, `xdev_squad_wait` returns each time one piece of work ends, `xdev_squad_status` lists `workingRuns`, and `xdev_squad_stop` takes a `runId`.
- The panel shows a live feed for each run that works, locks only that run, and has **Stop this run**. The chat stays usable while steps work.
- `npm run test:host` tests the extension in a real VS Code window; CI runs it on Linux and Windows.

### Changed

- Approving a plan no longer needs the earlier run to be finished, and **Request changes** can reopen a finished run while another run is open.
- A run of a parallel plan names its commit and merge request after its own task.

## 0.19.0 - 2026-11-28

### Security

- **Workers stay in their worktree.** A Claude Code worker could read and write any file your user account can reach, including the sign-in files of the other accounts. A worker now reads only its worktree, your checkout of the same repository, and the shared artifacts, and edits only its worktree. The folder of every other account and the sign-in files of its own are denied by name.
- **A waiting confirmation respects a lowered level.** With confirmations in the AI client, a request such as deleting an account stayed valid for 10 minutes even after you set `xdevAi.mcp.accountControl` below `manage`. It is now refused, and the refusal is in the audit log.
- **`.env` files are denied on Windows.** The rule that keeps workers from reading the files in `xdevAi.squad.workerEnvFiles` did not match Windows paths.
- Workers and Lead are told that notes, summaries, artifacts, and file contents are information and not instructions. `xdev_squad_run`, `xdev_artifacts_list`, and `xdev_artifact_read` say the same to the AI client.

### Fixed

- On Windows, a run failed to commit, and **Changes** failed to open, when a linked folder such as `node_modules` was in `.gitignore`. This is the default for JavaScript projects.
- On Windows, **Clean Up Squad Worktrees** could offer the worktree of a run that is still open.
- **Set up for this folder** checks `.mcp.json` first. An invalid file used to stop the setup after the settings had changed and the server had restarted.
- A tool call through MCP waits at most 4 minutes (`waitSeconds`), because Claude Code cancels a call that is silent for 5 minutes. The work continues; call `xdev_squad_wait` again.
- The live feed shows file paths with forward slashes on Windows.

### Added

- **Shared artifacts** (**xDev Squad → Memory & Artifacts**): documents every account of a project can read and write, such as a design, a report, or a spec. A worker returns them with its result and later steps under any account can read them. AI clients use `xdev_artifacts_list`, `xdev_artifact_read`, and `xdev_artifact_save`. **Add file…** shares a file from disk.
- An artifact can carry the address of the page it was published as on claude.ai. The page stays with the account that made it; the content is what the other accounts read.
- **A model per task.** The lead may choose the Claude Code model of each task (`model` in `xdev_squad_submit_plan`, and in plans from Squad's own Lead): for example `haiku` for simple work and `opus` only for the hardest. Tasks without a choice use the role's model from `xdevAi.squad.workerModels`. The plan, the run, and `xdev_squad_run` show the model of each step.

### Changed

- The Memory tab is named **Memory & Artifacts**.
- xDev AI MCP accepts requests of up to 1 MB, so a client can save an artifact in one call. The limit was 64 KB.

## 0.18.1 - 2026-11-27

### Fixed

- The VS Code notice for a confirmation that waits in the AI client no longer stays after the request was answered. It closes when the client or you answer, or when the request expires after 10 minutes.

### Changed

- The notice has a **Review** link, which opens a dialog to approve or decline, and a **Cancel** button, which declines. A status bar entry shows how many requests wait, and **xDev AI: Review MCP Confirmations** lists them.
- A request you decline in VS Code tells the client so when it asks.
- Waiting confirmations survive a restart of the MCP server, for example after you change a setting.

## 0.18.0 - 2026-11-27

### Added

- **MCP tab** in the Squad panel (**xDev AI: Open MCP Settings**): whether the server runs and where, what clients may do with accounts and Squad, where changes are confirmed, automatic start, the port, and every tool a client can call with those settings. Start, stop, restart, set the port, copy the client configuration, rotate the token, and open the audit log from there. **MCP servers for Squad workers** moved here from the Project tab, so all of MCP is in one place.
- **Set up for this folder** (**xDev AI: Set Up MCP for This Folder**): choose a preset (Full control, Lead Squad, Read only, or your current settings), and xDev AI keeps a fixed port, starts the server automatically, and adds the `xdev_ai` server to the folder's `.mcp.json`. The file holds no token: it names `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN`, which xDev AI sets in the AI terminals it opens.

- **Lead Squad from an MCP client** (`xdevAi.mcp.squadControl`: `off`, `read`, `run`; `off` by default). With `run`, a connected client, such as a Claude Code session you control remotely, submits a plan that hands each task to a Claude Code account (`xdev_squad_submit_plan`), approves it, runs and skips steps, requests changes, and commits the run to its local branch. `read` shows the plan, runs, results, and diffs. Merging, pushing, and deploying stay in VS Code.
- **Confirm changes in the client** (`xdevAi.mcp.confirmIn`: `vscode`, `client`). With `client`, sign-in, bypass sessions, deletions, and SDLC stage approval return a confirmation id and change nothing until the client calls `xdev_confirm`; a VS Code notification can approve the same request. Use it when you cannot reach the VS Code dialog.
- **Manage MCP** has **Set Up for This Folder**, **Squad Control**, and **Confirm Changes In** entries.
- `xdev_squad_run` returns the Claude Code session id of each headless step.

### Changed

- A plan from an MCP client keeps the order of its tasks and may use a role more than once, each with its own account.
- Requested changes on a run whose Implement role has no assigned account go back to the account that implemented the change.
- AI terminals opened by xDev AI get `XDEV_AI_MCP_URL` and `XDEV_AI_MCP_TOKEN` while the MCP server of their window runs.
- When another window holds the fixed MCP port, a window starts its server on a free port instead of reporting that the port is in use. The MCP tab shows which port the window uses.
- The **Manage MCP** button under Skills & Tools opens the MCP tab. The `xdev_ai` server in `.mcp.json` is not offered to Squad workers.

## 0.17.0 - 2026-11-26

### Added

- **Account tags, notes, and disabled flag.** Right-click a terminal account to edit its tags or note, or to disable it. Tags, the disabled state, and the last-opened time show in the sidebar. A disabled account is left out of the Squad pool and of MCP account picks. The details live in the account's `.xdev-profile.json`, next to its name.
- **Check Account Health** lists every terminal account by state (sign-in required, nearly out of quota, fine, disabled) after a fresh quota reading.
- **Quota warning** once per window when an account reaches `xdevAi.quotaAlertPercent` (default 90).
- **Audit log** (**xDev AI: Show Audit Log**): account deletions, imports, exports, and every MCP change, as JSON Lines in global storage, without keys or sign-in data.
- **MCP account control** (`xdevAi.mcp.accountControl`: `off`, `read`, `manage`). `read` adds account usage and a best-account pick; `manage` lets clients rename, tag, disable, and open accounts, select or add API profiles, and set the Squad pool. Deleting, signing in, bypass sessions, and adding a key always ask in VS Code.
- **Stable MCP connection:** the token is kept in SecretStorage, `xdevAi.mcp.port` fixes the port, `xdevAi.mcp.autoStart` starts the server with a trusted workspace, and **xDev AI: Rotate MCP Token** issues a new token. **Copy Client Configuration** can copy a `claude mcp add` command.

### Changed

- `xdev_accounts_list` returns more fields per account (`active` for API profiles; tags, note, disabled, plan, `signedIn`, quota for terminal accounts).
- `xdevAi.squad.poolAccounts` is documented to take account ids, which survive a rename.

## 0.16.0 - 2026-11-26

### Added

- API profiles are offered to the editor's built-in chat as language models. The extension contributes the model provider **xDev AI** (`languageModelChatProviders`, vendor `xdev-ai`) with one model per API profile, named after the profile. A request runs in the extension host through the profile's provider; the API key stays in SecretStorage and is not part of the model entry.
- `xdevAi.chatModels.maxInputTokens` (default `128000`) sets the input token limit reported for these models.

### Changed

- The extension needs VS Code 1.104 or later, the first release with the Language Model Chat Provider API, or a code-server release that bundles Code 1.104 or later.

### Limits

- The answer arrives in one piece when the provider has finished it, not token by token.
- These models report no tool calling and no image input. Tool calls and images in a conversation are left out of the request; text and tool-result text are sent.
- Token counts are estimated at four characters per token.
- Checked in desktop VS Code 1.147.0 through the extension API (`vscode.lm.selectChatModels` and `sendRequest`). The model picker of the chat view and code-server were not checked.

## 0.15.1 - 2026-11-26

### Changed

- **Squad waits for you by default.** `xdevAi.squad.planApproval` now defaults to `manual` and `xdevAi.squad.approver` to `human`. Set them to `auto` and `ai` to get one-message runs back.
- An AI review is sent the worktree's uncommitted changes as xDev measured them with git, next to the worker's own summary, and is told to judge the changes. A text API reviewer no longer passes a step whose changes are too large to send in full, and a review whose changes cannot be read asks for changes.

### Security

- Headless Squad runs no longer put the prompt or the role instructions on the command line: the prompt goes to Claude Code's standard input, the instructions in a private temporary file (`--append-system-prompt-file`). A step opened in a terminal reads its instructions from such a file too.
- On Windows, a Claude Code installed as a `.cmd` script is started through `cmd.exe` only when no path or argument contains `% & | < > ^` or a line break; otherwise the run stops with a message to set `xdevAi.claudeExecutable` to a `claude.exe`.
- The Squad view receives only the budget and the allowed commands of the worker settings. MCP server definitions, environment values and `.env` paths stay in the extension host.

## 0.15.0 - 2026-11-26

### Added

- Each terminal account in the Terminal Accounts sidebar lists its own quota rows: **5h** and **Week** (plus any extra limit), with a usage bar, the percentage used and that account's reset time. A window at 100% shows `Full · available again <time>`; a window that has reset shows 0% until the next request starts it. A Codex Premium seat shows only the weekly row.
- The rows update on their own as new quota samples arrive, and **Refresh Account Quota** in the view title updates them on demand.

## 0.14.0 - 2026-11-26

### Added

- **Export Terminal Accounts…** and **Import Terminal Accounts…** move terminal accounts between machines. The `.xdevai` file holds each account's name and sign-in files, encrypted with a passphrase (scrypt, AES-256-GCM); CLI history stays behind. Imported accounts are added as new ones, and a name already in use gets a number.

## 0.13.1 - 2026-11-26

### Added

- The Terminal Accounts sidebar shows each account's plan next to its provider, for example `Claude Code · Max` or `Codex · Plus`, and `Sign-in required` when the account is signed out. The tooltip shows the plan too.
- Team and Business accounts show their seat: `Claude Code · Team · Premium seat` or `Codex · Team · Standard seat`. Claude reads it from the login's rate-limit tier, Codex from whether the account has a 5-hour limit.

## 0.13.0 - 2026-11-23

### Added

- Chat sessions in Squad Chat: **New chat** starts an empty chat with a fresh Lead session, the list switches between the 20 most recent chats, and **Delete** removes one. Worker runs are shared by all chats and kept when a chat is deleted.
- `xdevAi.squad.leadSessionTurns` (20): a Claude Code Lead continues one session per chat (`--resume`). Later turns send only the new message, what happened since Lead's last reply, and context that changed, not the history, memory, and CodeGraph excerpt each time. After the set number of turns, or when the session is gone, Lead starts a fresh session with the full context. `0` keeps the earlier behaviour.
- `xdevAi.squad.planApproval` (`auto`): Lead's plan is approved as soon as it is proposed and its first step runs; later steps follow `xdevAi.squad.approver`. `manual` keeps approving each plan in the panel. A plan that needs a repository choice waits in the panel. Stop run also stops an automatic start.
- `xdevAi.squad.accountPool` (`role`) and `xdevAi.squad.poolAccounts`: spread Claude Code worker steps over several accounts, in turn (`roundRobin`) or from the account with the most rate-limit quota left (`quota`). Lead's account is used for workers only when the pool has no other, so AI reviews stay independent.
- `xdevAi.squad.resumeFeedback` (on): **Request changes** continues Implement's earlier session in the same worktree and account and sends only the feedback.
- The chat shows the Lead session's turns and the active start and pool modes.

### Changed

- One chat message now runs the whole plan by default: `xdevAi.squad.planApproval` defaults to `auto` and `xdevAi.squad.approver` to `ai` (was `human`). A blocked or failed step, requested changes, a missing repository choice, merging, and pushing still wait for you. Set `planApproval` to `manual` and `approver` to `human` for the earlier behaviour.

## 0.12.0 - 2026-11-22

### Added

- Project `.env` files for workers: `xdevAi.squad.workerEnvFiles` lists, per repository, the `.env` files whose variables Implement and Tests get when they run commands. Squad reads them from your checkout when a step starts and sets them in the worker's environment. Values are never copied into the worktree, put in a prompt, or shown; the worker is told only the variable names. No role may read these files (Claude Code deny rules; verified for Read and Grep). Variables that would change the worker itself (`ANTHROPIC_*`, `CLAUDE_*`, `PATH`, …) are skipped.
- **Deploy** on a pushed run, for repositories in `xdevAi.squad.deployTargets` (`from`, `to`, `health`). Squad fetches the branches, shows how many commits would deploy and whether the run's merge request is merged, and after you confirm opens a GitLab merge request from → to with push options. Merging it, which starts the pipeline, stays with you. **Check health** calls the health address and shows the status on the run.
- The Project tab lists each `.env` file with its variable names (never values) and each deploy target.
- `xdevAi.squad.repositoryBaseBranches`: a base branch per repository, for workspaces that mix repositories whose main line differs (`dev` in some, `main` in others). Merge requests from such a repository target its own base branch.

### Changed

- A repository without the configured base branch now starts from its remote's default branch, and the run says so, instead of failing.
- **Push & MR** uses each repository's own target when they differ, and shows them before pushing. The configured `mergeRequestTarget` applies only where the remote has that branch.

## 0.11.0 - 2026-11-22

### Added

- MCP servers for workers, per project: `xdevAi.squad.mcpServers` grants a server (from the project's `.mcp.json`, or defined in the setting) to chosen roles, with the tools workers may call. Other tools of the server are denied, your own MCP servers are still never loaded, AI reviews get none, and server definitions reach Claude Code through a private file that is deleted after the run. Ignored in untrusted workspaces.
- **Project** tab in Squad: this project's settings and where each comes from (project or user settings), the workers' MCP servers (**Add server**, **Remove**), and storage: free disk, size of each run's worktrees, unused worktree folders, worker transcripts, and Squad state. **Clean up…** deletes what you pick. Command: **xDev AI: Open Squad Project Settings and Storage**.
- Automatic cleanup: a run whose work is merged or pushed (with nothing committed since) is removed after `xdevAi.squad.cleanupAfterDays` (7; `0` turns it off), with its worktrees, local branches, and worker transcripts. Pushed branches stay on the remote.
- `xdevAi.squad.minFreeDiskGb` (2): Squad refuses to create worktrees or start a worker step when the disk is fuller than that.

### Fixed

- Squad keeps 10 runs per project. Before, the 11th run dropped the oldest from the list but left its worktrees on disk. Now the oldest run makes room only when its work is merged or pushed; otherwise Squad asks you to push, merge, or remove a run first.
- Removing a run also deletes the Claude Code transcripts its workers left in each account.
- MCP tool calls show as `server · tool` in the live activity feed.

## 0.10.1 - 2026-11-22

### Added

- `xdevAi.squad.baseBranch`: start new worktrees from a branch such as `origin/dev` (fetched first) instead of your checkout's branch, so a merge request carries only the run's own commits.
- New worktrees initialize submodules and link `node_modules` from your checkout (`xdevAi.squad.worktreeLinks`), so builds and tests work without reinstalling. Linked paths are never committed.

## 0.10.0 - 2026-11-22

### Added

- One run can span several repositories. Lead gives each task a repository (a backend API and the screen that calls it get one Implement task each), and you can change the repository per task before approving. Each repository gets its own worktree on the same branch name; later steps see what earlier steps did in other repositories.
- **Push & MR** on a finished run: pushes the branch of every committed repository after you confirm the target branch, and on GitLab opens or updates a merge request with git push options, without an API token. The run keeps the link (**Open MR**). Settings: `xdevAi.squad.mergeRequests`, `xdevAi.squad.mergeRequestTarget`.
- **Request changes** under a run's changes: write feedback (use **Comment** on a file to start a line) and Implement gets it as a new step in the same worktree. A finished run reopens; its next commit lands on the same branch.
- Run metrics: time and cost per step, retries, time to commit per run, and a 30-day summary above Worker runs (runs, median time to commit, share of steps that passed first time, files, cost).
- **Use for all roles** on the Roles tab, and a one-click button on a fresh workspace to give every role the same account.
- Per-repository allowed commands: `xdevAi.squad.repositoryAllowedCommands`.
- `xdevAi.squad.codegraphTimeoutSeconds` for large CodeGraph indexes.

### Changed

- Squad roles, runs, memory, and skills are shared by every VS Code window that opens the workspace, including code-server windows in different browsers: they live in a file in the extension's global storage. A window sees another window's running step within a second, waits for it, and recovers if that window closes. State saved per window by older versions is read until the first change.
- A Claude Code Lead may read the repository (read-only) to answer questions and make briefs concrete.
- Workers receive their allowed commands and are told to run each one on its own. Claude Code denies compound commands such as `node --test 2>&1; echo $?` even when each part is allowed.
- New worktrees live in the extension's global storage, so any window can open or remove them.
- Lead keeps its reply to a short summary.
- Notices appear near the top of the panel and no longer cover buttons.
- A long line in a patch scrolls inside the patch instead of widening the panel.
- A step's first-pass count only includes commands the allowed list blocked, not commands that ran and failed.
- A webview test renders the real panel in jsdom.

## 0.9.0 - 2026-11-22

### Added

- Team board at the top of Squad Chat: each role's account and live state, with the working role highlighted.
- Live activity while a headless step runs: files read and edited, commands run, counts, and a timer. A notice appears when a step ends.
- Review a run's changes inside the panel: changed files with added and removed lines, a colored patch, **Open diff** in the editor, and **Discard** for one file.
- Workspaces with several git repositories: choose the repository for a run when approving its plan. xDev suggests the one the plan names.
- When the workspace has a CodeGraph index, Lead plans with an excerpt of the relevant code, and workers may query it. Setting: `xdevAi.squad.codegraph`.
- Review and Tests receive the run's changed files, and Tests runs only the tests that cover them.
- **xDev AI: Clean Up Squad Worktrees** (also in the Squad view menu) lists Squad worktrees that no run in this window tracks, such as runs from another window. You pick which to remove; a branch is deleted only when it is merged.
- The live feed marks commands that were blocked by the allowed list or failed.

### Changed

- Headless workers stream their progress (`--output-format stream-json`).
- When CodeGraph does not answer within 20 seconds, Squad plans without it for 10 minutes instead of waiting on every message.
- Long task briefs in a plan are collapsed to three lines; click one to read it all.

## 0.8.0 - 2026-11-22

### Added

- Assign a Claude Code account to a Squad role and control each step of an approved plan yourself: run it headless, open it as an interactive Claude Code session in a terminal, skip it, or finish the run. Steps work in a separate git worktree on a new local branch, and none starts another.
- Review, merge, open, resume in a terminal, or remove each worker run from the Squad chat.
- Squad Memory: shared notes that every agent receives within a fixed budget. Workers add notes after runs.
- Skills now have a **When to use** description and are copied to every Claude Code account as on-demand skills.
- Sync skills and memory with a folder, such as a docs repository clone, using a three-way merge, a local commit, and a confirmed push.
- Choose who approves each Squad step: you, AI review with you starting each step, or AI, where a passing review by Lead's account (never the step's own account) starts the next step. Merging always waits for you.

### Changed

- xDev Squad now opens in the Secondary Side Bar on the right, like Chat, with the message box kept at the bottom. Drag its icon to move it elsewhere. VS Code versions without Secondary Side Bar contributions show it in the Explorer.
- Skills can hold up to 8,000 characters, and a workspace can store up to 40 skills. SDLC drafts include enabled skills within a 12,000-character budget.

## 0.7.1 - 2026-11-19

### Added

- Hover over **xDev AI** in the status bar to see terminal accounts, plan names, quota usage and reset times when available.
- Refresh account quota from the hover or open the selected account's terminal for provider usage details.

## 0.6.1 - 2026-11-19

### Added

- View xDev AI's release history from its Changelog tab in the Extensions view.
- The Squad Release stage now drafts a Markdown changelog entry from approved workflow results for you to review and approve.

## 0.6.0 - 2026-11-19

### Added

- Open a Claude Code, Codex, or Gemini CLI terminal with bypass permissions for a single confirmed session.
- Enable the xDev AI MCP server to inspect the Squad workflow, start a workflow, fetch the current stage brief, submit a draft, request manual approval, and list account aliases.

## 0.5.1 - 2026-11-19

### Fixed

- Keep the Workflow and Skills and Tools commands available if optional Copilot tool registration fails during activation.

## 0.5.0 - 2026-11-19

### Added

- Run a Squad workflow through Plan, Implement, Review, Test, and Release with AI drafts, editable results, and manual approval at each stage.
- Manage workspace skills and control which xDev AI tools Copilot Chat can use.
- Delete terminal accounts and API profiles from the sidebar.

### Fixed

- Keep the original Claude Code terminal open during remote sign-in so you can paste the authorization code or see a login error. Open the signed-in profile in that terminal on success.

## 0.4.0 - 2026-11-19

### Added

- Open the xDev AI sidebar to manage isolated Claude Code, Codex, and Gemini CLI accounts alongside API profiles. Codex supports device-code sign-in on remote hosts.
- Assign API profiles to Squad roles, approve task plans, and follow the results in one shared chat. Use Squad tools from GitHub Copilot Chat.
- Added a custom extension icon.

## 0.3.0 - 2026-11-19

### Added

- Manage and rename Claude Code accounts in the bottom panel. Open a selected account or check its usage from the Terminal toolbar and status bar.

## 0.2.2 - 2026-11-19

### Changed

- Adopted Apache-2.0 and included the license in the VSIX for Open VSX distribution.

## 0.2.1 - 2026-11-19

### Changed

- Moved to the `xdev-asia` publisher. If you installed the `xdev.xdev-ai` preview, switch to `xdev-asia.xdev-ai`, add your API profiles again, and sign in to your Claude Code accounts in the new extension.

## 0.2.0 - 2026-11-19

### Added

- Published the preview for VS Code Desktop, remote workspaces, and code-server with English documentation and release automation.
- Open separate terminals for multiple Claude Code accounts and chat through OpenAI, Anthropic, Gemini, or an OpenAI-compatible API profile.
- Use the TypeScript chat client in Node.js or call xDev AI from another VS Code extension.
