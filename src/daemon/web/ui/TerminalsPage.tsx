import { useEffect, useState, type ReactNode } from 'react';
import { Button, EmptyState, PageHeader, TabStrip, Tag, type TabItem } from '@xdev-asia/ui';
import type { PublicTerminalInfo, TerminalsAnswer } from '../api-types';
import { Boundary, ConfirmDialog, Loaded, notify, useApi, useLoad, type ConfirmRequest } from './common';
import { TerminalView } from './TerminalView';

export type EventsListener = (event: Record<string, unknown>) => void;

export interface TerminalsPageProps {
  /** The terminal to show; the first one when it is not listed. */
  selected: string | undefined;
  onSelect: (terminal: string) => void;
  /** The daemon's `events` channel; returns the function that stops listening. */
  subscribe: (listener: EventsListener) => () => void;
  onOpenAccounts: () => void;
}

export function TerminalsPage({ selected, onSelect, subscribe, onOpenAccounts }: TerminalsPageProps): ReactNode {
  const api = useApi();
  const { state, reload } = useLoad(() => api.get<TerminalsAnswer>('/api/terminals'), []);
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const shown = state.status === 'ready' ? (state.data.terminals.find(terminal => terminal.id === selected) ?? state.data.terminals[0])?.id : undefined;

  useEffect(() => subscribe(event => {
    const type = event.type;
    if (type === 'terminal.opened' || type === 'terminal.exited' || type === 'terminal.closed') reload();
    // Activity in a terminal that is not shown marks its tab; the mark clears when the tab is shown.
    if (type === 'terminal.activity' && typeof event.terminal === 'string' && event.terminal !== shown) {
      const id = event.terminal;
      setUnread(current => (current.has(id) ? current : new Set(current).add(id)));
    }
  }), [subscribe, reload, shown]);

  useEffect(() => {
    if (shown) setUnread(current => { if (!current.has(shown)) return current; const next = new Set(current); next.delete(shown); return next; });
  }, [shown]);

  function askClose(terminal: PublicTerminalInfo): void {
    setConfirm({
      title: `Close ${terminal.name}?`,
      body: <p>The program in {terminal.name} is stopped and its screen and scrollback are gone. This cannot be undone.</p>,
      confirmLabel: 'Close terminal',
      danger: true,
      async run() {
        await api.post('/api/terminals/close', { terminal: terminal.id });
        notify('Terminal closed.');
        reload();
      }
    });
  }

  return (
    <>
      <PageHeader title="Terminals" description="The terminals the daemon keeps running. They stay open when you close this page." />
      <Loaded state={state} reload={reload} what="terminals">
        {({ terminals }) => {
          if (!terminals.length) {
            return (
              <EmptyState
                size="center" icon="terminal" title="No terminals open"
                hint="Open one from an account, in one of your projects."
                actions={<Button variant="primary" icon="accounts" onClick={onOpenAccounts}>Open a terminal</Button>}
              />
            );
          }
          const current = terminals.find(terminal => terminal.id === shown) ?? terminals[0];
          const tabs: TabItem[] = terminals.map(terminal => ({
            id: terminal.id, name: terminal.name, state: terminal.exited ? 'exited' : 'idle', unread: unread.has(terminal.id)
          }));
          return (
            <div className="app-stack">
              <TabStrip
                label="Open terminals" tabs={tabs} selected={current.id} onAdd={false}
                onSelect={onSelect} onClose={id => { const terminal = terminals.find(item => item.id === id); if (terminal) askClose(terminal); }}
              />
              <div className="app-term-head">
                <span className="app-tags">
                  <Tag>{`${current.cols} × ${current.rows}`}</Tag>
                  {current.exited ? <Tag tone="warn">Ended</Tag> : null}
                </span>
                <Button size="sm" variant="secondary" icon="close" onClick={() => askClose(current)}>Close terminal</Button>
              </div>
              <Boundary key={current.id} what="terminal view"><TerminalView terminal={current} /></Boundary>
            </div>
          );
        }}
      </Loaded>
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
