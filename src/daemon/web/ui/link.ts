import { createContext, useContext } from 'react';

export type LinkListener = (message: Record<string, unknown>) => void;

/** The `/ws` socket for the parts of the page: what they send, what they hear, and a number that grows with every new connection. */
export interface PageLink {
  send(message: Record<string, unknown>): void;
  /** Returns the function that stops listening. */
  subscribe(listener: LinkListener): () => void;
  connection: number;
}

export const LinkContext = createContext<PageLink | undefined>(undefined);

export function useLink(): PageLink {
  const link = useContext(LinkContext);
  if (!link) throw new Error('The events socket is used before the page is signed in.');
  return link;
}
