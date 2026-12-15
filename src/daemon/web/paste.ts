/**
 * Paste into a terminal (spec part 3.5, Paste). The page pastes with xterm.js `paste()`, which wraps the text in bracketed-paste
 * marks when the program turned that mode on. Before that, the end-of-paste mark is removed from the text, so pasted text cannot
 * end the paste early and run the rest as typed input; a paste above 1 MB is refused. The same rule as `pasteText` in
 * `../pty-protocol.ts`, which cannot be bundled into the page (it uses Buffer).
 */

/** ESC [ 2 0 1 ~ */
export const endOfPaste = '\x1b[201~';
/** CSI as one character (U+009B), then 2 0 1 ~ */
export const endOfPaste8bit = '\u009b201~';
export const maxPasteBytes = 1024 * 1024;
export const pasteRefusal = 'A paste over 1 MB is refused.';

export type PasteResult = { ok: true; text: string } | { ok: false; reason: string };

export function sanitizePaste(text: string): PasteResult {
  let clean = text;
  // Taking one mark out can join the pieces on either side of it into another (ESC [ 2 ESC [ 2 0 1 ~ 0 1 ~), so repeat.
  // The 8-bit form of the mark (U+009B 2 0 1 ~) ends a paste for a terminal that reads C1 controls, so it goes too.
  while (clean.includes(endOfPaste) || clean.includes(endOfPaste8bit)) clean = clean.split(endOfPaste).join('').split(endOfPaste8bit).join('');
  // The size is that of what is sent. More than 1 Mi characters is more than 1 MB in UTF-8, so those are not encoded to be measured.
  if (clean.length > maxPasteBytes || new TextEncoder().encode(clean).length > maxPasteBytes) return { ok: false, reason: pasteRefusal };
  return { ok: true, text: clean };
}
