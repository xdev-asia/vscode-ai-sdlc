/** The switch of auto approve (squad-auto.ts): a list of its values, then one question with what no longer asks and what still does. */
import type { Host, PickItem } from './host';
import type { SquadChat } from './squad-chat';
import { claudeAgent } from './squad-types';
import { roles } from './squad';

export const autoApproveKey = 'xdevAi.squad.autoApprove';
export const autoApproveButton = 'Turn On';

type Mode = 'off' | 'afterRequirements' | 'all';

const modes: readonly (PickItem & { mode: Mode })[] = [
  { mode: 'afterRequirements', label: 'I approve the requirements', description: 'product owner mode', detail: 'You settle what is built, and approve the release. Reviews and checks pass what lies between.' },
  { mode: 'all', label: 'Everything up to Release', description: 'auto approve', detail: 'The requirements are approved too. Only the release waits for you.' },
  { mode: 'off', label: 'I approve each stage', description: 'off', detail: 'You approve each stage. Who approves plans and steps is up to xdevAi.squad.planApproval and xdevAi.squad.approver; by default that is you.' }
];

const questions = { afterRequirements: 'Turn on product owner mode?', all: 'Turn on auto approve?' };

/** What the question says of the steps whose account is the one that would review them: they wait for the person, or that account reviews them (`owner`). */
async function unreviewed(chat: SquadChat, owner: boolean): Promise<string[]> {
  const directory = await chat.directory(), lead = chat.agentFor('Lead', directory);
  if (owner && !lead) return ['', 'Lead has no account. The AI review needs one, so every step waits for you. Change it under Roles.'];
  const same = 'a new session of the same account, and the run says “same account”';
  // With an account pool the pool chooses the account of each task, and the roles' own accounts do not say.
  const pool = chat.poolProfiles(directory, chat.options());
  if (pool.length) {
    const others = lead ? pool.filter(profile => claudeAgent(profile).id !== lead.id).length : 0;
    if (others === pool.length) return [];
    if (owner) return ['', `The account pool has the account of Lead. A step that gets it is reviewed by ${same}.`];
    return ['', others ? 'The account pool has the account of Lead. A step that gets it waits for you, because the AI review needs another account. Take it out of xdevAi.squad.poolAccounts to change that.'
      : `${lead ? 'The account pool has only the account of Lead' : 'Lead has no account'}. The AI review needs another account, so every step waits for you.`];
  }
  const shared = roles.filter(role => {
    const agent = role === 'Lead' ? undefined : chat.agentFor(role, directory);
    return agent && (!lead || lead.id === agent.id);
  });
  if (!shared.length) return [];
  const one = shared.length === 1;
  if (owner) return ['', `${shared.join(', ')} ${one ? 'uses' : 'use'} the account of Lead. ${one ? 'Its' : 'Their'} steps are reviewed by ${same}. Another account sees more: change it under Roles.`];
  return ['', `${shared.join(', ')} ${one ? 'uses' : 'use'} the account of Lead, or Lead has none. The AI review needs another account, so ${one ? 'its steps wait' : 'their steps wait'} for you. Change it under Roles.`];
}

/** `on` false turns it off, which asks nothing. Else the person picks a mode, and says yes to what it lets go on. */
export async function setAutoApprove(host: Pick<Host, 'settings' | 'ui'>, chat: SquadChat, on = true): Promise<void> {
  const { autoApprove, requirementsWait } = chat.options();
  const now: Mode = !autoApprove ? 'off' : requirementsWait ? 'afterRequirements' : 'all';
  const mode = on ? (await host.ui.pick(modes, { title: 'Who approves the work?', keepOpen: true }))?.mode : 'off';
  if (!mode || mode === now) return;
  if (mode !== 'off') {
    const owner = mode === 'afterRequirements';
    const detail = [
      ...(owner ? ['You approve the requirements, with your answers to Lead\'s questions. Then the team works up to a Release draft.', ''] : []),
      'These go on without a question, in every project on this computer:',
      '• Lead\'s plan, and each next step after a passing AI review',
      `• the ${owner ? 'Design stage' : 'Requirements and Design stages'}, and Verify when every check passes`,
      `• xdev_workflow_request_approval and xdev_squad_approve_all of an MCP client${owner ? ', except for the requirements' : ''}`,
      '• an agent of the VS Code chat that sends a message to Squad or runs Lead\'s plan',
      ...(owner ? ['• a step runs once more when its review asks for changes, and Lead plans once more when the plan cannot be read'] : []),
      '',
      'These still ask: merge, push, deploy, the Release stage, every deletion, settings that a client wants to change, and the commands of a project.',
      '',
      'Each step uses the quota or the money of its account without a question. What waits now stays as it is. Stop ends the work, and Turn off ends the approvals.',
      ...await unreviewed(chat, owner)
    ].join('\n');
    if (await host.ui.notify('warning', questions[mode], { modal: true, detail, buttons: [autoApproveButton] }) !== autoApproveButton) return;
  }
  await host.settings.update(autoApproveKey, mode === 'off' ? undefined : mode, 'user');
  chat.host?.audit?.('auto_approve_switch', true, { on: mode !== 'off', ...(mode === 'afterRequirements' ? { requirementsWait: true } : {}) });
  chat.changed();
}
