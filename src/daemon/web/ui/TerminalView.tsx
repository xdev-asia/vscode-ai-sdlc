import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import { Banner, Button, IconButton, SearchInput, onThemeChange, readThemeColors } from '@xdev-asia/ui';
import type { PublicTerminalInfo, TerminalsAnswer, TicketAnswer } from '../api-types';
import { sanitizePaste } from '../paste';
import { b64url } from '../session';
import { linkTarget, parseStreamMessage, sameSize, sizeMessage, sizeToApply, streamAddress, streamProtocols, usableSize, type TerminalSize } from '../terminal-stream';
import { messageOf, notify, useApi } from './common';

type Connection = 'connecting' | 'live' | 'closed' | 'exited';

const themeTokens = ['--bg-0', '--text-1', '--accent', '--font-mono'] as const;

/** The colours of the terminal from the page's tokens, so it follows the dark and light theme. A value xterm cannot read is left out. */
function terminalTheme(root: Element): { background?: string; foreground?: string; cursor?: string; cursorAccent?: string; selectionBackground?: string } {
  const colors = readThemeColors(root, themeTokens);
  const hex = (value: string | undefined) => (value && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : undefined);
  const background = hex(colors['--bg-0']), foreground = hex(colors['--text-1']), accent = hex(colors['--accent']);
  return {
    ...(background ? { background, cursorAccent: background } : {}), ...(foreground ? { foreground } : {}),
    ...(accent ? { cursor: accent, selectionBackground: `${accent}66` } : {})
  };
}

/**
 * One terminal of the pty host shown with xterm.js (spec part 3.5): a ticket from the daemon, a WebSocket to port Q at
 * `/term/<id>`, binary frames out, input and the size in. Only a shown terminal has a stream; closing the view closes it.
 */
export function TerminalView({ terminal }: { terminal: PublicTerminalInfo }): ReactNode {
  const api = useApi();
  const host = useRef<HTMLDivElement>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [detail, setDetail] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const tools = useRef<{ term: Terminal; search: SearchAddon } | undefined>(undefined);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    setConnection('connecting');
    setDetail('');
    const term = new Terminal({
      cursorBlink: true, scrollback: 5_000, allowProposedApi: false,
      cols: terminal.cols, rows: terminal.rows,
      fontFamily: readThemeColors(element, themeTokens)['--font-mono'] || 'monospace', fontSize: 13,
      theme: terminalTheme(element)
    });
    const fit = new FitAddon(), search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(new WebLinksAddon((_event, uri) => {
      // Program output is not trusted: only an http: or https: address is opened (not javascript:, data:, file:, and so on).
      const target = linkTarget(uri);
      if (target) window.open(target, '_blank', 'noopener,noreferrer');
    }));
    term.open(element);
    tools.current = { term, search };

    const hostname = location.hostname;
    const tab = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const encoder = new TextEncoder();
    let socket: WebSocket | undefined, dead = false, proposed: TerminalSize | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, settle: ReturnType<typeof setTimeout> | undefined;

    const local = (): TerminalSize => ({ cols: term.cols, rows: term.rows });
    const open = () => socket?.readyState === WebSocket.OPEN;

    /** Reads the terminal's size from the list: the pty host does not tell the tab that proposed it (see `sizeToApply`). */
    const follow = () => {
      clearTimeout(settle);
      settle = setTimeout(() => {
        api.get<TerminalsAnswer>('/api/terminals').then(answer => {
          const listed = answer.terminals.find(item => item.id === terminal.id);
          const next = dead ? undefined : sizeToApply(listed, local());
          if (next) term.resize(next.cols, next.rows);
        }, () => undefined);
      }, 150);
    };

    const propose = () => {
      const size = usableSize(fit.proposeDimensions());
      if (!size || !open()) return;
      if (!sameSize(size, proposed)) { socket!.send(sizeMessage(size)); proposed = size; }
      if (!sameSize(size, local())) follow();
    };

    const refit = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(propose, 100); });
    refit.observe(element);

    // Input is UTF-8 bytes. The tab that types last owns the size, so its proposal goes first.
    const send = (bytes: Uint8Array) => {
      if (!open()) return;
      propose();
      socket!.send(bytes);
    };
    const disposables = [
      term.onData(data => send(encoder.encode(data))),
      term.onBinary(data => send(Uint8Array.from(data, char => char.charCodeAt(0))))
    ];

    // Paste: the end-of-paste mark is removed and a paste over 1 MB is refused, before xterm.js brackets and sends it.
    const onPaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const result = sanitizePaste(event.clipboardData?.getData('text/plain') ?? '');
      if (!result.ok) { notify('The paste was not sent.', 'danger', result.reason); return; }
      if (result.text) term.paste(result.text);
    };
    term.element?.addEventListener('paste', onPaste, true);

    const unTheme = onThemeChange(document.documentElement, () => { term.options.theme = terminalTheme(element); });

    function handleText(text: string): void {
      const message = parseStreamMessage(text);
      if (!message) return;
      if (message.type === 'screen') {
        // The mirror's screen at its size, then live frames from exactly where it ends.
        term.reset();
        term.resize(message.cols, message.rows);
        term.write(message.data);
        follow();
      } else if (message.type === 'size') {
        term.resize(message.cols, message.rows);
      } else if (message.type === 'exit') {
        setConnection('exited');
        setDetail(message.code === undefined ? 'The program ended.' : `The program ended with code ${message.code}.`);
      } else {
        notify('The terminal reported an error.', 'danger', message.message);
      }
    }

    void (async () => {
      let ticket: TicketAnswer;
      try {
        ticket = await api.post<TicketAnswer>('/api/terminals/ticket', { terminal: terminal.id, tab });
      } catch (error) {
        if (!dead) { setConnection('closed'); setDetail(messageOf(error)); }
        return;
      }
      if (dead) return;
      const opened = new WebSocket(streamAddress(hostname, ticket.port, terminal.id), streamProtocols(ticket.ticket));
      opened.binaryType = 'arraybuffer';
      socket = opened;
      opened.onopen = () => { setConnection(current => (current === 'exited' ? current : 'live')); propose(); };
      opened.onmessage = event => {
        if (typeof event.data === 'string') handleText(event.data);
        else term.write(new Uint8Array(event.data as ArrayBuffer));
      };
      opened.onclose = () => {
        if (dead) return;
        setConnection(current => (current === 'exited' ? current : 'closed'));
        setDetail(current => current || 'The connection to the terminal ended.');
      };
    })();

    return () => {
      dead = true;
      clearTimeout(timer);
      clearTimeout(settle);
      refit.disconnect();
      unTheme();
      term.element?.removeEventListener('paste', onPaste, true);
      for (const disposable of disposables) disposable.dispose();
      try { socket?.close(); } catch { /* already closed */ }
      tools.current = undefined;
      term.dispose();
    };
  }, [terminal.id, attempt, api]);

  const find = (backwards: boolean, incremental = false) => {
    const current = tools.current;
    if (!current || !query) return;
    if (backwards) current.search.findPrevious(query);
    else current.search.findNext(query, { incremental });
  };

  return (
    <div className="app-term">
      <div className="app-term-bar">
        <SearchInput
          size="sm" value={query} placeholder="Find in the terminal" aria-label="Find in the terminal"
          onChange={event => { setQuery(event.target.value); if (event.target.value) tools.current?.search.findNext(event.target.value, { incremental: true }); }}
          onClear={() => setQuery('')}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); find(event.shiftKey); } }}
        />
        <IconButton icon="arrow-up" size="sm" label="Previous match" onClick={() => find(true)} />
        <IconButton icon="arrow-down" size="sm" label="Next match" onClick={() => find(false)} />
      </div>
      {connection === 'closed' ? (
        <Banner tone="warn" title="This terminal is not connected" action={<Button variant="secondary" onClick={() => setAttempt(value => value + 1)}>Reconnect</Button>}>
          {detail}
        </Banner>
      ) : null}
      {connection === 'exited' ? <Banner tone="info" title="This terminal has ended">{detail} Close it when you are done reading.</Banner> : null}
      <div ref={host} className="app-term-host" role="region" aria-label={`Terminal ${terminal.name}`} aria-busy={connection === 'connecting'} />
    </div>
  );
}
