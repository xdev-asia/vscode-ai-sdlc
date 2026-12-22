# The agreement to a project's own commands, on the daemon's page: the code plan

Status: settled on 2026-12-23 with the recommended option of each choice, as the reviewer allowed on 2026-12-22 ("tôi cho bạn tự chốt theo phương án đề xuất và ghi rõ từng lựa chọn"). Branch: `feat/page-command-agreement`, from `feat/w1-squad-in-daemon`.

Source of truth: `docs/specs/2026-12-10-command-agreement-design.md` (what needs an agreement, and what is kept) and `docs/specs/2026-12-18-standalone-phase-2-plan.md`, part 13 (the limit this removes). Nothing of what needs an agreement changes.

## Goal

A project whose `.vscode/settings.json` or `.code-workspace` file names check, worktree set-up or service commands can be worked on from the page: the page asks for the agreement, keeps it on this computer, and Verify and the steps then run. Today every such command reads as not agreed to, and nothing on the page can change that.

## Not in this plan

- Sharing the agreements between VS Code and the daemon. VS Code keeps them in its own workspace state, the daemon in `state/<project>.json`; the same commands are asked once in each.
- The rest of phase 3 of the design (Notion, Spec Kit, Overview, the audit page).

## What the code says

1. `command-agreement-command.ts` uses `vscode` only for dialogs, trust, folders, the workspace file, events, and two commands. All but the two commands are on `Host` already.
2. A notice with a button that is asked with no page open waits in `ShellUi` and is shown to the first page that opens (`src/daemon/shell-ui.ts`). So the warning at the start of a project needs nothing new.
3. `DaemonSettings` raises an event only for a setting written through it. A file changed by a pull is read at the next use and says nothing by itself.
4. `list()` of the agreement asks git for the repositories on each call. The view's state is built often, so it must not call it.

## Choices

| # | Choice | Taken | Turned down |
| --- | --- | --- | --- |
| 1 | Where the logic goes | A new `src/command-agreement-ask.ts` over `Host`; `command-agreement-command.ts` keeps the two VS Code commands and stays on the allowlist for good | A second copy for the daemon: two places to keep right for a security question |
| 2 | How a person gets to the questions | A section "Commands of this project" on the Project tab of Squad, in VS Code too, with one button that asks and one that withdraws; and the warning notice with its button | A page of its own in the shell: one more place, with the same dialogs behind it |
| 3 | The name of the button | The name of the VS Code command, "Review Workspace Commands", since the refusals of a step and of the checks name it | Other sentences per host: about ten sentences would take a host name for one word |
| 4 | A file changed by a pull | Looked at again when a page shows Squad or the Board, and at each use as today | Watching the files: a step refuses changed commands without it |
| 5 | Characters that hide or reorder text in a command | Shown as `\u{202e}` in the question, on every host. The stored terms keep the text as it is | Refusing such a command: it may be wanted, and the person can read it now |

## Steps

Each step starts with its test. `npm test` after each; workers do not commit.

1. **The logic over `Host`.** `test/command-agreement-command.test.cjs` stays as it is and must pass: it is the proof that VS Code does the same. Move `sourceFile`, `workspaceRepos`, `repositories`, `listRepositories`, `found`, `listsFromWorkspace`, `everything`, `running` and the body of `registerCommandAgreement` to `createCommandAgreement(host, squad, audit)`, which returns the agreement with `review()`, `withdrawAsked()`, `look()`, `settled()` and `dispose()`. Trust and folders come from `host.workspace`, the dialogs from `host.ui`.
2. **The daemon.** `test/daemon-command-agreement.test.cjs`: the warning waits for a page and is shown once; the question shows every command whole; Agree keeps it and Verify runs; a changed file asks again when a page shows Squad; withdrawing; a second project with the same commands is asked on its own; the agreement holds after a restart of the daemon; a project that is not trusted, or is removed while the question is open, agrees to nothing; `xdev_squad_agree_commands` asks on the page. `ProjectCore` makes the agreement for its host.
3. **The Project tab.** `project` messages `reviewCommands` and `withdrawCommands` (`src/squad-messages.ts`), both of the kind that asks (`test/view-messages-ask.test.cjs`). The state gets `commands`: for each repository and kind that is not the person's own, its state and where it is written, from one read of the settings with the repositories the view already knows (choice of finding 4). `media/squad-workspace.js` draws it.
4. **Hidden characters.** `test/command-agreement.test.cjs`, for both kinds of question.
5. **A real browser.** `e2e/run-web-view.cjs`: the section is there, its button opens the dialog outside the frame, and Agree changes the row.
6. **Docs.** `README.md`, `scripts/pack-web.cjs` (the limit goes), `CHANGELOG.md`, part 13 of the phase 2 plan, the design's table 2.2.
7. **Review** by an agent that did not write it, with this file and the design as the source; its findings fixed and tested.

## Acceptance

1. From the page alone, a project with its own set-up and check commands goes from "not agreed" to a finished step and a passed Verify.
2. No command runs before Agree, after Withdraw, after a change of one character, or in a project that is not trusted.
3. `npm test`, the seven extension host suites and `npm run test:browser` pass; no expectation of `test/command-agreement-command.test.cjs` changed.
