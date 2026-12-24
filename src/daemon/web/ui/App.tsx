import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppShell, Banner, BrandMark, EmptyState, NavList, ServiceStatus, Spinner, ThemeSwitch, Toaster,
  applyTheme, resolveTheme, systemPrefersDark, watchSystemTheme, type ThemePreference
} from '@xdev-asia/ui';
import { browserEnv, connectEvents, createApi, DaemonLink, sessionTexts, storageKey, startSession, type EventsState, type SessionStart } from '../session';
import { AccountsPage } from './AccountsPage';
import { ApiContext, Boundary } from './common';
import { LinkContext, type LinkListener } from './link';
import { ProjectsPage } from './ProjectsPage';
import { SettingsPage } from './SettingsPage';
import { TerminalsPage, type EventsListener } from './TerminalsPage';
import { UiDialogs } from './UiDialogs';
import { ViewPage } from './ViewFrame';

type Page = 'squad' | 'board' | 'terminals' | 'accounts' | 'projects' | 'settings';

const pages: Array<{ id: Page; label: string; icon: 'agents' | 'board' | 'terminal' | 'accounts' | 'folder' | 'settings' }> = [
  { id: 'squad', label: 'Squad', icon: 'agents' },
  { id: 'board', label: 'Board', icon: 'board' },
  { id: 'terminals', label: 'Terminals', icon: 'terminal' },
  { id: 'accounts', label: 'Accounts', icon: 'accounts' },
  { id: 'projects', label: 'Projects', icon: 'folder' },
  { id: 'settings', label: 'Settings', icon: 'settings' }
];

const themeKey = 'xdev.theme';
const projectKey = 'xdev.project';

/** The project the Squad and the Board showed last, on this browser. */
function useProject(): [string | undefined, (path: string) => void] {
  const [project, setProject] = useState<string | undefined>(() => { try { return localStorage.getItem(projectKey) ?? undefined; } catch { return undefined; } });
  const choose = useCallback((path: string) => {
    setProject(path);
    try { localStorage.setItem(projectKey, path); } catch { /* private mode: the choice lasts for this visit */ }
  }, []);
  return [project, choose];
}

/** The theme preference, kept in localStorage (per origin); `data-theme` on the root follows it, and the system when set to `system`. */
function useTheme(): [ThemePreference, (value: ThemePreference) => void, 'dark' | 'light'] {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try {
      const stored = localStorage.getItem(themeKey);
      return stored === 'dark' || stored === 'light' || stored === 'system' ? stored : 'dark';
    } catch { return 'dark'; }
  });
  const [painted, setPainted] = useState<'dark' | 'light'>(() => resolveTheme(preference, systemPrefersDark(window.matchMedia.bind(window))));
  useEffect(() => {
    const paint = (dark: boolean) => { const theme = resolveTheme(preference, dark); applyTheme(document.documentElement, theme); setPainted(theme); };
    paint(systemPrefersDark(window.matchMedia.bind(window)));
    if (preference !== 'system') return;
    return watchSystemTheme(window.matchMedia.bind(window), paint);
  }, [preference]);
  const choose = useCallback((value: ThemePreference) => {
    setPreference(value);
    try { localStorage.setItem(themeKey, value); } catch { /* private mode: the choice lasts for this visit */ }
  }, []);
  return [preference, choose, painted];
}

const connectionStatus: Record<EventsState, { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  connecting: { tone: 'neutral', label: 'Connecting' },
  open: { tone: 'ok', label: 'Connected' },
  reconnecting: { tone: 'warn', label: 'Reconnecting' },
  'signed-out': { tone: 'danger', label: 'Signed out' },
  unproven: { tone: 'danger', label: 'Daemon not proven' }
};

function SignedOut({ start }: { start: Exclude<SessionStart, { status: 'ready' }> }): ReactNode {
  const texts = sessionTexts(navigator.userAgent);
  return (
    <main className="app-center">
      <EmptyState
        size="center" icon="lock" headingLevel={1}
        title={start.status === 'unproven' ? 'This port did not prove it is your daemon' : texts.signInTitle}
        hint={texts.signInHint}
      />
      {start.status === 'unproven' ? <Banner tone="danger" title="The session was not sent">{start.message}</Banner> : <p className="app-muted">{start.message}</p>}
    </main>
  );
}

function Shell({ session, onEnded }: { session: Extract<SessionStart, { status: 'ready' }>['session']; onEnded: (start: Exclude<SessionStart, { status: 'ready' }>) => void }): ReactNode {
  const env = useMemo(browserEnv, []);
  const texts = sessionTexts(env.userAgent);
  const [page, setPage] = useState<Page>('terminals');
  const [navOpen, setNavOpen] = useState(false);
  const [terminal, setTerminal] = useState<string | undefined>(undefined);
  const [connection, setConnection] = useState<EventsState>('connecting');
  const [theme, setTheme, painted] = useTheme();
  const [project, setProject] = useProject();
  /** The views opened so far: their frames stay while another page is shown. */
  const [opened, setOpened] = useState<ReadonlySet<Page>>(new Set());
  /** What the daemon asked a page to show when it sent the person there. */
  const [request, setRequest] = useState<{ count: number; add?: boolean; query?: string; project?: string }>({ count: 0 });
  const [connections, setConnections] = useState(0);
  const linkListeners = useRef(new Set<LinkListener>());
  const events = useRef<ReturnType<typeof connectEvents> | undefined>(undefined);
  const [version, setVersion] = useState('');
  const listeners = useRef(new Set<EventsListener>());
  // One link for the API and the events socket: a reconnect or a failed call makes the next call prove the daemon first.
  const link = useMemo(() => new DaemonLink(), []);
  const api = useMemo(
    () => createApi(env, session, () => onEnded({ status: 'signed-out', message: texts.sessionEnded }), link),
    [env, session, onEnded, link, texts]
  );

  useEffect(() => {
    const connected = connectEvents(env, session, {
      onState(state) {
        setConnection(state);
        if (state === 'open') setConnections(count => count + 1);
        if (state === 'signed-out') onEnded({ status: 'signed-out', message: texts.sessionEnded });
        if (state === 'unproven') onEnded({ status: 'unproven', message: texts.unproven });
      },
      onMessage(message) {
        if (message.channel === 'events') for (const listener of listeners.current) listener(message);
        else for (const listener of linkListeners.current) listener(message);
      }
    }, link);
    events.current = connected;
    return () => connected.close();
  }, [env, session, onEnded, link, texts]);

  useEffect(() => {
    let live = true;
    api.get<{ version?: string }>('/api/status').then(status => { if (live && status.version) setVersion(status.version); }, () => undefined);
    return () => { live = false; };
  }, [api]);

  const subscribe = useCallback((listener: EventsListener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  const pageLink = useMemo(() => ({
    connection: connections,
    send(message: Record<string, unknown>) { events.current?.send(message); },
    subscribe(listener: LinkListener) {
      linkListeners.current.add(listener);
      return () => { linkListeners.current.delete(listener); };
    }
  }), [connections]);

  const signOut = useCallback(async (everywhere: boolean) => {
    await api.post(everywhere ? '/api/session/end-all' : '/api/session/end');
    env.storage.removeItem(storageKey);
    onEnded({ status: 'signed-out', message: texts.signedOutByUser });
  }, [api, env, onEnded, texts]);

  const status = connectionStatus[connection];
  const choose = (next: Page) => {
    setPage(next);
    setNavOpen(false);
    if (next === 'squad' || next === 'board') setOpened(current => (current.has(next) ? current : new Set(current).add(next)));
  };
  const goTo = (message: Record<string, unknown>) => {
    const next = pages.find(({ id }) => id === message.page)?.id;
    if (!next) return;
    const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
    if (text(message.project) && (next === 'squad' || next === 'board')) setProject(text(message.project)!);
    if (text(message.terminal)) setTerminal(text(message.terminal));
    setRequest(({ count }) => ({ count: count + 1, add: message.add === true, query: text(message.query), project: text(message.project) }));
    choose(next);
  };

  return (
    <ApiContext.Provider value={api}>
    <LinkContext.Provider value={pageLink}>
      <AppShell
        navOpen={navOpen} onNavOpenChange={setNavOpen}
        brand={<><BrandMark size={20} /><span>xDev AI</span></>}
        nav={<NavList title="Pages" value={page} onSelect={id => { setRequest(({ count }) => ({ count })); choose(id as Page); }} items={pages.map(item => ({ id: item.id, label: item.label, icon: item.icon }))} />}
        navFooter={<ServiceStatus tone={status.tone} label={status.label} detail={version ? `v${version}` : undefined} />}
        actions={<ThemeSwitch variant="icons" value={theme} onChange={setTheme} />}
      >
        {(['squad', 'board'] as const).filter(view => opened.has(view)).map(view => (
          <Boundary key={view} what={`${view} page`}>
            <ViewPage view={view} shown={page === view} project={project} onProject={setProject} theme={painted} onOpenProjects={() => choose('projects')} />
          </Boundary>
        ))}
        <Boundary key={`${page}:${request.count}`} what={`${page} page`}>
        {page === 'squad' || page === 'board' ? null : page === 'terminals' ? (
          <TerminalsPage selected={terminal} onSelect={setTerminal} subscribe={subscribe} onOpenAccounts={() => choose('accounts')} />
        ) : page === 'accounts' ? (
          <AccountsPage startAdding={request.add} onOpened={id => { setTerminal(id); choose('terminals'); }} />
        ) : page === 'projects' ? (
          <ProjectsPage />
        ) : (
          <SettingsPage onSignOut={signOut} signInAgain={texts.signInAgain} startQuery={request.query} startProject={request.project} />
        )}
        </Boundary>
      </AppShell>
      <UiDialogs onNavigate={goTo} />
    </LinkContext.Provider>
    </ApiContext.Provider>
  );
}

export function App(): ReactNode {
  const [start, setStart] = useState<SessionStart | undefined>(undefined);
  useTheme(); // paints the stored theme on the sign-in screen too; the shell's switch changes it
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void startSession(browserEnv()).then(setStart);
  }, []);
  // The first sign-out message wins: a second call (the socket and the API both see a refused secret) changes nothing.
  const ended = useCallback((next: Exclude<SessionStart, { status: 'ready' }>) => setStart(current => (current && current.status !== 'ready' ? current : next)), []);
  return (
    <>
      {!start ? (
        <main className="app-center"><Spinner size="md" label="Starting" /></main>
      ) : start.status === 'ready' ? (
        <Shell session={start.session} onEnded={ended} />
      ) : (
        <SignedOut start={start} />
      )}
      <Toaster />
    </>
  );
}
