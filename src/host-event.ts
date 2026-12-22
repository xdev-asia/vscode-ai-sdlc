import type { HostDisposable, HostEvent } from './host';

/** An event of a host (src/host.ts): `event` subscribes, and `fire` tells every listener. */
export function emitter<T>(): { event: HostEvent<T>; fire(value: T): void } {
  const listeners = new Set<(value: T) => void>();
  return {
    event: listener => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) } satisfies HostDisposable;
    },
    fire: value => { for (const listener of [...listeners]) listener(value); }
  };
}
