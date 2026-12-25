/** The messages the webviews of the Squad view and the Squad Board send, and what each does. */

import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { Host, HostUi } from './host';
import { terminalProfileId, type TerminalProfiles } from './terminal-profiles';
import { isRole, noteLimit, readTask, roles, type Role, type SquadStore } from './squad';
import { setAutoApprove } from './squad-auto-switch';
import { checksStopped, runTitle, type RunRecord, type RunTree, type SquadChat, type TerminalKnowledge } from './squad-chat';
import type { McpControl } from './mcp-control';
import { artifactContentLimit, artifactKinds, artifactLink, type SquadArtifacts } from './squad-artifacts';
import type { TeamSync } from './team-sync';
import { memoryTextLimit, movedLine, prunedLine, type MoveResult } from './squad-memory';
import { templateNameLimit, templateRefusal, templateWhenLimit } from './squad-templates';
import type { SquadSettings } from './squad-settings';
import { repoName } from './run-check';
import { cannotStopText, leaveRunningLabel } from './command-agreement';

/** What the messages of the Squad view act on: SquadChat, the seats, and what the view does with a dialog first. */
export interface MessageView {
  readonly teamChat: SquadChat;
  readonly store: SquadStore;
  readonly settings: SquadSettings;
  readonly host: Pick<Host, 'ui' | 'commands' | 'settings'>;
  /** The MCP server of this project; undefined while there is none. */
  mcp(): McpControl | undefined;
  /** Shows what a person can do with the MCP server: a menu, or the MCP tab. */
  manageMcp(): Promise<void>;
  readonly profiles: TerminalProfiles;
  readonly running: ReadonlyMap<Role, AbortController>;
  readonly errors: Map<Role, string>;
  refresh(): Promise<void>;
  profilesForBoard(): Promise<{ id: string }[]>;
  startRequest(role: Role, profileId: string, brief: string): Promise<void>;
  saveSetupValue(key: unknown, raw: unknown): Promise<void>;
  applySetupPreset(): Promise<string>;
  addMcp(): Promise<void>;
  removeMcp(name: unknown): Promise<void>;
  checkStorage(): Promise<void>;
  cleanStorage(): Promise<void>;
  requireRun(id: unknown): RunRecord;
  pickTree(id: unknown, title: string): Promise<RunTree | undefined>;
  showRunDiff(id: unknown): Promise<void>;
  openRunFile(id: unknown, file: unknown, repo: unknown): Promise<void>;
  mergeRun(id: unknown): Promise<void>;
  pushRun(id: unknown): Promise<void>;
  deployRun(id: unknown): Promise<void>;
  checkHealth(id: unknown, report: boolean, required?: boolean): Promise<string[]>;
  terminalStep(id: unknown, brief: unknown): Promise<{ knowledge: TerminalKnowledge }>;
  resumeSession(id: unknown, sessionId: unknown): Promise<{ knowledge: TerminalKnowledge }>;
  showTranscript(id: unknown, sessionId: unknown): Promise<void>;
  openWorkflowReport(): Promise<void>;
  syncProfiles(): Promise<number>;
  syncFolder(): Promise<void>;
  requireArtifacts(): SquadArtifacts;
}

/** A message from the Squad view's webview. What it returns goes back to the webview with the settled message. */
/**
 * A person's yes to a message that changes git, settings, or the folders of accounts. In the daemon's page a script that got into a view
 * frame could send such a message, so nothing of it happens before a dialog outside the frame. test/view-messages-ask.test.cjs holds the
 * whole list of messages with the ones that ask.
 */
export async function agreed(ui: Pick<Host['ui'], 'notify'>, question: string, label: string, detail: string): Promise<boolean> {
  return await ui.notify('warning', question, { modal: true, detail, buttons: [label] }) === label;
}

/** Who goes on from one step to the next: the frame says it with the approval, so the question does too. */
const approverText: Record<string, string> = {
  human: 'You start each step yourself.',
  'ai+human': 'An AI reviews each step; you start each one yourself.',
  ai: 'You start the first step. An AI approves each step, and the next one then starts without you.'
};

/** Approving a plan makes worktrees and branches in the person's repositories. An id that is not the plan's is left to `approve`, which refuses it. */
export async function planAgreed(view: Pick<BoardView, 'host' | 'teamChat'>, id: unknown, approver: unknown): Promise<boolean> {
  const plan = view.teamChat.snapshot().plan;
  if (!plan || plan.id !== id) return true;
  const count = plan.jobs.length;
  return agreed(view.host.ui, `Approve this plan of ${count} task${count === 1 ? '' : 's'}?`, 'Approve plan',
    `${plan.jobs.map(job => job.role).join(', ')}. Workers change files in a new worktree and branch of your repository. Nothing is merged or pushed.\n\n${approverText[String(approver)] ?? ''}`.trim());
}

/** How many Claude Code accounts get the enabled skills in their folders; 0 while the setting is off. */
async function accountsWithSkills(view: MessageView): Promise<number> {
  return view.settings.squadSetting('syncSkillsToProfiles', true) ? (await view.profiles.list('claude')).length : 0;
}

const accountFolders = (count: number) => `the folder${count === 1 ? '' : 's'} of ${count} Claude Code account${count === 1 ? '' : 's'}`;

export async function receiveViewMessage(view: MessageView, input: unknown): Promise<unknown> {
  if (!input || typeof input !== 'object') return;
  const message = input as Record<string, unknown>;
  const { ui, commands } = view.host;
  if (message.type === 'workspace') return updateWorkflowOrCustomizations(view, message);
  if (message.type === 'mcp') {
    const mcp = view.mcp();
    if (!mcp) throw new Error('xDev AI MCP is not available in this window.');
    switch (message.action) {
      case 'setup': return mcp.setUpFolder(typeof message.folder === 'string' ? message.folder : undefined);
      case 'start': return mcp.start();
      case 'stop': return mcp.stop();
      case 'copy': return mcp.copyConfiguration();
      case 'set':
        if (!await agreed(ui, `Set xdevAi.mcp.${String(message.key).slice(0, 40)} to ${String(message.value).slice(0, 40)}?`, 'Change setting', 'It is a setting of the MCP server that AI clients on this computer connect to, for every project.')) {
          throw new Error('Not changed.');
        }
        return mcp.set(message.key, message.value);
      case 'rotate': return mcp.rotateToken();
      case 'audit': return commands.showAuditLog();
      case 'restart': return mcp.restart();
      default: return;
    }
  }
  if (message.type === 'project') {
    switch (message.action) {
      case 'editSettings': return commands.openSettings({ file: 'workspace' });
      case 'saveSetting': return view.saveSetupValue(message.key, message.value);
      case 'applyPreset': {
        const text = await view.applySetupPreset();
        if (text) void ui.notify('info', text);
        return;
      }
      case 'openMcpFile': {
        const folder = view.settings.workspaceFolder();
        if (!folder || !existsSync(join(folder, '.mcp.json'))) throw new Error('This project has no .mcp.json.');
        return ui.openFile(join(folder, '.mcp.json'));
      }
      case 'addMcp': return view.addMcp();
      case 'removeMcp': return view.removeMcp(message.name);
      case 'checkStorage':
        // Measuring can take a while on a large project; the tab updates when it finishes.
        void view.checkStorage();
        return;
      case 'cleanStorage': return view.cleanStorage();
      case 'reviewCommands':
      case 'withdrawCommands': {
        const { commandAgreement } = view.teamChat;
        if (!commandAgreement) throw new Error('The agreement to the commands of this project is not available here.');
        return commandAgreement.ask(message.action === 'reviewCommands' ? 'review' : 'withdraw');
      }
      // Connecting and choosing ask in dialogs of their own, and signing in can take minutes: the view is not held, and each says itself how it ended.
      case 'connectWeb':
      case 'syncWeb':
      case 'openWeb':
      case 'foldersWeb':
        void Promise.resolve(commands.observe(({ connectWeb: 'connect', syncWeb: 'push', openWeb: 'open', foldersWeb: 'folders' } as const)[message.action])).then(undefined, () => undefined);
        return;
      case 'disconnectWeb':
        if (!await agreed(ui, 'Stop sending this project to the operations web?', 'Disconnect', 'What was sent stays there, and teammates no longer get the changes of this project’s library from this computer.')) return;
        // Not awaited, as the ones above: it ends with a notice that stays until the person closes it.
        void Promise.resolve(commands.observe('disconnect')).then(undefined, () => undefined);
        return;
      case 'chooseKnowledge':
      case 'updateKnowledge':
        void Promise.resolve(commands.knowledge(message.action === 'chooseKnowledge' ? 'choose' : 'update')).then(undefined, () => undefined);
        return;
    }
    return;
  }
  if (message.type === 'squadChat') {
    switch (message.action) {
      case 'send':
        await view.teamChat.send(message.text);
        return;
      case 'approve': {
        const approver = message.approver ?? view.settings.approval().approver;
        if (!await planAgreed(view, message.id, approver)) return;
        // The page names the approver only when the person chose one.
        await view.teamChat.approve(message.id, undefined, approver, message.repos ?? message.repo, message.approver ? { from: 'vscode', chosen: true } : undefined);
        return;
      }
      case 'discard': return view.teamChat.discard(message.id);
      case 'stop': return stopWork(view.teamChat, typeof message.id === 'string' && message.id ? message.id : undefined);
      case 'autoApproveOff': return setAutoApprove(view.host, view.teamChat, false);
      case 'newChat': return view.teamChat.newChat();
      case 'openChat': return view.teamChat.openChat(message.id);
      case 'deleteChat': {
        const choice = await ui.notify('warning', 'Delete this chat? Its worker runs are kept.', { modal: true, buttons: ['Delete'] });
        return choice === 'Delete' ? view.teamChat.deleteChat(message.id) : undefined;
      }
      case 'runDiff': return view.showRunDiff(message.id);
      case 'runChanges': return { id: message.id, files: await view.teamChat.changes(message.id) };
      case 'runOpenFile': return view.openRunFile(message.id, message.file, message.repo);
      case 'runDiscard': {
        const { record, tree } = view.teamChat.runTree(message.id, message.repo);
        if (typeof message.file !== 'string') return;
        const discard = 'Discard changes';
        if (await ui.notify('warning', `Discard the changes to ${message.file}?`, {
          modal: true, detail: `The file goes back to how it was before the run on ${tree.branch}.${record.status === 'active' ? '' : ' A new local commit records this.'}`, buttons: [discard]
        }) !== discard) return;
        await view.teamChat.discardFile(record.id, message.file, tree.target);
        return { id: record.id, files: await view.teamChat.changes(record.id) };
      }
      case 'runRequestChanges':
        await view.teamChat.requestChanges(message.id, message.text, message.repo);
        return;
      case 'runPush': return view.pushRun(message.id);
      case 'runDeploy': return view.deployRun(message.id);
      case 'runHealth': return view.checkHealth(message.id, true);
      case 'runDeployLink': {
        const tree = view.teamChat.runTree(message.id, message.repo).tree;
        if (!tree.deploy?.url) throw new Error('This deploy has no merge request link.');
        await ui.openExternal(tree.deploy.url);
        return;
      }
      case 'runLink': {
        const tree = view.teamChat.runTree(message.id, message.repo).tree;
        if (!tree.pushed?.url) throw new Error('This branch has no merge request link yet.');
        await ui.openExternal(tree.pushed.url);
        return;
      }
      case 'runOpen': {
        const tree = await view.pickTree(message.id, 'Open which repository of this run?');
        if (tree) await commands.openFolder(tree.path);
        return;
      }
      case 'runResume': return view.resumeSession(message.id, message.session);
      case 'runTranscript': return view.showTranscript(message.id, message.session);
      case 'stepAnswer':
        await view.teamChat.runStep(message.id, undefined, undefined, message.answer ?? '');
        return;
      case 'runMerge': return view.mergeRun(message.id);
      case 'runVerify':
        // The verify commands can take minutes, so the view is not held until they end; the run shows that they run.
        void view.teamChat.verifyRun(message.id).then(() => undefined, error => {
          // The person stopped them; the run shows that it is not checked.
          if (error instanceof Error && error.message === checksStopped) return;
          void ui.notify('error', error instanceof Error ? error.message : 'The checks could not run.');
        }).then(() => view.refresh());
        return;
      case 'runCombine': {
        const count = view.teamChat.combinable(message.id).length;
        // Fewer than two are refused by `combine`, with the reason.
        if (count > 1 && !await agreed(ui, `Combine ${count} finished runs?`, 'Combine runs', 'Their branches are merged into a new branch in a worktree of its own. Nothing is merged into your checkout or pushed.')) return;
        await view.teamChat.combine(message.id);
        return;
      }
      case 'runResolve':
        await view.teamChat.resolveConflicts(message.id);
        return;
      case 'stepRun':
        // Start over drops the session a stopped step kept; Continue and Run again leave it to continue.
        await view.teamChat.runStep(message.id, message.brief, undefined, undefined, message.fresh === true);
        return;
      case 'stepTerminal': return view.terminalStep(message.id, message.brief);
      case 'stepDone': return view.teamChat.completeStep(message.id, message.summary);
      case 'stepSkip': return view.teamChat.skipStep(message.id);
      case 'runFinish':
        if (!await agreed(ui, `Finish “${runTitle(view.requireRun(message.id).request)}” now and commit its worktree?`, 'Finish run', 'The steps that have not run are skipped.')) return;
        return view.teamChat.finish(message.id);
      case 'runSaveTemplate': {
        // Only the person saves a template, and only from a delivered, checked run: the reason is shown before anything is asked.
        const run = view.requireRun(message.id);
        const refusal = templateRefusal(run);
        if (refusal) throw new Error(refusal);
        const name = await ui.input({ title: 'Save as template', prompt: 'A short name for this plan template', value: runTitle(run.request).slice(0, templateNameLimit), keepOpen: true });
        if (!name?.trim()) return;
        const when = await ui.input({
          title: 'Save as template', prompt: `One to three sentences on what kind of request this plan fits (up to ${templateWhenLimit} characters)`, keepOpen: true
        });
        if (!when?.trim()) return;
        const saved = await view.teamChat.saveTemplate(run.id, name, when);
        void ui.notify('info', `Saved the plan template “${saved.name}”. Lead gets it when xdevAi.squad.templates is suggest.`);
        return;
      }
      case 'runRemove': {
        const run = view.requireRun(message.id);
        const trees = run.trees ?? [];
        const branch = trees[0]?.branch;
        const remove = branch ? (trees.length > 1 ? 'Remove worktrees' : 'Remove worktree') : 'Remove run';
        const pushed = trees.filter(tree => tree.pushed).map(tree => tree.target);
        // A service that nothing may stop: Remove is refused, and leaving it running is a second, explicit choice.
        const cannotStop = await view.teamChat.servicesThatCannotStop(run.id);
        const left = cannotStop.map(repoName);
        const answer = await ui.notify('warning', branch ? `Remove the ${trees.length > 1 ? `${trees.length} worktrees` : 'worktree'} and local branch ${branch}?` : 'Remove this run?', {
          modal: true,
          detail: `${branch ? `Unmerged local changes on this branch are deleted.${pushed.length ? ' Branches already pushed stay on the remote.' : ''}` : 'Its replies stay in the chat.'}${left.length ? `\n\n${cannotStopText(left)}` : ''}`,
          buttons: [remove, ...(left.length ? [leaveRunningLabel] : [])]
        });
        if (answer === remove) await view.teamChat.removeRun(run.id);
        // Only the services the question named are left running.
        else if (answer === leaveRunningLabel && left.length) await view.teamChat.removeRun(run.id, { leaveServices: cannotStop });
        return;
      }
      case 'settings':
        await commands.openSettings({ query: 'xdevAi.squad' });
        return;
      case 'terminal': return receiveViewMessage(view, { type: 'terminal', role: message.role });
      case 'addProfile':
        await commands.addAccount();
        return;
      case 'knowledge':
        // The button of the knowledge line runs the command it stands for, which asks or shows progress and errors itself.
        // The chat is not held while Choose waits for its pick; the line is drawn again when the state changes.
        if (message.command === 'update' || message.command === 'choose') {
          void Promise.resolve(commands.knowledge(message.command)).then(undefined, () => undefined);
        }
        return;
      case 'assignAll': return receiveViewMessage(view, { type: 'assignAll', account: message.account });
    }
    return;
  }
  if (message.type === 'assignAll') {
    if (typeof message.account !== 'string' || !(await view.profilesForBoard()).some(profile => profile.id === message.account)) {
      throw new Error('That profile is no longer available.');
    }
    if (view.running.size) throw new Error('Wait for the API responses or cancel them.');
    await view.store.assignAll(message.account, roles);
    return;
  }
  if (!isRole(message.role)) return;
  const role = message.role;
  const seat = view.store.seat(role);

  switch (message.type) {
    case 'save': {
      if (view.running.has(role)) throw new Error('Wait for the API response or cancel the request.');
      const task = readTask(message);
      if (task.account && task.account !== seat.account) {
        const profiles = await view.profilesForBoard();
        if (!profiles.some(profile => profile.id === task.account)) throw new Error('That profile is no longer available.');
      }
      await view.store.save(role, task);
      view.errors.delete(role);
      break;
    }
    case 'handoff': {
      const { to, note } = message;
      if (!isRole(to) || to === role || typeof note !== 'string' || !note.trim() || note.length > noteLimit) {
        throw new Error('Choose a recipient and enter a handoff note.');
      }
      await view.store.handoff(role, to, note.trim());
      break;
    }
    case 'copy':
      if (seat.brief) await ui.copy(seat.brief);
      break;
    case 'terminal':
    case 'usage': {
      const profile = (await view.profiles.list()).find(candidate => terminalProfileId(candidate) === seat.account);
      if (!profile) throw new Error('Assign an AI terminal profile first.');
      await (message.type === 'usage' ? commands.checkUsage(seat.account) : commands.openTerminal(seat.account));
      break;
    }
    case 'run':
      if (!seat.brief || view.running.has(role)) return;
      await view.startRequest(role, seat.account, seat.brief);
      break;
    case 'stop':
      view.running.get(role)?.abort();
      break;
  }
}

/**
 * Moves the notes that are only in the editor's storage into the project folder (all, or the `ids` given) and says what happened:
 * how many moved and what the notes that stay local contain, never the matched text. Throws, with the reason, when the folder is
 * not the store. Used by the Move buttons, the command and the offer.
 */
export async function moveMemoryNotes(squad: SquadChat, ui: Pick<HostUi, 'notify'>, ids?: string[]): Promise<MoveResult> {
  const result = await squad.memory.move(ids);
  void ui.notify('info', movedLine(result));
  return result;
}

/** Stops the work of this window; work in another one is stopped there, and the person who pressed is told. */
function stopWork(squad: SquadChat, id?: string): void {
  if (squad.snapshot().remote) throw new Error('This work is in another window. Press Stop there.');
  squad.cancel(id);
}

async function updateWorkflowOrCustomizations(view: MessageView, message: Record<string, unknown>): Promise<void> {
  const squad = view.teamChat;
  const { ui, commands } = view.host;
  const { id, step } = message;
  switch (message.action) {
    case 'start':
      if (squad.snapshot().requirementsWait) await squad.startIdea(message.brief, message.issue);
      else await squad.startWorkflow(message.brief, message.issue);
      return;
    case 'approve': return squad.approveStage(id, step, message.output, undefined, { answers: message.answers, goOn: message.goOn === true });
    case 'answerLead':
      await squad.answerLead(id, step, message.answer);
      return;
    case 'sendBack':
      await squad.sendBack(id, step, { draft: message.output, answers: message.answers, comment: message.comment });
      return;
    case 'override': {
      const checks = squad.snapshot().workflow?.checks ?? [];
      const failed = checks.filter(check => !check.ok).length;
      const approve = 'Approve with Failing Checks';
      if (await ui.notify('warning', checks.length ? `${failed} of ${checks.length} checks failed. Approve Verify anyway?` : 'No checks ran. Approve Verify anyway?', {
        modal: true, detail: 'The workflow records that this stage was approved with failing checks. Release can still ship the branch.', buttons: [approve]
      }) === approve) await squad.approveStage(id, step, message.output, undefined, { override: true });
      return;
    }
    case 'draft':
    case 'plan':
    case 'verify':
      await squad.draftStage(id, step);
      return;
    case 'report': return view.openWorkflowReport();
    case 'evidence': return ui.showText(squad.evidenceFile().markdown, { language: 'markdown', title: 'Evidence file', preview: false });
    case 'stop': return stopWork(squad);
    case 'autoApprove': return setAutoApprove(view.host, squad, message.on === true);
    case 'copy': {
      await squad.memory.reload();
      const { instruction, brief, approved, decisions = [], personSaid = [], skills } = squad.stageRequest(id, step);
      const text = [instruction, `Project brief\n${brief}`,
        ...approved.map(result => `${result.stage} · approved\n${result.result}`),
        ...(decisions.length ? [`Settled with the user\n${decisions.map(({ question, answer }) => `- ${question} → ${answer}`).join('\n')}`] : []),
        ...(personSaid.length ? [`What the person wrote, in their own words\n${personSaid.map(text => `- ${text}`).join('\n')}`] : []),
        ...skills.map(skill => `${skill.name}\n${skill.instructions}`)].join('\n\n');
      return ui.copy(text);
    }
    case 'reset': {
      const reset = 'Reset Workflow';
      if (await ui.notify('warning', 'Reset the current SDLC workflow?', {
        modal: true,
        detail: 'The brief and stage results will be removed. Messages already in Squad Chat remain there.', buttons: [reset]
      }) === reset) await squad.resetWorkflow(id);
      return;
    }
    case 'saveSkill': {
      const accounts = await accountsWithSkills(view);
      if (accounts && !await agreed(ui, `Save the skill “${String(message.name).slice(0, 60)}”?`, 'Save skill', `The enabled skills are written to ${accountFolders(accounts)}, for every session of ${accounts === 1 ? 'that account' : 'those accounts'}.`)) {
        throw new Error('The skill was not saved.');
      }
      await squad.customizations.saveSkill(message);
      await view.syncProfiles();
      return;
    }
    case 'removeSkill': {
      const skill = squad.customizations.read().skills.find(candidate => candidate.id === id);
      const remove = 'Delete Skill';
      if (skill && await ui.notify('warning', `Delete the skill “${skill.name}”?`, { modal: true, buttons: [remove] }) === remove) {
        await squad.customizations.removeSkill(id);
        await view.syncProfiles();
      }
      return;
    }
    case 'syncFolder': return view.syncFolder();
    case 'syncProfiles': {
      const accounts = await accountsWithSkills(view);
      if (accounts && !await agreed(ui, `Write the enabled skills to ${accountFolders(accounts)}?`, 'Write skills', 'Every session of an account gets the skills in its folder.')) return;
      const count = await view.syncProfiles();
      void ui.notify('info', count
        ? `Enabled skills are available to ${count} Claude Code account${count === 1 ? '' : 's'}.`
        : 'Turn on xdevAi.squad.syncSkillsToProfiles and add a Claude Code account to share skills with workers.');
      return;
    }
    case 'addMemory': {
      const { added, refused, pruned } = typeof message.text === 'string' ? await squad.memory.addChecked([message.text], 'You') : { added: 0, refused: [], pruned: 0 };
      if (refused.length) throw new Error(refused[0].reason);
      if (!added) throw new Error(`Enter a new memory note up to ${memoryTextLimit} characters.`);
      const prunedText = prunedLine(pruned);
      if (prunedText) void ui.notify('info', prunedText);
      return;
    }
    // A note that is only in the Memento (the folder is the store and the note has no file yet) is changed there.
    case 'pinMemory':
      if (squad.memory.isLocal(id)) await squad.memory.editLocal(id, { pinned: message.pinned });
      else await squad.memory.edit(id, { pinned: message.pinned });
      return;
    case 'editMemory':
      if (squad.memory.isLocal(id)) await squad.memory.editLocal(id, { text: message.text });
      else await squad.memory.edit(id, { text: message.text });
      return;
    case 'moveMemory':
      await moveMemoryNotes(squad, ui, Array.isArray(message.ids) ? message.ids.filter((item): item is string => typeof item === 'string') : undefined);
      return;
    case 'removeMemory': {
      const local = squad.memory.localState().find(note => note.id === id);
      if (local) {
        // A note only in the editor's storage has no file and no other copy: ask first.
        const remove = 'Delete Note';
        if (await ui.notify('warning', 'Delete this local memory note?', {
          modal: true, detail: `“${local.text.slice(0, 120)}” is only in the editor's storage, not in the project folder. It cannot be brought back.`, buttons: [remove]
        }) === remove) await squad.memory.removeLocal(id);
        return;
      }
      await squad.memory.remove(id);
      return;
    }
    case 'dismissGone':
      // Hides the line; nothing is deleted or restored.
      squad.memory.dismissGone();
      return;
    case 'openArtifact': {
      const artifact = await view.requireArtifacts().read(id);
      await ui.openFile(view.requireArtifacts().file(artifact), { preview: true });
      return;
    }
    case 'openArtifactLink': {
      const link = artifactLink((await view.requireArtifacts().read(id)).link);
      if (!link) throw new Error('This artifact has no claude.ai link.');
      await ui.openExternal(link);
      return;
    }
    case 'removeArtifact': {
      const artifact = await view.requireArtifacts().read(id);
      const remove = 'Remove Artifact';
      if (await ui.notify('warning', `Remove “${artifact.name}”?`, {
        modal: true, detail: `Every account of this project loses it. Saved last by ${artifact.author}.${artifact.link ? ' The page on claude.ai is not changed.' : ''}`, buttons: [remove]
      }) === remove) await view.requireArtifacts().remove(artifact.id);
      return;
    }
    case 'addArtifact': {
      const picked = await ui.pickFile({
        openLabel: 'Add as Artifact', title: 'Share a file with every account of this project',
        filters: { Documents: ['md', 'markdown', 'html', 'htm', 'txt', 'json'], 'All files': ['*'] }
      });
      if (!picked) return;
      // Its size first: a file that is far too large is not read.
      if ((await stat(picked)).size > artifactContentLimit * 4) throw new Error('This file is too large to share as an artifact.');
      const bytes = await readFile(picked);
      const file = basename(picked);
      const extension = file.includes('.') ? file.slice(file.lastIndexOf('.') + 1).toLowerCase() : '';
      const kind = ({ md: 'markdown', markdown: 'markdown', html: 'html', htm: 'html', json: 'json' } as Record<string, typeof artifactKinds[number]>)[extension] ?? 'text';
      await view.requireArtifacts().save({ name: file, kind, content: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }, 'You');
      return;
    }
    case 'setTool': return squad.customizations.setTool(id, message.enabled);
    case 'manageMcp': return view.manageMcp();
    case 'nativeTools':
    case 'nativeSkills': {
      const page = message.action === 'nativeTools' ? 'tools' : 'skills';
      if (!await commands.nativeCustomizations?.(page)) {
        throw new Error('Open Chat: Open Customizations in a supported VS Code session.');
      }
      return;
    }
  }
}

/** What the messages of the Squad Board act on: the board, the task watched on it, and the team board. */
export interface BoardView {
  readonly host: Pick<Host, 'ui' | 'commands' | 'settings'>;
  readonly teamChat: SquadChat;
  readonly team?: TeamSync;
  open(tab: 'chat'): Promise<void>;
  postBoard(): void;
  watch(id: string | undefined, post: (message: object) => void, page?: unknown): Promise<void>;
  moveCard(id: unknown, to: unknown): Promise<string>;
  requestFromTeamCard(id: unknown): Promise<string>;
  approveTeamStage(member: unknown): Promise<string>;
  approveAll(): Promise<string>;
}

/** A message from the Squad Board's page; `post` sends the page an answer, and `page` tells the boards of a host with several apart. */
export async function receiveBoardMessage(view: BoardView, post: (message: object) => void, message: any, page?: unknown): Promise<unknown> {
  if (message?.type === 'ready') return view.postBoard();
  if (message?.type === 'open') return view.open('chat');
  if (message?.type === 'watch' || message?.type === 'unwatch') {
    // The live view of one task: sent again every second while it is open.
    return view.watch(message.type === 'watch' && typeof message.id === 'string' ? message.id : undefined, post, page);
  }
  if (message?.type === 'teamSettings') return view.host.commands.openSettings({ query: 'xdevAi.squad.team' });
  if (!['move', 'teamRequest', 'teamStage', 'teamSync', 'approveAll'].includes(message?.type)) return;
  let reply: { error?: string; text?: string };
  try {
    if (message.type === 'teamSync') {
      if (!view.team) throw new Error('Turn on xdevAi.squad.team.enabled to share the board.');
      const yes = await agreed(view.host.ui, 'Sync the team board now?', 'Sync now', 'It fetches the team branch and pushes your board to it.');
      if (yes) await view.team.sync();
      reply = { text: yes ? 'Team board synced.' : 'Not synced.' };
    } else if (message.type === 'teamRequest') reply = { text: await view.requestFromTeamCard(message.id) };
    else if (message.type === 'teamStage') reply = { text: await view.approveTeamStage(message.member) };
    // Only the type counts: refs, seals and anything else the page sends are ignored; the extension lists what it approves.
    else if (message.type === 'approveAll') reply = { text: await view.approveAll() };
    else reply = { text: await view.moveCard(message.id, message.to) };
  } catch (error) {
    reply = { error: error instanceof Error ? error.message : { move: 'Could not move the task.', approveAll: 'Could not approve all.' }[message.type as string] ?? 'The board could not do that.' };
  }
  view.postBoard();
  post({ type: 'moved', ...reply });
}
