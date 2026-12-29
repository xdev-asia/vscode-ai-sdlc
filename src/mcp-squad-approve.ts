/**
 * The xDev AI MCP tools of approve-all: one list of what waits for a yes, and one call that approves what the reviewer was
 * shown. Every rule is in squad-approve-all.ts; these tools only read the setting, ask the reviewer where it is needed, and answer.
 */

import { tool } from './mcp-shared';
import type { SquadContext } from './mcp-squad';
import type { McpTool } from './mcp-transport';
import {
  approveAllKinds, approveBatch, batchKinds, batchText, pendingApprovals, snapshotMs, snapshotsKept, type ApproveRef, type ApproveSnapshots, type BatchOrigin
} from './squad-approve-all';
import { whyPerson } from './squad-auto';

/** The text each snapshot was listed with, by store, so that the dialog of a call shows what the reviewer was told. */
const listed = new WeakMap<ApproveSnapshots, Map<string, string>>();

function remember(store: ApproveSnapshots, id: string, text: string): void {
  const texts = listed.get(store) ?? new Map<string, string>();
  texts.set(id, text);
  while (texts.size > snapshotsKept) texts.delete(texts.keys().next().value as string);
  listed.set(store, texts);
}

const kindsOf = (items: readonly { kind: string }[]) => [...new Set(items.map(item => item.kind))].sort();

/** The text of the dialog when the list that was shown is not kept any more. */
const fallbackText = (items: readonly ApproveRef[]) =>
  `Approve all?\n${items.map((item, at) => `${at + 1}. ${item.ref}  ${item.title}`).join('\n')}\nTo approve all: count ${items.length}, kinds ${kindsOf(items).join(', ')}.`;

/** The kinds xdevAi.squad.approveAllKinds allows, read at each call. */
const kindsOn = ({ ports }: SquadContext) => () => approveAllKinds(ports?.settings.get<unknown>('xdevAi.squad.approveAllKinds'));

/** xdev_squad_pending_approvals, at Squad control read or run: it changes nothing, so it is not an approval tool. */
export function squadPendingTools(ctx: SquadContext): McpTool[] {
  const { squad, squadReadTool } = ctx;
  const kindsNow = kindsOn(ctx);
  return [
    squadReadTool('squad_pending_approvals', 'List what waits for the reviewer’s yes and can be approved together: plans, stages, and the start of steps (and merges of a checked run when xdevAi.squad.approveAllKinds allows them). Show the `text` to the reviewer as it is, ask once, and only after their yes call xdev_squad_approve_all with the snapshot, the refs, and the count and kinds the text ends with. What the list leaves out needs the reviewer one by one.', {}, () => {
      const list = pendingApprovals(squad.pendingSource(), kindsNow());
      // A list with nothing to approve keeps no snapshot; the text says so.
      const snapshot = list.items.length ? squad.approveSnapshots.put(list) : undefined;
      const text = batchText(list);
      if (snapshot) remember(squad.approveSnapshots, snapshot, text);
      return {
        snapshot: snapshot ?? null, expiresInSeconds: snapshot ? snapshotMs / 1_000 : 0, text, count: list.items.length, kinds: kindsOf(list.items),
        items: list.items.map(({ ref, kind, title, does }) => ({ ref, kind, title, does })),
        left: list.left.map(({ kind, title, why }) => ({ kind, title, why }))
      };
    })
  ];
}

/**
 * xdev_squad_approve_all, at Squad control run. It is an approval tool of Remote SDLC Review (the client asks "Allow once").
 * A call that is not from a recognised review session also gets a VS Code dialog with the list; the review session's own
 * prompt is the yes there. It is not wrapped by squadRunTool: the core writes the audit entries.
 */
export function squadApproveAllTools(ctx: SquadContext): McpTool[] {
  const { squad, host, squadLevel, confirm } = ctx;
  const kindsNow = kindsOn(ctx);
  return [
    tool('xdev_squad_approve_all', 'Approve everything of one xdev_squad_pending_approvals list at once, each item through the same code its own button uses. Call it only after the reviewer said yes to that list in this conversation. Pass the snapshot, the refs of the list, and the count and kinds that its text ends with; a call whose count or kinds do not match the refs is refused as a whole. Items that changed since the list are not approved.', 'write', {
      snapshot: { type: 'string', maxLength: 16, description: 'The snapshot id from xdev_squad_pending_approvals. It is used once and expires in ten minutes.' },
      refs: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 40 }, description: 'The refs of the items to approve, from the list the reviewer saw.' },
      count: { type: 'integer', minimum: 1, maximum: 20, description: 'The number of refs: the count the list text ends with.' },
      kinds: { type: 'array', maxItems: batchKinds.length, items: { type: 'string', enum: [...batchKinds] }, description: 'The kinds of those refs: the kinds the list text ends with.' }
    }, async ({ snapshot, refs, count, kinds }, signal, caller) => {
      if (squadLevel() !== 'run') throw new Error('Running Squad work is turned off. The user can set xdevAi.mcp.squadControl to run.');
      const store = squad.approveSnapshots;
      const id = String(snapshot);
      const origin: BatchOrigin = { from: 'mcp', via: 'approve-all' };
      if (!kindsNow().length) {
        // Off says so, and which setting: it is not a snapshot problem. The refusal is on record, with nothing carried out.
        const reason = 'Approve all is off: xdevAi.squad.approveAllKinds names no kind. Nothing was done.';
        host?.audit?.('approve_all', false, { snapshot: id.slice(0, 40), surface: 'mcp' }, reason);
        return { done: false, off: true, refused: reason, results: [], newSince: [], summary: { approved: 0, started: 0, notApproved: 0, newSince: 0 }, text: reason };
      }
      const result = await approveBatch({
        squad, store, read: () => squad.pendingSource(),
        // Read at the call, so a kind taken out of the setting meanwhile is not approved.
        kinds: kindsNow,
        audit: { record: (_source, action, ok, details, error) => host?.audit?.(action, ok, details ?? {}, error) },
        // Only a call tagged as a Remote SDLC Review session skips the dialog: there the client's Allow-once prompt is the yes.
        // Never deferred to xdev_confirm, whatever confirmIn says.
        ...(caller?.review === true ? {} : {
          confirm: items => {
            // xdevAi.squad.autoApprove is the yes, except for a merge and a stage that needs a person. No person is named then.
            const { autoApprove, requirementsWait = false, workflow } = squad.snapshot();
            if (autoApprove && !items.some(item => item.kind === 'merge' || (item.kind === 'stage' && workflow && whyPerson(squad, workflow, requirementsWait)))) {
              origin.auto = true;
              return Promise.resolve(true);
            }
            return confirm(`Approve all (${items.length})?`, listed.get(store)?.get(id) ?? fallbackText(items), `Approve all (${items.length})`, signal);
          }
        })
      }, id, refs as string[], origin, signal, {
        count: typeof count === 'number' && Number.isInteger(count) ? count : -1,
        kinds: Array.isArray(kinds) ? kinds.map(String) : ['?']
      });
      // A confirmation that waits for the yes of something the batch approved is closed, so that answering it later does nothing twice.
      squad.batchApplied(result.results);
      // Done means something was approved or started; a batch where every item was refused or failed is not done.
      return { done: !result.refused && !result.error && result.summary.approved + result.summary.started > 0, ...result };
    }, ['snapshot', 'refs', 'count', 'kinds'])
  ];
}
