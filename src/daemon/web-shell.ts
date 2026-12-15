/**
 * The page the daemon serves at `/` (spec parts 3.3, 3.4 and 3.10): a root element and the bundle of `src/daemon/web/`, built by
 * `scripts/bundle-web.cjs` into `dist/daemon/web/`. No inline script, so the page runs under the shell's CSP (`shellCsp` in
 * http.ts); the bundle holds the code that trades the one-time code, proves the daemon, and opens `/ws`
 * (`src/daemon/web/session.ts`).
 */

/** The only files of `dist/daemon/web/` the daemon serves, under `/web/`. */
export const webAssets = ['app.js', 'app.css'] as const;
export const webPath = '/web/';

export const shellHtml = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>xDev AI</title>
<link rel="stylesheet" href="${webPath}app.css">
<script src="${webPath}app.js" defer></script>
</head>
<body>
<div id="root"></div>
<noscript>xDev AI needs JavaScript.</noscript>
</body>
</html>
`;
