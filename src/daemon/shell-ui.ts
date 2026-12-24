/**
 * The `ui` channel of /ws (docs/specs/2026-12-18-standalone-phase-2-plan.md, parts 6.2 and 6.3): the dialogs a core asks for, shown by the
 * daemon's page. The daemon keeps every question that waits, so a page that is reloaded, or opened later, gets it. The first answer
 * wins, and the other pages close the dialog. A frame cannot answer here: the page sends only the messages of `view:<name>` for it.
 */
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import type { DiffSide, HostUi, PickItem } from '../host';
import type { ShellClient, SocketServer } from './ws';

/** A question that needs a person at once, while no page is open. */
export class UiUnavailable extends Error {
  override readonly name = 'UiUnavailable';
  constructor(title: string) { super(`No xDev AI page is open to answer: ${title}. Open it with xdev-ai open.`); }
}

/** The project a question is about, as the page names it. */
export interface UiProject {
  path: string;
  name: string;
}

export type UiPage = 'terminals' | 'accounts' | 'projects' | 'settings' | 'squad' | 'board';

export type UiSockets = Pick<SocketServer, 'on' | 'onConnect' | 'onDisconnect' | 'broadcast' | 'count'>;

/** How many notices that nobody has seen are kept for the next page. */
export const noticeLimit = 50;
/** The longest text of a view that is sent to the page. */
export const textLimit = 1024 * 1024;

/** A checked answer: the value for the core, or why the dialog stays open. */
type Checked = { value: unknown } | { invalid: string };

interface Waiting {
  request: Record<string, unknown>;
  check(value: unknown): Checked | Promise<Checked>;
  settle(value: unknown): void;
  /** What Cancel does; it settles with `undefined` when absent. */
  cancel?(): void;
}

interface Question {
  kind: string;
  payload: Record<string, unknown>;
  check?: Waiting['check'];
  cancel?(): void;
  /** Settles the question from the daemon's side. */
  signal?: AbortSignal;
}

/** A notice without a button: nothing follows from it. */
const isPlain = ({ kind, payload }: { kind: string; payload: Record<string, unknown> }) => kind === 'notify' && !payload.modal && !(payload.buttons as string[]).length;
const isIndex = (value: unknown, length: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < length;

function clipped(text: string): { content: string; truncated?: true } {
  return text.length <= textLimit ? { content: text } : { content: text.slice(0, textLimit), truncated: true };
}

/** The text of a file for a read-only view; a file that is not text is refused. */
async function textOf(path: string): Promise<string> {
  const { size } = await stat(path);
  if (size > 16 * textLimit) throw new Error(`${basename(path)} is too large to show.`);
  const bytes = await readFile(path);
  if (bytes.subarray(0, 8_000).includes(0)) throw new Error(`${basename(path)} is not a text file.`);
  return bytes.toString('utf8');
}

const sideOf = async (side: DiffSide) => clipped('path' in side ? await textOf(side.path) : side.content);

export class ShellUi {
  private readonly waiting = new Map<string, Waiting>();
  private readonly pages = new Set<ShellClient>();
  /** The page a person used last: what opens a view goes there and not to every tab. */
  private last: ShellClient | undefined;

  constructor(private readonly sockets: UiSockets) {
    sockets.on('ui', (message, client) => {
      this.used(client);
      void this.receive(message, client);
    });
    sockets.onConnect(client => {
      this.pages.add(client);
      client.send('ui', { type: 'pending', requests: [...this.waiting.values()].map(({ request }) => request) });
    });
    sockets.onDisconnect(client => {
      this.pages.delete(client);
      if (this.last === client) this.last = undefined;
    });
  }

  /** A person did something on this page. */
  used(client: ShellClient): void {
    this.last = client;
  }

  /** Whether a page is open. */
  get open(): boolean {
    return this.sockets.count > 0;
  }

  /** Moves the page to another part; dropped with no page open. */
  navigate(page: UiPage, details: Record<string, unknown> = {}): void {
    this.toLast({ type: 'navigate', page, ...details });
  }

  /** The dialogs of one project. While it is not `live` (removed, or not trusted) nothing is asked: every question ends as cancelled. */
  forProject(project: UiProject, live: () => boolean = () => true): HostUi {
    const need = (title: string) => { if (live() && !this.open) throw new UiUnavailable(title); };
    const ask = <T>(question: Question) => (live() || isPlain(question) ? this.ask(project, question) : Promise.resolve(undefined)) as Promise<T>;
    const show = (view: Record<string, unknown>) => this.toLast({ type: 'show', project, ...view });
    const shown = (items: readonly PickItem[]) => items.map(({ icon, label, description, detail }) => ({ icon, label, description, detail }));
    return {
      notify: async (level, text, { buttons = [], modal = false, detail, over } = {}) => {
        if (modal) need(text);
        return ask<string | undefined>({
          kind: 'notify', payload: { level, text, buttons, modal, ...(detail === undefined ? {} : { detail }) },
          check: value => (typeof value === 'string' && buttons.includes(value) ? { value } : { value: undefined }), signal: over
        });
      },
      pick: async (items, options = {}) => {
        need(options.title ?? options.placeHolder ?? 'a choice');
        return ask({ kind: 'pick', payload: { ...options, items: shown(items) }, check: value => (isIndex(value, items.length) ? { value: items[value] } : { invalid: 'Choose one of the list.' }) });
      },
      pickMany: async (items, options = {}) => {
        need(options.title ?? options.placeHolder ?? 'a choice');
        return ask({
          kind: 'pickMany', payload: { ...options, items: shown(items), picked: items.flatMap((item, index) => (item.picked ? [index] : [])) },
          check: value => (Array.isArray(value) && value.every(index => isIndex(index, items.length)) ? { value: [...new Set(value as number[])].sort((a, b) => a - b).map(index => items[index]) } : { invalid: 'Choose from the list.' })
        });
      },
      input: async ({ validate, ...options }) => {
        need(options.title ?? options.prompt ?? 'a text');
        return ask({
          kind: 'input', payload: { ...options },
          check(value) {
            if (typeof value !== 'string') return { invalid: 'Enter a text.' };
            const invalid = validate?.(value);
            return invalid === undefined ? { value } : { invalid };
          }
        });
      },
      progress: async ({ title, cancellable = false }, task) => {
        const controller = new AbortController(), done = new AbortController();
        const id = randomUUID();
        void this.ask(project, { kind: 'progress', payload: { title, cancellable }, check: () => ({ invalid: '' }), cancel: () => { if (cancellable) controller.abort(); }, signal: done.signal }, id);
        try {
          return await task(controller.signal, message => this.report(id, message));
        } finally {
          done.abort();
        }
      },
      openExternal: async url => {
        // The page opens it in a tab of the browser, so only an address of the web.
        if (!this.open || !/^https?:\/\//i.test(url)) return false;
        return await ask<boolean | undefined>({ kind: 'openExternal', payload: { url }, check: value => ({ value: value === true }) }) ?? false;
      },
      copy: async text => {
        need('a text to copy');
        await ask({ kind: 'copy', payload: { text }, check: () => ({ value: undefined }) });
      },
      openFile: async (path, { line } = {}) => {
        if (!this.open) return;
        show({ kind: 'text', title: path, ...clipped(await textOf(path)), language: /\.(md|markdown)$/i.test(path) ? 'markdown' : 'plaintext', ...(line === undefined ? {} : { line }) });
      },
      showText: async (content, { language = 'plaintext', title = '' } = {}) => show({ kind: 'text', title, ...clipped(content), language }),
      showDiff: async (left, right, title) => {
        if (!this.open) return;
        const [before, after] = await Promise.all([sideOf(left), sideOf(right)]);
        show({ kind: 'diff', title, left: before.content, right: after.content, ...(before.truncated || after.truncated ? { truncated: true } : {}) });
      },
      pickFile: async options => {
        need(options.title ?? 'a file');
        const endings = Object.values(options.filters ?? {}).flat().filter(ending => ending !== '*').map(ending => `.${ending.toLowerCase()}`);
        return ask({
          kind: 'pickFile', payload: { ...options },
          async check(value) {
            if (typeof value !== 'string' || !isAbsolute(value)) return { invalid: 'Enter an absolute path.' };
            const found = await stat(value).catch(() => undefined);
            if (options.folders ? !found?.isDirectory() : !found?.isFile()) return { invalid: `There is no ${options.folders ? 'folder' : 'file'} at this path.` };
            if (!options.folders && endings.length && !endings.includes(extname(value).toLowerCase())) return { invalid: `Choose a file that ends with ${endings.join(', ')}.` };
            return { value };
          }
        });
      }
    };
  }

  /**
   * A question of an AI client, true only for a yes. With no page open it waits, and the next page shows it (design, part 3.9);
   * `signal` takes it back.
   */
  async confirm(project: UiProject, request: { title: string; detail: string; label: string }, signal?: AbortSignal): Promise<boolean | undefined> {
    return this.ask(project, { kind: 'confirm', payload: { ...request }, check: value => ({ value: value === true }), signal }) as Promise<boolean | undefined>;
  }

  /** Takes back what a project asks: its questions end as cancelled, on every page, and a task that can be cancelled is. */
  withdraw(path: string): void {
    for (const { request, cancel, settle } of [...this.waiting.values()]) {
      if ((request.project as UiProject).path !== path || isPlain(request as { kind: string; payload: Record<string, unknown> })) continue;
      if (request.kind === 'progress') cancel?.();
      else settle(undefined);
    }
  }

  private ask(project: UiProject, { kind, payload, check = value => ({ value }), cancel, signal }: Question, id = randomUUID()): Promise<unknown> {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve(undefined); return; }
      const settle = (value: unknown) => {
        if (!this.waiting.delete(id)) return;
        signal?.removeEventListener('abort', ended);
        this.sockets.broadcast('ui', { type: 'settled', id });
        resolve(value);
      };
      const ended = () => settle(undefined);
      signal?.addEventListener('abort', ended);
      const request = { id, project, kind, payload };
      this.waiting.set(id, { request, check, settle, cancel });
      this.sockets.broadcast('ui', { type: 'request', ...request });
      // Notices nobody looked at do not pile up: the oldest one goes.
      const notices = [...this.waiting.values()].filter(({ request: { kind: other, payload: shown } }) => other === 'notify' && !(shown as { modal?: boolean }).modal);
      if (notices.length > noticeLimit) notices[0].settle(undefined);
    });
  }

  private report(id: string, message: string): void {
    const entry = this.waiting.get(id);
    if (!entry) return;
    entry.request = { ...entry.request, payload: { ...entry.request.payload as object, message } };
    this.sockets.broadcast('ui', { type: 'report', id, message });
  }

  private async receive(message: Record<string, unknown>, client: ShellClient): Promise<void> {
    const id = typeof message.id === 'string' ? message.id : '';
    const entry = this.waiting.get(id);
    if (!entry) return;
    if (message.type === 'cancel') {
      if (entry.cancel) entry.cancel();
      else entry.settle(undefined);
      return;
    }
    if (message.type !== 'answer') return;
    let checked: Checked;
    try { checked = await entry.check(message.value); } catch (error) { checked = { invalid: error instanceof Error ? error.message : 'This answer could not be read.' }; }
    if ('invalid' in checked) client.send('ui', { type: 'invalid', id, message: checked.invalid });
    else entry.settle(checked.value);
  }

  private toLast(message: Record<string, unknown>): void {
    if (this.last && this.pages.has(this.last)) this.last.send('ui', message);
    else this.sockets.broadcast('ui', message);
  }
}
