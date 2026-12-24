/** The switch of auto approve (squad-auto.ts): turning it on asks once, with what no longer asks and what still does. */
import type { Host } from './host';
import type { SquadChat } from './squad-chat';
import { claudeAgent } from './squad-types';
import { roles } from './squad';

export const autoApproveKey = 'xdevAi.squad.autoApprove';
export const autoApproveQuestion = 'Turn on auto approve?';
export const autoApproveButton = 'Turn On';

/** What the question says of the steps that wait for the person all the same, because their account is the one that would review them. */
async function unreviewed(chat: SquadChat): Promise<string[]> {
  const directory = await chat.directory(), lead = chat.agentFor('Lead', directory);
  // With an account pool the pool chooses the account of each task, and the roles' own accounts do not say.
  const pool = chat.poolProfiles(directory, chat.options());
  if (pool.length) {
    const others = lead ? pool.filter(profile => claudeAgent(profile).id !== lead.id).length : 0;
    if (others === pool.length) return [];
    return ['', others ? 'The account pool has the account of Lead. A step that gets it waits for you, because the AI review needs another account. Take it out of xdevAi.squad.poolAccounts to change that.'
      : `${lead ? 'The account pool has only the account of Lead' : 'Lead has no account'}. The AI review needs another account, so every step waits for you.`];
  }
  const same = roles.filter(role => {
    const agent = role === 'Lead' ? undefined : chat.agentFor(role, directory);
    return agent && (!lead || lead.id === agent.id);
  });
  if (!same.length) return [];
  return ['', `${same.join(', ')} ${same.length === 1 ? 'uses' : 'use'} the account of Lead, or Lead has none. The AI review needs another account, so ${same.length === 1 ? 'its steps wait' : 'their steps wait'} for you. Change it under Roles.`];
}

/** Turns the switch on, once the person says yes, or off, which asks nothing. Without `on` it is turned over. */
export async function setAutoApprove(host: Pick<Host, 'settings' | 'ui'>, chat: SquadChat, on = !chat.options().autoApprove): Promise<void> {
  if (chat.options().autoApprove === on) return;
  if (on) {
    const detail = [
      'These go on without a question, in every project on this computer:',
      '• Lead\'s plan, and each next step after a passing AI review',
      '• the Requirements and Design stages, and Verify when every check passes',
      '• xdev_workflow_request_approval and xdev_squad_approve_all of an MCP client',
      '• an agent of the VS Code chat that sends a message to Squad or runs Lead\'s plan',
      '',
      'These still ask: merge, push, deploy, the Release stage, every deletion, settings that a client wants to change, and the commands of a project.',
      '',
      'Each step uses the quota or the money of its account without a question. What waits now stays as it is. Stop ends the work, and Turn off ends the approvals.',
      ...await unreviewed(chat)
    ].join('\n');
    if (await host.ui.notify('warning', autoApproveQuestion, { modal: true, detail, buttons: [autoApproveButton] }) !== autoApproveButton) return;
  }
  await host.settings.update(autoApproveKey, on ? true : undefined, 'user');
  chat.host?.audit?.('auto_approve_switch', true, { on });
  chat.changed();
}
