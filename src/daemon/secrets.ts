import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HostDisposable, HostEvent } from '../host';
import { restrictToUser, writePrivateFile } from './private-file';

/**
 * Phase 1 secrets (spec part 3.7): `secrets.json` in the data folder, only this user may read it (0600, or a user-only
 * ACL on Windows). Shaped like VS Code's SecretStorage. Phase 4 moves them to the OS store.
 */

export const secretsFile = 'secrets.json';

export class FileSecrets {
  private readonly path: string;
  private readonly listeners = new Set<(event: { key: string }) => void>();

  constructor(dataFolder: string) {
    this.path = join(dataFolder, secretsFile);
    if (existsSync(this.path)) restrictToUser(this.path);
  }

  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  }

  private write(values: Record<string, string>, key: string): void {
    writePrivateFile(this.path, JSON.stringify(values, null, 2));
    for (const listener of this.listeners) listener({ key });
  }

  async get(key: string): Promise<string | undefined> {
    const value = this.read()[key];
    return typeof value === 'string' ? value : undefined;
  }

  async store(key: string, value: string): Promise<void> {
    this.write({ ...this.read(), [key]: value }, key);
  }

  async delete(key: string): Promise<void> {
    const values = this.read();
    if (!(key in values)) return;
    delete values[key];
    this.write(values, key);
  }

  readonly onDidChange: HostEvent<{ key: string }> = (listener): HostDisposable => {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  };
}
