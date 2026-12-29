# How work runs in this project

Every task goes through Lead. Lead writes the spec and splits the work; workers build; the reviewer decides at each gate.
Lead is Squad's own Lead in VS Code, or the Claude Code session that **xDev AI: Start Remote SDLC Review** opens, which the reviewer drives from claude.ai/code or the Claude app.

## The flow

| Step | Who | What | Gate |
| --- | --- | --- | --- |
| 1. Request | Reviewer | One sentence, an issue, or a spec path, sent to Lead | |
| 2. Choose the way | Lead | Reads the task skills (`xdev_skills_list`) and picks one | |
| 3. Spec | Implement + Review | Writes the spec only, no code | **Reviewer approves the spec plan, then the spec** |
| 4. Plan | Lead | Splits the spec into one to eight tasks (`xdev_squad_submit_plan`) | **Reviewer approves the plan** |
| 5. Build | Implement, Review, Tests | Work in a git worktree on `xdev/squad/<id>` | **Reviewer resolves each stage** |
| 6. Ship | Lead | Merge, push, merge request | **Reviewer approves each** |

Step 3 is skipped for a bug fix or a refactor whose design is clear, and when a spec already exists.

**Auto approve.** With `xdevAi.squad.autoApprove` set to `all`, the gates of steps 3 to 5 are passed by reviews and checks instead of the reviewer: a passing AI review by another account, and every check of the project. A failed one waits for the reviewer. The gate of step 6 stays with the reviewer, and so does the Release stage. The reviewer turns it on, for their own computer; a repository that asks for the reviewer's yes in its own rules, as this one does, is worked on with it off.

**Product owner mode.** With `xdevAi.squad.autoApprove` set to `afterRequirements`, the reviewer approves the requirements, with the answers to Lead's questions, and the Release stage. The gates between them are passed as under auto approve, with two differences: Lead's account may review its own step in a new session, marked "same account" in the run and in the evidence file, and a review that asks for changes gives the step one more try before the reviewer is asked. The gate of step 6 stays with the reviewer.

**Approving several at once.** When several approvals wait, the reviewer may say yes once to one list (`xdev_squad_pending_approvals`, then `xdev_squad_approve_all`). A batch is still the reviewer's own act: they read the whole list, the call must carry the count and kinds the list ends with, only what the list showed is approved, and each item goes through the same code as its own button, so every refusal of a single approval holds. A push, a deploy, and a Release stage are never in a batch. Outside a Remote SDLC Review session, the batch is confirmed in a VS Code dialog with the list. The Squad board's **Approve all (N)** button does the same: it shows that dialog with a fresh list, and the page sends no refs, so only what the dialog showed is approved. The operations web's **Duyệt tất cả (N)** is one decision on the list the computer offered: the person needs the right of every kind in it, and the computer checks every item again through the same code. The review session's token is trusted as much as that session's own shell: a command run in the review terminal can call `xdev_squad_approve_all` without the Allow-once prompt or the dialog, so run a bypass review session only where that is acceptable.

## Which way to write tasks

| Request | Task skill | Spec it writes or reads |
| --- | --- | --- |
| New feature, user stories | **Tasks: Spec Kit** | `specs/<NNN-feature>/spec.md` (+ `plan.md`, `tasks.md`) |
| New behaviour, small, no stories | **Tasks: Superpowers plan** | `docs/specs/<YYYY-MM-DD>-<topic>-design.md` |
| Bug fix, refactor, clear design | **Tasks: Superpowers plan** | none: straight to test-first steps |

Both skills are defaults in every workspace (`src/default-skills.ts`). A workspace whose default skill text was never edited gets the new text when VS Code starts; an edited one is kept.

### Spec Kit spec

User stories with priorities (P1, P2), acceptance scenarios (Given, When, Then), functional requirements (`FR-001`), success criteria (`SC-001`), and `[NEEDS CLARIFICATION]` where only the reviewer can decide. Tasks follow Spec Kit's order: setup, foundation, one phase per story, polish. Steps are `T001`, `T002`, with `[P]` for parallel and `[US1]` for the story.

### Superpowers design spec

```markdown
# <Topic> design

## Goal
## Non-goals
## Design
<the chosen design, and the options turned down with why>
## Files and symbols to change
## Acceptance checks
<commands and the result that means done>
## Open questions
```

Tasks from it are test-first steps of a few minutes: write the failing test, see it fail, write the least code, see it pass. Every brief names the spec's path.

## Rules for every plan

- A brief stands alone: exact paths and symbols, the command to run, the result that means done.
- Independent pieces that touch different files get `"parallel": true`; pieces that build on each other stay in one brief.
- The cheapest model and lowest effort that can do each task.
- Workers do not commit, push, or open merge requests; Squad commits the worktree and the reviewer merges.
- What only the reviewer can decide is a question in Lead's reply, never a guess in a task.

## This repository

- Build and test: `npm test` (runs `npm run build`, then `node --test`). End-to-end: `node e2e/run.cjs`.
- Tests live in `test/*.test.cjs` and run against `dist/`.
- Every user-facing change gets a line under **Unreleased** in `CHANGELOG.md`.
- Branch from `main`; one pull request per run or per spec.
