import { createHash } from 'node:crypto';

/** A short hash of some values, the same one the operations web makes. */
export const hashOf = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
/** What makes two versions of a memory note differ: its text and its pin. */
export const noteHash = (note: { text: string; pinned: boolean }) => hashOf(note.text, note.pinned === true);
