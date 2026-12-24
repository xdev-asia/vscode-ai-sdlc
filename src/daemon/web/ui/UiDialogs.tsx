import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Checkbox, Dialog, Field, SearchInput, Spinner } from '@xdev-asia/ui';
import { folded, lineDiff } from '../line-diff';
import { useLink } from './link';

/**
 * The dialogs of the `ui` channel (docs/specs/2026-12-18-standalone-phase-2-plan.md, part 6.2; the daemon's side is src/daemon/shell-ui.ts).
 * A dialog closes when the daemon says it is settled, so a refused answer stays on screen with the reason.
 */
interface UiRequest {
  id: string;
  project: { path: string; name: string };
  kind: string;
  // The payload of each kind is written by shell-ui.ts in the same build.
  payload: any;
  /** Its place in the order things came in. */
  order: number;
}

interface UiItem { label: string; description?: string; detail?: string }

type ShownView = { order: number; project?: { name: string }; title: string; truncated?: boolean } & ({ kind: 'text'; content: string; line?: number } | { kind: 'diff'; left: string; right: string });

interface DialogProps {
  request: UiRequest;
  /** Why the last answer was refused. */
  invalid: string | undefined;
  busy: boolean;
  answer(value: unknown): void;
  cancel(): void;
}

/** The titles of questions that came without one. */
const fallbackTitles: Record<string, string> = { pick: 'Choose one', pickMany: 'Choose', input: 'Enter a text', pickFile: 'Choose a file' };
const titleOf = ({ kind, payload }: UiRequest): string => payload.title || payload.placeHolder || payload.prompt || fallbackTitles[kind];

function NoticeDialog({ request, busy, answer, cancel }: DialogProps): ReactNode {
  const { level, text, detail, buttons } = request.payload as { level: string; text: string; detail?: string; buttons: string[] };
  const [first, ...rest] = buttons;
  return (
    <Dialog
      modal alert={level !== 'info'} title={text} description={request.project.name} busy={busy} onCancel={cancel}
      actions={(
        <>
          <Button onClick={cancel} disabled={busy}>{first ? 'Cancel' : 'Close'}</Button>
          {rest.map(label => <Button key={label} disabled={busy} onClick={() => answer(label)}>{label}</Button>)}
          {first ? <Button variant="primary" busy={busy} onClick={() => answer(first)}>{first}</Button> : null}
        </>
      )}
    >
      {detail ? <div className="app-detail">{detail}</div> : null}
    </Dialog>
  );
}

function ConfirmationDialog({ request, busy, answer }: DialogProps): ReactNode {
  const { title, detail, label } = request.payload as { title: string; detail: string; label: string };
  return (
    <Dialog modal alert title={title} description={`An AI client asks this in ${request.project.name}.`} confirmLabel={label} cancelLabel="Decline" busy={busy} onConfirm={() => answer(true)} onCancel={() => answer(false)}>
      <div className="app-detail">{detail}</div>
    </Dialog>
  );
}

function ItemText({ item }: { item: UiItem }): ReactNode {
  return (
    <span className="app-cell">
      <span><span className="app-strong">{item.label}</span>{item.description ? <span className="app-muted"> {item.description}</span> : null}</span>
      {item.detail ? <span className="app-muted app-path">{item.detail}</span> : null}
    </span>
  );
}

function PickDialog({ request, invalid, busy, answer, cancel }: DialogProps): ReactNode {
  const { items, placeHolder } = request.payload as { items: UiItem[]; placeHolder?: string };
  const many = request.kind === 'pickMany';
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set(request.payload.picked ?? []));
  const wanted = query.trim().toLowerCase();
  const found = items.map((item, index) => ({ item, index })).filter(({ item }) => !wanted || `${item.label} ${item.description ?? ''} ${item.detail ?? ''}`.toLowerCase().includes(wanted));
  const toggle = (index: number) => setPicked(current => { const next = new Set(current); if (!next.delete(index)) next.add(index); return next; });
  return (
    <Dialog
      modal title={titleOf(request)} description={request.project.name} busy={busy} onCancel={cancel}
      {...(many ? { confirmLabel: `Choose ${picked.size}`, onConfirm: () => answer([...picked]) } : { actions: <Button onClick={cancel} disabled={busy}>Cancel</Button> })}
    >
      <div className="app-stack">
        {placeHolder && placeHolder !== titleOf(request) ? <p className="app-muted">{placeHolder}</p> : null}
        {items.length > 8 ? <SearchInput autoFocus aria-label="Filter the list" value={query} onChange={event => setQuery(event.target.value)} onClear={() => setQuery('')} count={found.length} /> : null}
        <ul className="app-pick">
          {found.map(({ item, index }) => (
            <li key={index}>
              {many
                ? <Checkbox checked={picked.has(index)} disabled={busy} onChange={() => toggle(index)} label={<ItemText item={item} />} />
                : <button type="button" className="app-pick-item" disabled={busy} onClick={() => answer(index)}><ItemText item={item} /></button>}
            </li>
          ))}
        </ul>
        {found.length ? null : <p className="app-muted">Nothing matches.</p>}
        {invalid ? <p className="app-error" role="alert">{invalid}</p> : null}
      </div>
    </Dialog>
  );
}

function TextDialog({ request, invalid, busy, answer, cancel }: DialogProps): ReactNode {
  const { prompt, value = '', placeHolder, password, folders } = request.payload as { prompt?: string; value?: string; placeHolder?: string; password?: boolean; folders?: boolean };
  const file = request.kind === 'pickFile';
  const [text, setText] = useState(value);
  return (
    <Dialog modal title={titleOf(request)} description={request.project.name} confirmLabel={file ? 'Choose' : 'OK'} busy={busy} onConfirm={() => answer(text)} onCancel={cancel}>
      <form onSubmit={event => { event.preventDefault(); if (!busy) answer(text); }}>
        <Field
          autoFocus mono={file} type={password ? 'password' : 'text'} autoComplete="off" value={text} onChange={event => setText(event.target.value)}
          label={file ? (folders ? 'Path of the folder' : 'Path of the file') : prompt || titleOf(request)} error={invalid}
          hint={file ? 'An absolute path on the computer the daemon runs on.' : undefined} placeholder={placeHolder}
        />
      </form>
    </Dialog>
  );
}

/** A link opens and a text is copied only from a click in the page: the browser refuses both otherwise. */
function LinkDialog({ request, answer, cancel }: DialogProps): ReactNode {
  const { url } = request.payload as { url: string };
  return (
    <Dialog
      modal title="Open this link?" description={request.project.name} onCancel={cancel}
      actions={<><Button onClick={cancel}>Cancel</Button><Button variant="primary" iconEnd="external" href={url} target="_blank" rel="noopener noreferrer" onClick={() => answer(true)}>Open link</Button></>}
    >
      <p className="app-mono app-path">{url}</p>
    </Dialog>
  );
}

function CopyDialog({ request, answer, cancel }: DialogProps): ReactNode {
  const { text } = request.payload as { text: string };
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const copy = async () => { await navigator.clipboard.writeText(text); answer(true); };
  // The click in the frame that asked for the copy often still counts, so it is tried before anything is asked.
  useEffect(() => { copy().catch(() => setFailed(true)); }, []);
  if (!failed) return null;
  return (
    <Dialog modal title="Copy this text" description={request.project.name} confirmLabel="Copy" onConfirm={() => { copy().catch(() => setError('The browser refused the copy. Select the text and copy it.')); }} onCancel={cancel}>
      <div className="app-stack">
        <pre className="app-text" tabIndex={0}>{text}</pre>
        {error ? <p className="app-error" role="alert">{error}</p> : null}
      </div>
    </Dialog>
  );
}

const dialogs: Record<string, (props: DialogProps) => ReactNode> = {
  notify: NoticeDialog, confirm: ConfirmationDialog, pick: PickDialog, pickMany: PickDialog, input: TextDialog, pickFile: TextDialog, openExternal: LinkDialog, copy: CopyDialog
};

/** Marks a line for people who do not see its colour. */
const marks = { same: ' ', added: '+', removed: '-' } as const;

function ShownDialog({ view, onClose }: { view: ShownView; onClose: () => void }): ReactNode {
  const text = useRef<HTMLPreElement>(null);
  const lines = useMemo(() => (view.kind === 'diff' ? folded(lineDiff(view.left, view.right)) : []), [view]);
  useEffect(() => {
    const element = text.current;
    if (!element || view.kind !== 'text' || !view.line) return;
    const height = Number.parseFloat(getComputedStyle(element).lineHeight);
    if (height) element.scrollTop = Math.max(0, view.line - 3) * height;
  }, [view]);
  return (
    <Dialog modal size="wide" title={view.title || 'Text'} description={view.project?.name} dismissible actions={null} onCancel={onClose}>
      <div className="app-stack">
        {view.truncated ? <Banner tone="warn" title="Only the first part is shown">The text is too long for this page.</Banner> : null}
        {view.kind === 'text' ? <pre ref={text} className="app-text" tabIndex={0}>{view.content}</pre> : (
          <pre className="app-text" tabIndex={0}>
            {lines.length ? lines.map((line, index) => (line.kind === 'skipped'
              ? <span key={index} className="app-diff-skipped">{`… ${line.count} unchanged line${line.count === 1 ? '' : 's'}\n`}</span>
              : <span key={index} className={`app-diff-${line.kind}`}>{`${marks[line.kind]} ${line.text}\n`}</span>)) : 'Nothing differs.'}
          </pre>
        )}
      </div>
    </Dialog>
  );
}

const noticeTone = { info: 'info', warning: 'warn', error: 'danger' } as const;
/** How long a notice without a button stays. */
const noticeMs = 10_000;

function Notice({ request, answer, cancel }: Omit<DialogProps, 'invalid' | 'busy'>): ReactNode {
  const { level, text, buttons = [] } = request.payload as { level: keyof typeof noticeTone; text: string; buttons?: string[] };
  const passing = level === 'info' && !buttons.length;
  const latest = useRef(cancel);
  latest.current = cancel;
  useEffect(() => {
    if (!passing) return;
    const timer = setTimeout(() => latest.current(), noticeMs);
    return () => clearTimeout(timer);
  }, [passing]);
  return (
    <Banner tone={noticeTone[level] ?? 'info'} title={request.project.name}>
      <p className="app-detail">{text}</p>
      <span className="app-tags">
        {buttons.map(label => <Button key={label} size="sm" onClick={() => answer(label)}>{label}</Button>)}
        <Button size="sm" variant="ghost" onClick={cancel}>Dismiss</Button>
      </span>
    </Banner>
  );
}

function Progress({ request, cancel }: Pick<DialogProps, 'request' | 'cancel'>): ReactNode {
  const { title, message, cancellable } = request.payload as { title: string; message?: string; cancellable: boolean };
  return (
    <Banner tone="info" title={request.project.name}>
      <span className="app-tags"><Spinner size="sm" label={title} /><span>{title}{message ? `: ${message}` : ''}</span>{cancellable ? <Button size="sm" onClick={cancel}>Cancel</Button> : null}</span>
    </Banner>
  );
}

const isNotice = ({ kind, payload }: UiRequest) => kind === 'progress' || (kind === 'notify' && !payload.modal);

export function UiDialogs({ onNavigate }: { onNavigate: (message: Record<string, unknown>) => void }): ReactNode {
  const link = useLink();
  const [requests, setRequests] = useState<readonly UiRequest[]>([]);
  const [invalid, setInvalid] = useState<Record<string, string>>({});
  const [sent, setSent] = useState<ReadonlySet<string>>(new Set());
  const [views, setViews] = useState<readonly ShownView[]>([]);
  const navigate = useRef(onNavigate);
  navigate.current = onNavigate;

  const count = useRef(0);

  const { subscribe } = link;
  useEffect(() => subscribe(message => {
    if (message.channel !== 'ui') return;
    const id = String(message.id);
    const again = () => setSent(current => new Set([...current].filter(other => other !== id)));
    switch (message.type) {
      case 'pending': setRequests((message.requests as UiRequest[]).map(request => ({ ...request, order: ++count.current }))); setInvalid({}); setSent(new Set()); return;
      case 'request': { const order = ++count.current; setRequests(current => [...current.filter(request => request.id !== id), { ...message as unknown as UiRequest, order }]); return; }
      case 'report': setRequests(current => current.map(request => (request.id === id ? { ...request, payload: { ...request.payload, message: message.message } } : request))); return;
      case 'settled': setRequests(current => current.filter(request => request.id !== id)); again(); return;
      case 'invalid': setInvalid(current => ({ ...current, [id]: String(message.message) })); again(); return;
      case 'show': { const order = ++count.current; setViews(current => [...current, { ...message as unknown as ShownView, order }]); return; }
      case 'navigate': navigate.current(message);
    }
  }), [subscribe]);

  const actions = (request: UiRequest) => ({
    answer(value: unknown) {
      setSent(current => new Set(current).add(request.id));
      link.send({ channel: 'ui', type: 'answer', id: request.id, value });
    },
    cancel: () => link.send({ channel: 'ui', type: 'cancel', id: request.id })
  });
  const question = requests.find(request => !isNotice(request) && dialogs[request.kind]);
  // One dialog at a time, in the order they came: a text that a question is about is read before the question is answered.
  const view = views[0] && (!question || views[0].order < question.order) ? views[0] : undefined;
  const Question = question && dialogs[question.kind];
  const notices = requests.filter(isNotice);
  return (
    <>
      {notices.length ? (
        <section className="app-notices" aria-label="Notices">
          {notices.map(request => (request.kind === 'progress' ? <Progress key={request.id} request={request} {...actions(request)} /> : <Notice key={request.id} request={request} {...actions(request)} />))}
        </section>
      ) : null}
      {view ? <ShownDialog key={view.order} view={view} onClose={() => setViews(current => current.slice(1))} />
        : question && Question ? <Question key={question.id} request={question} invalid={invalid[question.id]} busy={sent.has(question.id)} {...actions(question)} /> : null}
    </>
  );
}
