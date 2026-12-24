/** The pages of the view frames at `/view/<name>`: static, no data. The Squad view and the Board are the pages of the extension. */
import { kanbanPage } from '../kanban';
import { squadPage } from '../squad-html';
import { viewHtml } from './placeholder';
import { viewPrelude } from './view-bridge';

export const viewNames = ['squad', 'board', 'overview', 'chat'];

export function viewPage(name: string, port: number, nonce: string): string {
  const shared = { cspSource: `http://127.0.0.1:${port}`, nonce, prelude: viewPrelude(nonce) };
  if (name === 'squad') return squadPage({ ...shared, script: '/media/squad.js', chatScript: '/media/squad-chat.js', workspaceScript: '/media/squad-workspace.js', style: '/media/squad.css' });
  if (name === 'board') return kanbanPage({ ...shared, script: '/media/kanban.js', style: '/media/kanban.css' });
  return viewHtml(name, nonce);
}
