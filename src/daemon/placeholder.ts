/**
 * The shell page is built from `src/daemon/web/` (see `web-shell.ts`). What stays here is the placeholder of the view
 * frames that phase 3 fills: the overview and the chat.
 */

/** The page of a view frame that is not filled yet: static, no data. */
export function viewHtml(name: string, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${name}</title></head>
<body><p>The ${name} view comes in phase 3.</p><script nonce="${nonce}"></script></body>
</html>
`;
}
