/**
 * Host-free shapes of the VS Code objects the core takes. They match `vscode.Memento` and `vscode.SecretStorage`
 * structurally, so VS Code's own objects are passed in unchanged, and this file never loads `vscode`.
 */

/** The shape of `vscode.Memento`: a key-value store the host keeps for the extension. */
export interface Memento {
  keys(): readonly string[];
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** The part of `vscode.SecretStorage` the core uses. */
export interface SecretStorage {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
}
