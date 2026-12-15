import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppShell, Banner, BrandMark, EmptyState, NavList, ServiceStatus, Spinner, ThemeSwitch, Toaster,
  applyTheme, resolveTheme, systemPrefersDark, watchSystemTheme, type ThemePreference
} from '@xdev-asia/ui';
import { browserEnv, connectEvents, createApi, DaemonLink, storageKey, startSession, type EventsState, type SessionStart } from '../session';
import { AccountsPage } from './AccountsPage';
import { ApiContext, Boundary } from './common';
import { ProjectsPage } from './ProjectsPage';
import { SettingsPage } from './SettingsPage';
import { TerminalsPage, type EventsListener } from './TerminalsPage';

type Page = 'terminals' | 'accounts' | 'projects' | 'settings';

const pages: Array<{ id: Page; label: string; icon: 'terminal' | 'accounts' | 'folder' | 'settings' }> = [
  { id: 'terminals', label: 'Terminals', icon: 'terminal' },
  { id: 'accounts', label: 'Accounts', icon: 'accounts' },
  { id: 'projects', label: 'Projects', icon: 'folder' },
  { id: 'settings', label: 'Settings', icon: 'settings' }
];

const themeKey = 'xdev.theme';

/** The theme preference, kept in localStorage (per origin); `data-theme` on the root follows it, and the system when set to `system`. */
function useTheme(): [ThemePreference, (value: ThemePreference) => void] {
  const [preference, setPreference] = useState<ThemePreference>(() => {
    try {
      const stored = localStorage.getItem(themeKey);
      return stored === 'dark' || stored === 'light' || stored === 'system' ? stored : 'dark';
    } catch { return 'dark'; }
  });
  useEffect(() => {
    const paint = (dark: boolean) => applyTheme(document.documentElement, resolveTheme(preference, dark));
    paint(systemPrefersDark(window.matchMedia.bind(window)));
    if (preference !== 'system') return;
    return watchSystemTheme(window.matchMedia.bind(window), paint);
  }, [preference]);
  const choose = useCallback((value: ThemePreference) => {
    setPreference(value);
    try { localStorage.setItem(themeKey, value); } catch { /* private mode: the choice lasts for this visit */ }
  }, []);
  return [preference, choose];
}

const connectionStatus: Record<EventsState, { tone: 'ok' | 'warn' | 'danger' | 'neutral'; label: string }> = {
  connecting: { tone: 'neutral', label: 'Connecting' },
  open: { tone: 'ok', label: 'Connected' },
  reconnecting: { tone: 'warn', label: 'Reconnecting' },
  'signed-out': { tone: 'danger', label: 'Signed out' },
  unproven: { tone: 'danger', label: 'Daemon not proven' }
};

function SignedOut({ start }: { start: Exclude<SessionStart, { status: 'ready' }> }): ReactNode {
  return (
    <main className="app-center">
      <EmptyState
        size="center" icon="lock" headingLevel={1}
        title={start.status === 'unproven' ? 'This port did not prove it is your daemon' : 'Sign in with xdev-ai open'}
        hint="Run xdev-ai open in a terminal. It opens this page with a one-time code."
      />
      {start.status === 'unproven' ? <Banner tone="danger" title="The session was not sent">{start.message}</Banner> : <p className="app-muted">{start.message}</p>}
    </main>
  );
}

function Shell({ session, onEnded }: { session: Extract<SessionStart, { status: 'ready' }>['session']; onEnded: (start: Exclude<SessionStart, { status: 'ready' }>) => void }): ReactNode {
  const env = useMemo(browserEnv, []);
  const [page, setPage] = useState<Page>('terminals');
  const [navOpen, setNavOpen] = useState(false);
  const [terminal, setTerminal] = useState<string | undefined>(undefined);
  const [connection, setConnection] = useState<EventsState>('connecting');
  const [theme, setTheme] = useTheme();
  const [version, setVersion] = useState('');
  const listeners = useRef(new Set<EventsListener>());
  // One link for the API and the events socket: a reconnect or a failed call makes the next call prove the daemon first.
  const link = useMemo(() => new DaemonLink(), []);
  const api = useMemo(
    () => createApi(env, session, () => onEnded({ status: 'signed-out', message: 'Your session ended. Run xdev-ai open.' }), link),
    [env, session, onEnded, link]
  );

  useEffect(() => {
    const events = connectEvents(env, session, {
      onState(state) {
        setConnection(state);
        if (state === 'signed-out') onEnded({ status: 'signed-out', message: 'Your session ended. Run xdev-ai open.' });
        if (state === 'unproven') onEnded({ status: 'unproven', message: 'The program on this port could not prove it is your xDev AI daemon. The session was not sent. Run xdev-ai open.' });
      },
      onMessage(message) {
        if (message.channel === 'events') for (const listener of listeners.current) listener(message);
      }
    }, link);
    return () => events.close();
  }, [env, session, onEnded, link]);

  useEffect(() => {
    let live = true;
    api.get<{ version?: string }>('/api/status').then(status => { if (live && status.version) setVersion(status.version); }, () => undefined);
    return () => { live = false; };
  }, [api]);

  const subscribe = useCallback((listener: EventsListener) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  const signOut = useCallback(async (everywhere: boolean) => {
    await api.post(everywhere ? '/api/session/end-all' : '/api/session/end');
    env.storage.removeItem(storageKey);
    onEnded({ status: 'signed-out', message: 'Signed out. Run xdev-ai open to sign in again.' });
  }, [api, env, onEnded]);

  const status = connectionStatus[connection];
  const choose = (next: Page) => { setPage(next); setNavOpen(false); };

  return (
    <ApiContext.Provider value={api}>
      <AppShell
        navOpen={navOpen} onNavOpenChange={setNavOpen}
        brand={<><BrandMark size={20} /><span>xDev AI</span></>}
        nav={<NavList title="Pages" value={page} onSelect={id => choose(id as Page)} items={pages.map(item => ({ id: item.id, label: item.label, icon: item.icon }))} />}
        navFooter={<ServiceStatus tone={status.tone} label={status.label} detail={version ? `v${version}` : undefined} />}
        actions={<ThemeSwitch variant="icons" value={theme} onChange={setTheme} />}
      >
        <Boundary key={page} what={`${page} page`}>
        {page === 'terminals' ? (
          <TerminalsPage selected={terminal} onSelect={setTerminal} subscribe={subscribe} onOpenAccounts={() => choose('accounts')} />
        ) : page === 'accounts' ? (
          <AccountsPage onOpened={id => { setTerminal(id); choose('terminals'); }} />
        ) : page === 'projects' ? (
          <ProjectsPage />
        ) : (
          <SettingsPage onSignOut={signOut} />
        )}
        </Boundary>
      </AppShell>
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
