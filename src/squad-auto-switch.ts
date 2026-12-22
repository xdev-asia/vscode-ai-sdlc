/** The switch of auto approve (squad-auto.ts): turning it on asks once, with what no longer asks and what still does. */
import type { Host } from './host';
import type { SquadChat } from './squad-chat';
import { roles } from './squad';

export const autoApproveKey = 'xdevAi.squad.autoApprove';
export const autoApproveQuestion = 'Turn on auto approve?';
export const autoApproveButton = 'Turn On';

/** The worker roles whose steps wait for the person all the same: their account is the one that would review them. */
async function unreviewed(chat: SquadChat): Promise<string[]> {
  const directory = await chat.directory(), lead = chat.agentFor('Lead', directory);
  return roles.filter(role => {
    const agent = role === 'Lead' ? undefined : chat.agentFor(role, directory);
    return agent && (!lead || lead.id === agent.id);
  });
}

/** Turns the switch on, once the person says yes, or off, which asks nothing. Without `on` it is turned over. */
export async function setAutoApprove(host: Pick<Host, 'settings' | 'ui'>, chat: SquadChat, on = !chat.options().autoApprove): Promise<void> {
  if (chat.options().autoApprove === on) return;
  if (on) {
    const same = await unreviewed(chat);
    const detail = [
      'These go on without a question, in every project on this computer:',
      '• Lead\'s plan, and each next step after a passing AI review',
      '• the Requirements and Design stages, and Verify when every check passes',
      '• xdev_workflow_request_approval and xdev_squad_approve_all of an MCP client',
      '',
      'These still ask: merge, push, deploy, the Release stage, every deletion, settings that a client wants to change, and the commands of a project.',
      '',
      'Each step uses the quota or the money of its account without a question. What waits now stays as it is. Stop ends the work, and Turn off ends the approvals.',
      ...(same.length ? ['', `${same.join(', ')} ${same.length === 1 ? 'uses' : 'use'} the account of Lead, or Lead has none. The AI review needs another account, so ${same.length === 1 ? 'its steps wait' : 'their steps wait'} for you. Change it under Roles.`] : [])
    ].join('\n');
    if (await host.ui.notify('warning', autoApproveQuestion, { modal: true, detail, buttons: [autoApproveButton] }) !== autoApproveButton) return;
  }
  await host.settings.update(autoApproveKey, on ? true : undefined, 'user');
  chat.host?.audit?.('auto_approve_switch', true, { on });
  chat.changed();
}
