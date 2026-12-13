import type { AccountFact } from './squad-preflight';
import { terminalProfileId, type TerminalProfile } from './terminal-profiles';

/** xdevAi.squad.accountCheck: no check, `claude auth status` only (free), or that and one small model call. */
export const accountCheckModes = ['off', 'status', 'call'] as const;
export type AccountCheckMode = typeof accountCheckModes[number];

/** How long an answer is remembered: a good one 10 minutes; a bad one 1 minute, since signing in fixes it at once. */
export const goodAnswerMs = 10 * 60_000;
export const badAnswerMs = 60_000;

export interface AccountCheckOptions {
  mode(): AccountCheckMode;
  /** One probe of one account; `call` is true when the model call is allowed. Starts no more than one process per stage. */
  probe(profile: TerminalProfile, signal: AbortSignal, how: { call: boolean }): Promise<AccountFact>;
  now?(): number;
}

/**
 * The host's `accountFacts`: for the distinct accounts given, one probe each (shared by checks that run together), kept in
 * memory only. A check that asks for the model call gets it only when the setting says `call`; the workspace check, which is
 * refreshed often, never asks. A probe that throws gives no fact for its account.
 */
export function accountChecker({ mode, probe, now = Date.now }: AccountCheckOptions) {
  const kept = new Map<string, { fact: AccountFact; until: number }>();
  const running = new Map<string, Promise<AccountFact | undefined>>();
  return async function accountFacts(profiles: readonly TerminalProfile[], signal: AbortSignal, how: { call?: boolean } = {}): Promise<Record<string, AccountFact>> {
    const setting = mode();
    if (setting === 'off') return {};
    const call = setting === 'call' && how.call === true;
    const distinct = new Map(profiles.map(profile => [terminalProfileId(profile), profile]));
    const entries = await Promise.all([...distinct].map(async ([id, profile]): Promise<[string, AccountFact | undefined]> => {
      // The same account and revision (its folder); an answer that included the call also answers a check without it.
      const key = `${id}\n${profile.configDir}`;
      const found = (call ? [`${key}\ncall`] : [`${key}\ncall`, `${key}\nstatus`]).map(name => kept.get(name)).find(entry => entry && entry.until > now());
      if (found) return [id, found.fact];
      const name = `${key}\n${call ? 'call' : 'status'}`;
      let work = running.get(name);
      if (!work) {
        work = probe(profile, signal, { call }).then(fact => {
          kept.set(name, { fact, until: now() + (fact.state === 'ok' ? goodAnswerMs : badAnswerMs) });
          return fact;
        }).catch(() => undefined).finally(() => running.delete(name));
        running.set(name, work);
      }
      return [id, await work];
    }));
    return Object.fromEntries(entries.filter((entry): entry is [string, AccountFact] => entry[1] !== undefined));
  };
}
