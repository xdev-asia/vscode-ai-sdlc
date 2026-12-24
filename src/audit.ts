import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

export type AuditSource = 'mcp' | 'user' | 'team' | 'web';

export interface AuditEntry {
  at: string;
  source: AuditSource;
  action: string;
  ok: boolean;
  details?: Record<string, unknown>;
  error?: string;
  /** The project it happened in, as its path: VS Code windows and the daemon keep one log for all projects. */
  project?: string;
}

const maxFileBytes = 1024 * 1024;
const maxValueLength = 200;

function clip(value: unknown): unknown {
  if (typeof value === 'string') return value.length > maxValueLength ? `${value.slice(0, maxValueLength)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 20).map(clip);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 20).map(([key, item]) => [key, clip(item)]));
  return value;
}

/**
 * An append-only JSON Lines record of account changes and MCP calls. It never holds API keys or sign-in data:
 * callers pass only ids, names, and the arguments of xDev tools, which take no secrets. The file rolls over to
 * `<file>.1` at 1 MB.
 */
export class AuditLog {
  private writes: Promise<unknown> = Promise.resolve();

  constructor(readonly file: string, private readonly output?: { appendLine(line: string): void }) {}

  record(source: AuditSource, action: string, ok: boolean, details?: Record<string, unknown>, error?: unknown): Promise<void> {
    return this.write({ at: new Date().toISOString(), source, action, ok }, details, error);
  }

  /** This log as one project writes to it: the entries name the project. What it reads is the whole log. */
  forProject(project: string): ProjectAudit {
    return new ProjectAudit(this, project);
  }

  /** @internal */
  write(entry: AuditEntry, details?: Record<string, unknown>, error?: unknown): Promise<void> {
    if (details && Object.keys(details).length) entry.details = clip(details) as Record<string, unknown>;
    if (error !== undefined) entry.error = String(clip(error instanceof Error ? error.message : String(error)));
    const line = JSON.stringify(entry);
    this.output?.appendLine(`${entry.at} ${entry.source.toUpperCase()} ${entry.action} ${entry.ok ? 'ok' : 'failed'}${entry.details ? ` ${JSON.stringify(entry.details)}` : ''}${entry.error ? ` – ${entry.error}` : ''}`);
    const pending = this.writes.then(async () => {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const size = await stat(this.file).then(info => info.size, () => 0);
      if (size + line.length > maxFileBytes) await rename(this.file, `${this.file}.1`).catch(() => undefined);
      await appendFile(this.file, `${line}\n`, { mode: 0o600 });
    });
    this.writes = pending.catch(() => undefined);
    return pending.catch(() => undefined);
  }

  /** The newest entries, oldest first, from the current file and the one before it; with `fits`, the newest of those that fit. */
  async read(last: number, fits: (entry: AuditEntry) => boolean = () => true): Promise<AuditEntry[]> {
    await this.writes;
    const lines = (await Promise.all([`${this.file}.1`, this.file].map(file => readFile(file, 'utf8').catch(() => '')))).flatMap(text => text.split('\n')).filter(Boolean);
    const most = Math.max(1, Math.floor(last)), entries: AuditEntry[] = [];
    let read = 0;
    for (let index = lines.length - 1; index >= 0 && read < most; index--) {
      try {
        const entry = JSON.parse(lines[index]) as AuditEntry;
        if (!fits(entry)) continue;
        entries.push(entry);
      } catch {
        // A line that was cut counts as one that was read.
      }
      read++;
    }
    return entries.reverse();
  }
}

/**
 * The log as a window of VS Code writes to it, and what of it may be sent for the project of the window. Every window and the daemon
 * write to one log, so the entries of a window name its project: its workspace file or its first folder. Without one, nothing is sent.
 */
export function windowAudit(log: AuditLog, { workspaceFile, workspaceFolders }: {
  workspaceFile?: { scheme: string; fsPath: string }; workspaceFolders?: readonly { uri: { fsPath: string } }[];
}): { audit: AuditLog; sent: Pick<AuditLog, 'record' | 'read'> } {
  const place = workspaceFile?.scheme === 'file' ? workspaceFile.fsPath : workspaceFolders?.[0]?.uri.fsPath;
  if (place === undefined) return { audit: log, sent: { record: (...entry) => log.record(...entry), read: async () => [] } };
  const audit = log.forProject(place);
  return { audit, sent: { record: (...entry) => audit.record(...entry), read: last => audit.own(last) } };
}

/** The log of this computer for one project. */
export class ProjectAudit extends AuditLog {
  constructor(private readonly log: AuditLog, private readonly project: string) { super(log.file); }

  override write(entry: AuditEntry, details?: Record<string, unknown>, error?: unknown): Promise<void> {
    return this.log.write({ ...entry, project: this.project }, details, error);
  }

  override read(last: number, fits?: (entry: AuditEntry) => boolean): Promise<AuditEntry[]> {
    return this.log.read(last, fits);
  }

  /** The newest entries of this project: what may be sent for it. One that names no project can be of another one. */
  own(last: number): Promise<AuditEntry[]> {
    return this.read(last, ({ project }) => project === this.project);
  }
}
