/**
 * The shell page is built from `src/daemon/web/` (see `web-shell.ts`). What stays here is the placeholder of a view frame, until
 * phase 2 fills it with the reused view.
 */

/** The page of a view frame: static, no data. Phase 2 fills it with the reused view. */
export function viewHtml(name: string, nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${name}</title></head>
<body><p>The ${name} view comes in phase 2.</p><script nonce="${nonce}"></script></body>
</html>
`;
}
