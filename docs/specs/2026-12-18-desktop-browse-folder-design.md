# A "Browse…" button for folders in the desktop app design

Status: **approved by the reviewer on 2026-12-18** ("auto duyệt hết": the recommendations below are accepted). Asked by the reviewer on 2026-12-18 ("thêm nút Browse"), after checking the desktop app on Windows: the page asks for a folder only as typed text. This spec changes the decision "no preload, no IPC" of the [desktop spec](2026-12-15-desktop-app-design.md) (§3 item 3, line 87; §4 web preferences, line 138) for one narrow purpose, so the reviewer approves that change with it.

## Goal

1. In the desktop app, every place where the page asks for the absolute path of a folder has a **Browse…** button next to the field. It opens the operating system's folder dialog; the chosen folder fills the field. The user can still type or edit the path.
   - **Accounts → Open terminal**, field **Folder** when "No project, type a folder" is chosen (`src/daemon/web/ui/AccountsPage.tsx:165-168`).
   - **Projects → Add a project**, field **Path** (`src/daemon/web/ui/ProjectsPage.tsx:28-31`): **Browse folder…** and **Browse workspace file…** (a `.code-workspace` file), since one system dialog cannot pick a folder or a file on Windows and Linux **[Unverified]** (Electron's `showOpenDialog` documents that `openFile` and `openDirectory` together show a folder dialog there).
2. In a browser (`xdev-ai open`) nothing changes: no button, the typed field as today.
3. The page gets nothing else from the app: no file contents, no listing of folders, no path it did not let the user choose.

## Non-goals

- A folder browser served by the daemon for the browser case (a `GET` that lists folders). Possible later; it is a separate surface with its own review (open question 2).
- Pickers for other fields (Settings paths such as `xdevAi.memory.folder`, account import files). They can reuse the same bridge later, each with its own line in a spec.
- Drag and drop of a folder onto the field.

## Design

### Options compared

| | (A) Preload bridge with one IPC call **(chosen)** | (B) Daemon-served folder browser | (C) Daemon spawns a system dialog |
|---|---|---|---|
| What the user sees | The native dialog of the OS | A list of folders inside the page | The native dialog, from another process |
| Browser case | No button | Works there too | Works only on the computer of the daemon |
| New surface | One `ipcMain.handle` channel, main frame of the daemon origin only | An authenticated HTTP route that lists any folder of the user | A child process per platform (PowerShell `FolderBrowserDialog`, `osascript`, `zenity`/`kdialog`), each with its own failure cases |
| Size **[Inference]** | ~40 lines in `desktop/`, ~60 on the page, tests | A route, a page component, paging, hidden-folder rules, tests: several times (A) | Three platform scripts and their detection |

(A) is chosen: it is what the reviewer asked for, and it is the smallest. (B) is kept as open question 2. (C) is turned down: three platform paths and a dialog that may open behind the window.

### The bridge

- **`desktop/src/preload.ts`** (new; bundled by `scripts/desktop-stage.cjs` to `desktop/app/preload.js` next to `main.js`, and added to `files` in `desktop/electron-builder.yml`). With `sandbox: true` a preload may `require('electron')` for `contextBridge` and `ipcRenderer` only **[Unverified]** (Electron's sandbox documentation; to be confirmed by the smoke check below). It exposes:

  ```ts
  // window.xdevDesktop, in the main world of the main frame only
  contextBridge.exposeInMainWorld('xdevDesktop', {
    version: 1,
    pickPath: (kind: 'folder' | 'workspaceFile', defaultPath?: string): Promise<string | undefined> =>
      ipcRenderer.invoke('xdev:pick-path', kind, defaultPath)
  });
  ```

  Nothing else: no `ipcRenderer` object, no `send`, no listener. A preload runs only in the main frame, since `nodeIntegrationInSubFrames` stays `false` **[Unverified]**; the sandboxed `/view/*` frames therefore get no `xdevDesktop`.

- **`desktop/src/main.ts`**: `webPreferences.preload` set to the bundled file (absolute path from `__dirname`); every other web preference unchanged. One handler:

  ```ts
  ipcMain.handle('xdev:pick-path', async (event, kind, defaultPath) => {
    const request = pickRequest({ senderUrl: event.senderFrame?.url, isMainFrame: event.senderFrame === win?.webContents.mainFrame, kind, defaultPath }, policy);
    if (!request || !win || picking) return undefined;
    picking = true;
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, request.options);
      return canceled ? undefined : filePaths[0];
    } finally { picking = false; }
  });
  ```

- **`src/desktop/policy.ts`**: a pure `pickRequest(input, context)` that returns the dialog options or `undefined`. It refuses:
  - a sender that is not the window's main frame, or whose URL is not `http://127.0.0.1:P/` (the daemon page, with `allowedNavigation`) **and** path `/` (not `/view/*`);
  - a `kind` other than `'folder'` or `'workspaceFile'`;
  - a `defaultPath` that is not a string, is longer than 4096 characters, or is not absolute; such a `defaultPath` is dropped (the dialog opens without it), not the request.

  Options: `folder` → `{ properties: ['openDirectory', 'createDirectory'] }` (`createDirectory` is macOS only **[Unverified]**); `workspaceFile` → `{ properties: ['openFile'], filters: [{ name: 'VS Code workspace', extensions: ['code-workspace'] }] }`; both with `defaultPath` when kept.
- **One dialog at a time** (`picking`): a second call while one is open answers `undefined` at once. The dialog is modal to the window.
- **Smoke run**: the handler is installed, but a smoke run never calls it; the smoke check adds only `"bridge": true` when `window.xdevDesktop?.version === 1` in the loaded page (a `executeJavaScript` read in the smoke path, which already reads the page).

### The page

- **`src/daemon/web/desktop-bridge.ts`** (new): `desktopBridge(): DesktopBridge | undefined` reads `window.xdevDesktop` and returns it only when `version === 1` and `pickPath` is a function. The type is declared here; the page never assumes the bridge exists.
- **`src/daemon/web/ui/common.tsx`**: a `BrowseButton({ kind, label, current, onPick })` that renders nothing without the bridge; with it, a secondary small button that calls `pickPath(kind, current || undefined)` and passes a non-empty answer to `onPick`. While the dialog is open the button is busy. A rejected promise is shown as the field's error text "The folder dialog did not open." and is not retried.
- **AccountsPage** (`OpenDialog`): `BrowseButton kind="folder"` under the typed Folder field; `onPick` sets `typed` and clears the error.
- **ProjectsPage** (`AddProjectDialog`): two buttons under the Path field, `kind="folder"` ("Browse folder…") and `kind="workspaceFile"` ("Browse workspace file…"); `onPick` sets `path` and clears the error.
- The daemon checks the path as today (`src/daemon/accounts.ts:179-195`, `src/daemon/projects.ts`); the button changes nothing on the server.

### Security

- **[Inference]** What a page script could do with the bridge: open a folder dialog and learn the path the user then chooses. It could do the same by asking the user to type it. It cannot read a file, list a folder, or learn a path the user did not choose. The `/view/*` frames, which show content of others, have no bridge.
- Terminal output is untrusted, but it reaches the page as text in xterm; it does not run script in the page **[Inference]** (the standalone spec part 3.10 and the desktop spec §4 hold on this). A script that could run in the page could already act on the daemon with the page's session, which is a larger power than this bridge.
- The desktop spec's "no IPC" line gets an amendment that names this one channel and its checks, so a later channel needs its own spec.

## Files and symbols to change

| File | Change |
|---|---|
| `desktop/src/preload.ts` | New, as above |
| `desktop/src/main.ts` | `webPreferences.preload`; `ipcMain.handle('xdev:pick-path', …)` with `picking`; smoke marker `bridge` |
| `desktop/electron-builder.yml` | `files`: add `app/preload.js` |
| `desktop/tsconfig.json` | Include `src/preload.ts` if its `include` does not already |
| `scripts/desktop-stage.cjs` | `bundleMain` also bundles `desktop/src/preload.ts` to `desktop/app/preload.js` (same esbuild options, `external: ['electron']`) |
| `src/desktop/policy.ts` | `pickRequest` |
| `src/daemon/web/desktop-bridge.ts` | New, `desktopBridge` and its type |
| `src/daemon/web/ui/common.tsx` | `BrowseButton` |
| `src/daemon/web/ui/AccountsPage.tsx`, `src/daemon/web/ui/ProjectsPage.tsx` | The buttons |
| `docs/specs/2026-12-15-desktop-app-design.md` | §3 item 3 and §4 web preferences: an amendment line pointing here |
| `README.md` (desktop part), `CHANGELOG.md` | Unreleased line: "Desktop app: a Browse… button picks the folder of a terminal or a project with the system dialog." |

## Acceptance checks

| # | Check | Done when |
|---|---|---|
| B1 | `test/desktop-policy.test.cjs`: `pickRequest` | Accepts the main frame of `http://127.0.0.1:P/` with both kinds; refuses a subframe, `/view/x`, another port, `localhost`, an unknown kind; drops a relative, too long, or non-string `defaultPath` and keeps the request |
| B2 | `test/desktop-main.test.cjs` (reads the sources) | `main.ts` still has `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `nodeIntegrationInSubFrames: false`; `preload.ts` exposes exactly `version` and `pickPath` and calls only `ipcRenderer.invoke('xdev:pick-path', …)`; the only `ipcMain` call in `main.ts` is that `handle` |
| B3 | `test/desktop-stage.test.cjs` | Staging writes `desktop/app/preload.js` next to `main.js` (in the test's temp folder) |
| B4 | `test/daemon-web-page.test.cjs` (jsdom) | Without `window.xdevDesktop`: no Browse button in either dialog. With a stub bridge: the Accounts dialog shows one button, the Projects dialog two; a picked path fills the field; `undefined` leaves it; a rejected promise shows "The folder dialog did not open." |
| B5 | `npm test` | Passes |
| B6 | Desktop CI (`.github/workflows/desktop.yml`), Windows and macOS smoke | The smoke marker has `"bridge": true` |
| B7 | By hand on Windows, release build from `node scripts/desktop-stage.cjs` | Accounts → Open terminal → No project → Browse… opens the Windows folder dialog; the chosen folder fills the field and the terminal opens there. Projects → Add → both buttons work. `xdev-ai open` in a browser shows no button |

## Open questions

**Decided by the reviewer on 2026-12-18:** 1, 2 and 3 as recommended.

1. **Amend the "no IPC" decision of the desktop spec for this one channel?** Recommended: yes, with the checks above. Without it the feature is (B) or nothing.
2. **The browser case.** Recommended: no button now; a daemon-served folder list (B) later, in its own spec, if browser users ask.
3. **Default folder of the dialog.** Recommended: the field's current text when it is an absolute path, else the OS default (the last folder used, on Windows **[Unverified]**).
