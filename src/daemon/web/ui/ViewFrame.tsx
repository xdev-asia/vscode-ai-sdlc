import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, EmptyState, PageHeader, Select } from '@xdev-asia/ui';
import type { ProjectsAnswer } from '../api-types';
import { answerType, passes, type FrameView } from '../view-messages';
import { Loaded, useApi, useLoad } from './common';
import { useLink } from './link';

/** What `setState` of a view kept, for the next time its frame loads (a tab of the Squad view, a role). */
const kept = new Map<string, string>();
/** A state longer than this is not kept: it travels in the fragment of the frame's address. */
const stateLimit = 4096;

const lost = 'The connection to xDev AI was lost before this ended. It may still have been done: look at it before you try again.';

const titles: Record<FrameView, string> = { squad: 'Squad', board: 'Board' };

/**
 * A reused view in a sandboxed frame without an origin of its own (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 7.2). It reaches the
 * daemon only through here: a message counts when it comes from this frame's window and its type is on the list.
 */
export function ViewFrame({ view, project, shown, theme }: { view: FrameView; project: string; shown: boolean; theme: 'dark' | 'light' }): ReactNode {
  const { send, subscribe, connection } = useLink();
  const frame = useRef<HTMLIFrameElement>(null);
  const loaded = useRef(false);
  const visible = useRef(false);
  /** Tells the answers to this frame from those to an earlier one of the same project. */
  const [id] = useState(() => Math.random().toString(36).slice(2));
  /** The answers the view waits for; it lets the person do nothing else until they come. */
  const waiting = useRef(new Set<string>());
  /** The task the Board follows: the daemon forgets it when the view is hidden. */
  const watched = useRef<object | undefined>(undefined);
  const [error, setError] = useState('');
  const key = `${view}:${project}`;
  // The address is made once: a change would load the frame again.
  const [address] = useState(() => `/view/${view}#${new URLSearchParams({ theme, ...(kept.has(key) ? { state: kept.get(key)! } : {}) })}`);
  const channel = `view:${view}`;

  /** Ends what the view waits for when its answer cannot come any more. */
  const release = useRef((error: string) => {
    for (const type of waiting.current) frame.current?.contentWindow?.postMessage({ xdev: 'message', message: { type, error } }, '*');
    waiting.current.clear();
  }).current;
  useEffect(() => () => release(lost), [connection, release]);

  // Each new connection is a new page for the daemon, so it is told again what this one shows.
  useEffect(() => {
    if (!shown || !connection) return;
    visible.current = true;
    setError('');
    send({ channel, type: 'visible', project, visible: true });
    if (loaded.current) for (const message of [{ type: 'ready' }, watched.current]) if (message) send({ channel, type: 'message', project, frame: id, message });
    return () => {
      visible.current = false;
      send({ channel, type: 'visible', project, visible: false });
    };
  }, [shown, connection, channel, project, id, send]);

  // A layout effect: it listens before the browser goes on with the frame, so no message of the view is missed.
  useLayoutEffect(() => {
    const fromFrame = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow || !event.data) return;
      if (event.data.xdev === 'state') {
        const state = JSON.stringify(event.data.state ?? null);
        if (state.length <= stateLimit) kept.set(key, state);
        return;
      }
      const message = event.data.message;
      if (event.data.xdev !== 'view' || !passes(view, message)) return;
      if (message.type === 'ready') loaded.current = true;
      if (message.type === 'watch' || message.type === 'unwatch') watched.current = message.type === 'watch' ? message : undefined;
      if (!visible.current) return;
      const answer = answerType(view, message);
      if (answer) waiting.current.add(answer);
      send({ channel, type: 'message', project, frame: id, message });
    };
    window.addEventListener('message', fromFrame);
    const stop = subscribe(message => {
      if (message.channel !== channel || message.project !== project) return;
      if (message.type === 'failed') {
        setError(String(message.error));
        release(String(message.error));
      }
      if (message.type !== 'message' || (message.frame !== undefined && message.frame !== id)) return;
      waiting.current.delete(String((message.message as { type?: unknown }).type));
      frame.current?.contentWindow?.postMessage({ xdev: 'message', message: message.message }, '*');
    });
    return () => { window.removeEventListener('message', fromFrame); stop(); };
  }, [view, channel, project, key, id, send, subscribe, release]);

  useEffect(() => { frame.current?.contentWindow?.postMessage({ xdev: 'theme', theme }, '*'); }, [theme]);

  return (
    <>
      {error ? <Banner tone="danger" title={`The ${titles[view]} of this project did not open`}>{error}</Banner> : null}
      <iframe ref={frame} className="app-view" title={titles[view]} sandbox="allow-scripts allow-forms" src={address} />
    </>
  );
}

const descriptions: Record<FrameView, string> = {
  squad: 'Lead plans a request, and workers build, review and test it in a worktree of the project.',
  board: 'The tasks of the Squad of this project, and of your team when it shares its board.'
};

/** The page of a view: the project it is for, and its frame. It stays in the page while another one is shown, so a text that was typed stays too. */
export function ViewPage({ view, shown, project, onProject, theme, onOpenProjects }: {
  view: FrameView;
  shown: boolean;
  project: string | undefined;
  onProject: (path: string) => void;
  theme: 'dark' | 'light';
  onOpenProjects: () => void;
}): ReactNode {
  const api = useApi();
  const { state, reload } = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  // Another page may have added a project, or changed its trust.
  useEffect(() => { if (shown) reload(); }, [shown, reload]);
  return (
    <div hidden={!shown}>
      <Loaded state={state} reload={reload} what="projects">
        {({ projects }) => {
          const usable = projects.filter(({ missing }) => !missing);
          const current = usable.find(({ path }) => path === project) ?? usable[0];
          if (!current) {
            return (
              <EmptyState
                size="center" icon="folder" title="No project to show" hint={`The ${titles[view]} belongs to a project. Add the folder of your repository first.`}
                actions={<Button variant="primary" onClick={onOpenProjects}>Open Projects</Button>}
              />
            );
          }
          return (
            <>
              <PageHeader
                title={titles[view]} description={descriptions[view]}
                actions={<Select aria-label="Project" icon="folder" value={current.path} onChange={event => onProject(event.target.value)} options={usable.map(({ path, name }) => ({ value: path, label: name }))} />}
              />
              <div className="app-stack">
                {current.trusted ? null : (
                  <Banner tone="warn" title={`${current.name} is not trusted`} action={<Button onClick={onOpenProjects}>Open Projects</Button>}>
                    You can look at it. Squad starts nothing here until you trust it, and its own settings and MCP server are off.
                  </Banner>
                )}
                <ViewFrame key={current.path} view={view} project={current.path} shown={shown} theme={theme} />
              </div>
            </>
          );
        }}
      </Loaded>
    </div>
  );
}
