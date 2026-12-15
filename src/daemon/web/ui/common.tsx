import { Component, createContext, useCallback, useContext, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { Banner, Button, Dialog, Spinner, toast } from '@xdev-asia/ui';
import type { Api } from '../session';

/** The daemon's API with the session secret; provided once the page is signed in. */
export const ApiContext = createContext<Api | undefined>(undefined);

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error('The API is used before the page is signed in.');
  return api;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A short confirmation after a change ("Project added."); one sentence, past tense. */
export function notify(message: string, tone: 'ok' | 'danger' | 'warn' = 'ok', description?: string): void {
  toast(message, { tone, ...(description ? { description } : {}) });
}

/** A part of the page that throws shows a message and a way to try again, and the rest of the page keeps working. */
export class Boundary extends Component<{ what: string; children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`${this.props.what} failed`, error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Banner tone="danger" title={`The ${this.props.what} failed`} action={<Button variant="secondary" onClick={() => this.setState({ error: undefined })}>Try again</Button>}>
        {error.message}
      </Banner>
    );
  }
}

export type Load<T> ={ status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: T };

/**
 * One read of the API. A reload keeps the data on screen until the new answer comes; a change of `deps` starts from loading.
 * `load` is read when it runs, so it may close over the latest state.
 */
export function useLoad<T>(load: () => Promise<T>, deps: readonly unknown[]): { state: Load<T>; reload: () => void; set: (data: T) => void } {
  const [state, setState] = useState<Load<T>>({ status: 'loading' });
  const [tick, setTick] = useState(0);
  const latest = useRef(load);
  latest.current = load;
  const key = JSON.stringify(deps);
  const seen = useRef(key);
  useEffect(() => {
    let live = true;
    if (seen.current !== key) {
      seen.current = key;
      setState({ status: 'loading' });
    }
    latest.current().then(
      data => { if (live) setState({ status: 'ready', data }); },
      error => { if (live) setState({ status: 'error', message: messageOf(error) }); }
    );
    return () => { live = false; };
  }, [key, tick]);
  const reload = useCallback(() => setTick(value => value + 1), []);
  const set = useCallback((data: T) => setState({ status: 'ready', data }), []);
  return { state, reload, set };
}

/** The loading and error states of a page; the ready state (and its empty state) is the page's. */
export function Loaded<T>({ state, reload, what, children }: { state: Load<T>; reload: () => void; what: string; children: (data: T) => ReactNode }): ReactNode {
  if (state.status === 'loading') return <div className="app-pane"><Spinner size="md" label={`Loading ${what}`} /></div>;
  if (state.status === 'error') {
    return (
      <Banner tone="danger" title={`The ${what} did not load`} action={<Button variant="secondary" onClick={reload}>Try again</Button>}>
        {state.message}
      </Banner>
    );
  }
  return children(state.data);
}

export interface ConfirmRequest {
  title: string;
  body: ReactNode;
  /** The verb that repeats the title. */
  confirmLabel: string;
  danger?: boolean;
  run: () => Promise<void>;
}

/** A modal that names what the action does; its error stays in the dialog, so the person can read it and try again. */
export function ConfirmDialog({ request, onClose }: { request: ConfirmRequest; onClose: () => void }): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function confirm(): Promise<void> {
    setBusy(true);
    setError('');
    try {
      await request.run();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog
      modal alert={request.danger} tone={request.danger ? 'danger' : 'default'} title={request.title}
      confirmLabel={request.confirmLabel} busy={busy} onConfirm={() => { void confirm(); }} onCancel={onClose}
    >
      <div className="app-stack">
        {request.body}
        {error ? <Banner tone="danger" title="This did not work">{error}</Banner> : null}
      </div>
    </Dialog>
  );
}
