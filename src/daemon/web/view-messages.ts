/**
 * What a view frame may ask for (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 7.2). The page passes on only these types from a
 * frame, and the daemon checks them again: a script that got into a frame can do what its buttons do, and nothing else.
 */
export type FrameView = 'squad' | 'board';

export const viewMessageTypes: Readonly<Record<FrameView, readonly string[]>> = {
  squad: ['ready', 'workspace', 'mcp', 'project', 'squadChat', 'assignAll', 'save', 'handoff', 'copy', 'terminal', 'usage', 'run', 'stop'],
  board: ['ready', 'open', 'watch', 'unwatch', 'teamSettings', 'move', 'teamRequest', 'teamStage', 'teamSync', 'approveAll']
};

/** The type of the answer that ends a message: until it comes, the view lets the person do nothing else. Undefined for a message without one. */
export function answerType(view: FrameView, { type }: { type?: unknown }): string | undefined {
  if (view === 'board') return ['move', 'teamRequest', 'teamStage', 'teamSync', 'approveAll'].includes(type as string) ? 'moved' : undefined;
  if (type === 'ready') return undefined;
  return type === 'squadChat' ? 'chatSettled' : ['workspace', 'project', 'mcp'].includes(type as string) ? 'workspaceSettled' : 'settled';
}

export function passes(view: FrameView, message: unknown): message is { type: string } & Record<string, unknown> {
  return !!message && typeof message === 'object' && !Array.isArray(message) && viewMessageTypes[view].includes((message as { type?: unknown }).type as string);
}
