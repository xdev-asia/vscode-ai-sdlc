# The xDev AI desktop app on Linux x64: AppImage, .deb and the Chromium sandbox design

Status: **approved by the reviewer on 2026-12-18**, with the decisions under Open questions. Code is written after the reviewer approves its plan. Group D of the desktop work, the Linux half (the notify-only update check of [desktop spec §8](2026-12-15-desktop-app-design.md) has its own spec). It builds on the approved [desktop spec](2026-12-15-desktop-app-design.md): Linux x64, AppImage and `.deb`, Ubuntu LTS and Fedora x64 (its Open questions, "Decided", line 303), the artifact names of its §8 table (line 205), and the sandbox finding of its §10 (line 230).

**How this was checked.** electron-builder 26.18.0 (`desktop/package.json:12`) was read in the main checkout's installed copy, `E:/Codes/xDev/vscode-ai-sdlc/desktop/node_modules/app-builder-lib` (its `package.json` says `"version": "26.18.0"`). Paths below that start with `app-builder-lib/` are in that folder. No Linux computer or runner was used for this spec, so every statement about what a running system does (AppArmor, user namespaces, FUSE, Chromium) is labelled; the CI steps of the Acceptance checks are what prove or refute them.

## Goal

1. A developer on **Ubuntu 24.04 or later (LTS), x64** installs `xdev-ai_<version>_amd64.deb`, starts *xDev AI* from the applications menu, and the window opens **with the Chromium sandbox on**.
2. A developer on **Fedora x64** (or another distribution without AppArmor's user-namespace limit) downloads `xDev-AI-<version>-x86_64.AppImage`, makes it executable, starts it, and the window opens with the sandbox on, with no root and no installer.
3. When the sandbox cannot start (the typical case: the AppImage on Ubuntu 24.04+), the app **says so in a message and does not open the page**. It never runs the page with `--no-sandbox` silently.
4. CI builds both files on `ubuntu-latest`, smoke-tests the installed `.deb` under `xvfb-run -a` **with the sandbox on**, checks the AppImage's refusal and its sandboxed start, and the release job adds both files to `SHA256SUMS` and the GitHub Release.
5. The app is a normal desktop citizen: a `.desktop` entry, the extension's icon, a window that the dock groups under that entry, and terminals whose `PATH` is the login shell's (already built for macOS and Linux in `desktop/src/main.ts:120-129`).

## Non-goals

- Linux arm64, `.rpm`, Snap, Flatpak (desktop spec open questions 2 and 10).
- An auto-updater. The `.deb` and the AppImage get the notify-only notice of desktop spec §8 like the other OSes (separate spec).
- Signing the `.deb` or an APT repository. Users download the file from the Release.
- Running the page without the sandbox, by any switch, environment variable or setting (open question 1 asks whether an explicit opt-in is ever wanted; the recommendation is no).
- An AppArmor profile or SUID helper for the AppImage (turned down in §2).
- Changes to the daemon, the pty host, or the page.

## Design

### §1 What electron-builder 26.18.0 does for Linux (read here)

| # | Fact | Where | Consequence |
| --- | --- | --- | --- |
| L1 | The `.deb` is built by fpm with an after-install and an after-remove script from `templates/linux/after-install.tpl` and `after-remove.tpl`, unless `linux.afterInstall` / `afterRemove` name other files | `app-builder-lib/out/targets/FpmTarget.js:61-71`, `:149-155`; `out/options/linuxOptions.d.ts:122-129` | We keep the stock scripts: they already do what §2 needs |
| L2 | After install, `chrome-sandbox` gets mode **4755** (SUID) only when `unshare --user true` fails; otherwise **0755** | `app-builder-lib/templates/linux/after-install.tpl:13-19` | **[Inference]** The script runs as root, for whom the Ubuntu limit does not apply, so on Ubuntu 24.04+ it sets 0755 and the sandbox relies on the AppArmor profile (L3), not on SUID |
| L3 | Every `.deb` carries an AppArmor profile: `abi <abi/4.0>`, profile `"<executable>"` attached to `"/opt/<sanitizedProductName>/<executable>"`, `flags=(unconfined)`, with the single rule `userns,`. It is copied to `resources/apparmor-profile` in the package | `app-builder-lib/templates/linux/apparmor-profile.tpl:1-9`; `FpmTarget.js:53-60`, `:143-145` | This is the "AppArmor profile in the `.deb`" answer of desktop spec §10, already built in |
| L4 | After install, when `apparmor_status --enabled` succeeds and a dry run (`apparmor_parser --skip-kernel-load --debug`) accepts the profile, it is copied to `/etc/apparmor.d/<executable>` and loaded with `apparmor_parser --replace --write-cache --skip-read-cache` (not in a chroot). If the dry run fails (an AppArmor without `abi/4.0`, for example Ubuntu 22.04) it prints "Skipping…" and goes on | `after-install.tpl:39-57` | On 22.04 no profile is needed (the comment at `:31-32` says the app runs without it there; **[Unverified]**) |
| L5 | After remove, the profile is unloaded (`apparmor_parser --remove`) and deleted | `app-builder-lib/templates/linux/after-remove.tpl:12-27` | `apt purge` leaves no profile; checked in CI (§4) |
| L6 | The `.deb` installs the app folder to `/opt/<sanitizedProductName>` (`installPrefix = "/opt"`), icons to `/usr/share/icons/hicolor/<size>/apps/<executable>.png`, and the desktop file to `/usr/share/applications/<desktop file name>.desktop`; the after-install links `/usr/bin/<executable>` | `FpmTarget.js:215-226`; `out/targets/LinuxTargetHelper.js:57`; `after-install.tpl:3-11` | With our names: `/opt/xDev AI/`, `/usr/bin/xdev-ai-desktop` (§5) |
| L7 | The `.deb` build **fails** without a homepage (package.json `homepage`, or a GitHub `repository`) and without `linux.maintainer` or an author with an email | `FpmTarget.js:76-97`; `out/appInfo.js:136-143` | `desktop/package.json` has none of these today (`desktop/package.json:1-14`), so §5 adds `homepage`, `license` and `linux.maintainer` |
| L8 | The Debian package name is `deb.packageName`, else the `package.json` name (`xdev-ai-desktop`); the default file name is `${name}_${version}_${arch}.${ext}` | `FpmTarget.js:99`, `:109-120`; `appInfo.js:118-121` | Spec §8's `xdev-ai_<version>_amd64.deb` needs `deb.packageName: xdev-ai` and `deb.artifactName` |
| L9 | The Linux executable name is `linux.executableName`, else the lower-cased `package.json` name: `xdev-ai-desktop` | `app-builder-lib/out/linuxPackager.js:15-16` | We set it explicitly (§5). It must **not** be `xdev-ai`: that is the npm CLI's command (`xdev-ai start`, desktop spec §7), and the `.deb` would link `/usr/bin/xdev-ai` over it (L6) |
| L10 | `${arch}` in an `artifactName` becomes `x86_64` for an AppImage and `amd64` for a `.deb` on x64; a user `artifactName` always expands `${arch}` | `node_modules/builder-util/out/arch.js:58-67`; `out/platformPackager.js:550-559` | `appImage.artifactName: xDev-AI-${version}-${arch}.${ext}` gives spec §8's name |
| L11 | **The AppImage's launcher adds `--no-sandbox` by itself**: its `AppRun` script runs `unshare -Ur true`, and when that fails (and the user gave no `--no-sandbox`) it starts the app with `--no-sandbox` "as an intentional fail-safe" | `app-builder-lib/out/targets/appimage/appImageUtil.js:205-225`, `:227-236` | On Ubuntu 24.04+ **[Inference]** `unshare -Ur` fails for a normal user, so the AppImage as built today would run **silently without the sandbox**. §2 turns this into a refusal |
| L12 | The `AppRun` text is generated in code, with no option to replace it; both AppImage toolsets use it | `appImageUtil.js:116-161`, `:166`; `:19`, `:52` | We cannot remove L11 by configuration **[Inference: no option reaches `generateAppRunScript`]**; the app must react to the flag (§2) |
| L13 | With the default toolset (`toolsets.appimage` unset or `"0.0.0"`), the AppImage's embedded desktop entry gets `Exec=AppRun --no-sandbox %U`, unless `executableArgs` is set | `app-builder-lib/out/targets/appimage/AppImageTarget.js:26-29`; `out/configuration.d.ts:357-368` | `linux.executableArgs: []` makes it `Exec=AppRun %U` (`?? defaultArgs` keeps an empty list, `AppImageTarget.js:28`; `buildExecArgs([])` is empty, `LinuxTargetHelper.js:45-47`). CI checks it (§4) |
| L14 | `AppRun` prepends the AppImage's folder to `PATH` and sets `LD_LIBRARY_PATH=$APPDIR/usr/lib`, `XDG_DATA_DIRS`, `GSETTINGS_SCHEMA_DIR`; the legacy toolset copies its runtime libraries into `usr/lib` | `appImageUtil.js:192-195`; `:56-58` | These variables would reach the daemon and every terminal (desktop spec fact 2: the daemon and pty host inherit the app's environment). §3 removes them |
| L15 | Nothing in the AppImage path sets a file mode on `chrome-sandbox`; the squashfs is made with `-all-root` | grep of `app-builder-lib/out/**/*.js` for `chrome-sandbox\|4755\|apparmor`: matches only `FpmTarget.js`, `snap/coreLegacy.js`, `snap/core24.js`, `blockmap/blockmap.js`; `appImageUtil.js:27`, `:61` | **[Inference]** A SUID helper inside an AppImage cannot work: the image is mounted by the user through FUSE, which mounts `nosuid` |
| L16 | The desktop entry: `Name`=productName, `Exec` = `"/opt/<product>/<executable>" %U` for the `.deb` (quoted when the path has a space), `Icon`=executable name, `StartupWMClass` = `desktopName` of package.json (minus `.desktop`) else productName, `Categories` = `linux.category` else `Utility` with a warning | `LinuxTargetHelper.js:201-255`, `:213-225`, `:230-237`, `:274-292`; `linux.syncDesktopName`: `out/options/linuxOptions.d.ts:53-61` | §5 sets `desktopName`, `syncDesktopName`, `category` |
| L17 | Icons for Linux come from the configured icon through `resolveIcon(…, "set")` | `LinuxTargetHelper.js:146-159` | The top-level `icon: ../server/public/icon-512.png` (`desktop/electron-builder.yml:22`) serves Linux too; **[Unverified]** which `hicolor` sizes it yields from one PNG (CI lists them, §4) |
| L18 | Default `.deb` dependencies: `libgtk-3-0 libnotify4 libnss3 libxss1 libxtst6 xdg-utils libatspi2.0-0 libuuid1 libsecret-1-0` | `FpmTarget.js:312-315` | **[Unverified]** that every name still resolves on Ubuntu 24.04/26.04 (some libraries were renamed with a `t64` suffix there); the CI `apt-get install ./…deb` step proves it on the runner's Ubuntu |

### §2 The sandbox answer per format

**`.deb` (Ubuntu 24.04+ and other Debian-based systems): the stock AppArmor profile of electron-builder (L3, L4), unchanged.** The profile grants `userns` to `/opt/xDev AI/xdev-ai-desktop` only, so Chromium's user-namespace sandbox starts; `chrome-sandbox` stays 0755 on such systems (L2) and becomes SUID only where user namespaces do not work at all. **[Inference]** This matches desktop spec §10's finding: exit code 133 (128 + SIGTRAP) is Chromium aborting because no sandbox could start, and the profile removes that cause. The CI smoke run of the **installed** `.deb` is the proof (§4, check L-CI-3); if it fails there, this design is wrong and the reviewer hears of it before any release.

Details we rely on and CI checks: the profile's attachment path contains a space (`/opt/xDev AI/…`), quoted in the template (`apparmor-profile.tpl:4`); **[Unverified]** that `apparmor_parser` accepts it, which the install step's "profile loaded" check (L-CI-3) shows.

**AppImage on systems where user namespaces work (Fedora, Debian, Ubuntu ≤ 22.04, Arch, …): the user-namespace sandbox, no root.** `AppRun`'s `unshare -Ur true` succeeds, so it adds no flag (L11) and Chromium sandboxes itself. **[Unverified]** for Fedora: that unprivileged user namespaces are allowed by default and SELinux does not block them; a by-hand check (L-H3).

**AppImage on Ubuntu 24.04+ (the user-namespace limit is on): the app refuses to run and says what to do.** Nothing that keeps the sandbox works there without root **[Inference]**: user namespaces need an AppArmor profile, which only root can load; a SUID helper cannot live in a FUSE-mounted image (L15). So:

1. `AppRun` adds `--no-sandbox` (L11). We do not fight that, because without the flag Chromium aborts with exit 133 **before our code can show anything** (desktop spec §10, line 230; **[Inference]** that the main process never reaches `app.whenReady`).
2. The app's main process checks, as its **first** action, whether it was started with the `no-sandbox` switch (`process.argv` and `app.commandLine.hasSwitch`, **[Unverified]** API name from memory). If so, on any OS, it creates **no window and no `BrowserWindow`**, starts **no daemon**, writes nothing, and shows a native message box (main-process GTK dialog, no web content):
   - Title: *xDev AI cannot start safely*.
   - For an AppImage (`APPIMAGE` is set): *This Linux blocks the Chromium sandbox for programs that are not installed (Ubuntu 24.04 and later restrict unprivileged user namespaces). xDev AI does not run without the sandbox. On Ubuntu, install the .deb package from the release page instead.*
   - Otherwise: *xDev AI was started with the option that turns off the Chromium sandbox. It does not run without the sandbox. Start it without that option.*
   - Buttons: *Open the release page* (opens `https://github.com/xdev-asia/vscode-ai-sdlc/releases` through `shell.openExternal`, which `externalUrl` of `src/desktop/policy.ts:73` allows) and *Quit*. Then it exits with **code 3** (the existing failures use 0 and 1: `desktop/src/main.ts:405`, `:415`).
3. In the smoke build (desktop spec §8), the same check prints `{"marker":"__XDEV_AI_SMOKE__","ok":false,"error":"sandbox-unavailable"}` instead of the dialog and exits 3, **before** `prepareSmoke` (`desktop/src/main.ts:409-411`), so CI can assert the refusal without a person.
4. The AppImage's own desktop entry gets no `--no-sandbox` (L13, `linux.executableArgs: []`), so an AppImage integration tool does not add the flag either.

**Options turned down.**

| Option | Why not |
| --- | --- |
| Keep `AppRun`'s silent `--no-sandbox` (electron-builder's default, L11) | The page shows output of programs and other sites' text inside terminals; desktop spec §4 runs it with `sandbox: true`, and §10 says `--no-sandbox` is not the answer |
| Ship `--no-sandbox` in the `.deb`'s `Exec` | Same; and the stock profile already makes the sandbox work |
| Always SUID `chrome-sandbox` in the `.deb` (a custom `afterInstall`) | More code than the stock script, a root-owned SUID binary on every system; electron-builder's script already picks SUID only where user namespaces are missing (L2). **[Unverified]** that Chromium prefers the user-namespace sandbox when both exist |
| An AppArmor profile for the AppImage, installed by the user with `sudo` | The image is mounted at a random `/tmp/.mount_*` path, so the profile would need a wildcard over a folder any user can write to, which grants `userns` to any program placed there **[Inference]**; and it needs root, at which point the `.deb` is the simpler answer |
| Turning the limit off system-wide (`sysctl kernel.apparmor_restrict_unprivileged_userns=0`) in our docs | Weakens the whole computer for one app; we only use it on the throwaway CI runner (§4) |
| An explicit opt-in to run without the sandbox (a switch or `desktop.json` key) | Not in the first release; open question 1 |
| The static-runtime AppImage toolset (`toolsets.appimage: "1.0.3"`, beta) | It does not change the sandbox (same `AppRun`, L12); it would remove the FUSE 2 library need **[Unverified]**; open question 3 |
| A Snap or Flatpak | Non-goal of the desktop spec (line 25) |

### §3 AppImage: a stable home for the daemon, and a clean environment

Two problems that only the AppImage has, both **[Inference]** from reading, to be confirmed by the first task of the plan:

- **The daemon outlives the app, the mount does not.** The daemon and the pty host run the bundled Node and the daemon's files from `resources/` (`src/desktop/app-support.ts:28-37`) and keep running after the app quits (desktop spec fact 2, check D13). Inside an AppImage `resources/` is the FUSE mount (or, with `--appimage-extract-and-run`, a temporary folder), which goes away when the app exits. A later request for a file of the page, or a later `require`, would then fail, and the next app start, mounted at a new path, reuses a daemon whose files are gone.
- **`AppRun`'s variables leak** (L14): `LD_LIBRARY_PATH` pointing at the image's libraries, the image folder first in `PATH`, `APPDIR`, `APPIMAGE`, `ARGV0`, `OWD`. The login-shell `PATH` read (`desktop/src/main.ts:94-129`) inherits them, and so does every terminal.

Design:

1. When `APPIMAGE` is set, before it starts a daemon the app copies `resources/node` and `resources/daemon` once per version to `${XDG_DATA_HOME:-~/.local/share}/xdev-ai/runtime/<version>/` (writing a `complete` marker last; a folder without it is removed and copied again), and builds its `AppLayout` from that folder by passing it as `resourcesPath` to `appLayout` (`src/desktop/app-support.ts:28`). The `.deb` and the other OSes do not change. In the smoke build the copy goes under the smoke's temp root, so a smoke run writes nothing outside it (desktop spec §8). Old version folders are left alone in this release (open question 4).
2. When `APPIMAGE` is set, the environment given to the login shell and to the daemon is cleaned: `APPDIR`, `APPIMAGE`, `ARGV0`, `OWD` and `APPIMAGE_*` removed; entries under `$APPDIR` removed from `PATH`, `LD_LIBRARY_PATH`, `XDG_DATA_DIRS`, `GSETTINGS_SCHEMA_DIR`, and a variable left empty is removed. The cleaned environment is passed to the daemon even when the login shell is not read (today `env` is `undefined` then, `desktop/src/main.ts:122-123`, so the daemon inherits `process.env`).

Turned down: documenting "AppImage terminals stop when the app quits" (breaks the approved D13 for one format); running the daemon from the mount with a keep-alive (the app would have to stay running, against desktop spec §4).

### §4 CI (`.github/workflows/desktop.yml`)

**Matrix row** (next to `desktop.yml:44-55`):

```yaml
- os: ubuntu-latest
  node_platform: linux-x64
  node_archive: tar.gz          # the existing tar -xzf branch, desktop.yml:106-107
  node_file: bin/node
  app: out/linux-unpacked/xdev-ai-desktop
  installer: |
    desktop/out/*.AppImage
    desktop/out/*.deb
```

`ubuntu-latest` was Ubuntu 26.04 in the desktop spike (desktop spec line 226). **[Inference]** `node-v<version>-linux-x64.tar.gz` exists on nodejs.org; the existing step checks it against `SHASUMS256.txt` and fails loudly if not (`desktop.yml:94-98`).

**Steps changed or added** (Linux only unless stated; existing steps keep their order):

| Step | Change |
| --- | --- |
| Install the display and AppImage tools | New, `runner.os == 'Linux'`: `command -v xvfb-run \|\| sudo apt-get install -y xvfb`. **[Unverified]** whether the runner has `xvfb-run`; the spike ran under it (desktop spec D12, line 268) |
| Pack the app folder (`desktop.yml:120-122`) | Linux packs the **smoke installers** instead of `--dir`: `npx --no-install electron-builder --publish never` builds the `linux` targets of the yml (`.deb`, AppImage) and `out/linux-unpacked/`. A matrix field `pack_args` (`--dir` for Windows and macOS, empty for Linux) keeps one step. These smoke installers are never uploaded |
| Load the pty library (`desktop.yml:124-128`) | A Linux branch: `resources=desktop/out/linux-unpacked/resources; node="$resources/node/node"` |
| Run the packed app with `--smoke` (`desktop.yml:129-145`) | `if: runner.os != 'Linux'` (the unpacked folder has no sandbox on the runner) |
| **L-CI-3** Install the smoke `.deb` and run it with `--smoke` | New: `sudo apt-get install -y ./desktop/out/xdev-ai_*_amd64.deb`; check the profile is loaded (`sudo grep -q '^xdev-ai-desktop ' /sys/kernel/security/apparmor/profiles`, **[Unverified]** file format; `sudo aa-status` as the alternative); `stat -c '%a %U' '/opt/xDev AI/chrome-sandbox'` is `755 root` or `4755 root`; then `xvfb-run -a '/opt/xDev AI/xdev-ai-desktop' --smoke`, with the same exit-code and marker checks as `desktop.yml:134-145`, and the smoke line must carry `"sandbox":"on"` (below). Last: `sudo apt-get purge -y xdev-ai`, and the profile is no longer listed (L5) |
| **L-CI-4** The AppImage refuses without the sandbox | New: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=1` (fails the step if the key is missing; **[Unverified]** key name, Ubuntu 23.10+), assert `! unshare -Ur true`, then `APPIMAGE_EXTRACT_AND_RUN=1 xvfb-run -a ./desktop/out/*.AppImage --smoke` must exit **3** and print `"error":"sandbox-unavailable"`. **[Unverified]** that the legacy runtime honours `APPIMAGE_EXTRACT_AND_RUN` (it avoids needing FUSE 2 on the runner); the fallback is `sudo apt-get install -y libfuse2t64` |
| **L-CI-5** The AppImage runs sandboxed where user namespaces work | New: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, run the AppImage `--smoke` as above, expect exit 0, the ok marker, `"sandbox":"on"` and `"runtime":"appimage-copy"` (§3); then set the key back to 1. This stands in for Fedora on the runner |
| Pack the installer (`desktop.yml:160-166`) | Unchanged; on Linux it makes the release `.deb` and AppImage |
| **L-CI-6** Check the Linux packages (tag runs) | New, replaces the macOS-only `spawn-helper` idea for Linux: exactly one `desktop/out/xDev-AI-$version-x86_64.AppImage` and one `desktop/out/xdev-ai_${version}_amd64.deb`. `dpkg-deb -f … Package` is `xdev-ai`; `dpkg-deb -I … postinst` contains `apparmor_parser --replace`; `dpkg-deb -c` lists `./opt/xDev AI/resources/apparmor-profile`, `./opt/xDev AI/chrome-sandbox`, `./opt/xDev AI/resources/node/node` with mode `-rwxr-xr-x`, `./usr/share/applications/xdev-ai-desktop.desktop` and an icon under `./usr/share/icons/hicolor/`. Extract the desktop file (`dpkg-deb -x` to a temp folder): `Exec="/opt/xDev AI/xdev-ai-desktop" %U`, `StartupWMClass=xdev-ai-desktop`, `Categories=Development;`, and no `--no-sandbox`. `./…AppImage --appimage-extract` in a temp folder: its `.desktop` has `Exec=AppRun %U` and no `--no-sandbox`; `squashfs-root/resources/node/node` is executable. Install the release `.deb`, check the profile is loaded, purge it |
| Put the installer sizes in the job summary (`desktop.yml:195-213`) | Loop over the lines of `matrix.installer`; each pattern must match exactly one file (today the step expects one file in total, `:200-204`) |
| `upload-artifact` (`desktop.yml:214-219`) | Unchanged; `path` takes the two-line `installer` |

**What gives the smoke run a working sandbox, and why no `--no-sandbox` is in the release path:** L-CI-3 runs the **installed** `.deb`, whose own after-install loaded the AppArmor profile, exactly as a user's `apt install` does; L-CI-5 lifts the runner's limit only for a throwaway VM, only around the AppImage run, to stand in for a system without the limit. Neither step, the yml, nor `desktop/src` contains the text `no-sandbox` (a test checks it, §6).

**How the smoke run knows the sandbox is on** (`"sandbox":"on"` in its result line): the smoke build reports `on` only when the `no-sandbox` switch is absent (§2) **and** the renderer of its window shows `Seccomp:\t2` in `/proc/<pid>/status` (pid from `webContents.getOSProcessId()`). **[Unverified]** that Chromium's renderer sandbox shows up as seccomp mode 2 there and that the file is readable by the same user; the first CI task measures it and, if it is not, drops the second condition and says so in the plan. **[Inference]** The first condition alone already implies the sandbox: the spike showed Chromium does not start on the runner without the sandbox unless the flag is given.

**Release job** (`desktop.yml:221-291`):

- *Write SHA256SUMS* (`:247-258`): expect exactly one each of `*.exe`, `*.dmg`, `*.AppImage`, `*.deb`, and hash the four into `SHA256SUMS`; the error text names all four.
- *Create the release or add the files it lacks* (`:264`): `files=(release/*.exe release/*.dmg release/*.AppImage release/*.deb release/SHA256SUMS)`. The create-or-upload logic is unchanged.
- The header comment (`desktop.yml:3-11`) names Linux x64.

### §5 Desktop integration and package settings

`desktop/electron-builder.yml` gets (the existing keys stay):

```yaml
linux:
  target:
    - target: AppImage
      arch: x64
    - target: deb
      arch: x64
  executableName: xdev-ai-desktop   # not xdev-ai: the npm CLI's command (L9)
  executableArgs: []                # no --no-sandbox in the AppImage's desktop entry (L13)
  category: Development
  syncDesktopName: true
  synopsis: A window over the xDev AI page and its terminals
  maintainer: xDev AI SDLC <tdduy.dev@gmail.com>   # open question 2, decided 2026-12-18
appImage:
  artifactName: xDev-AI-${version}-${arch}.${ext}
deb:
  packageName: xdev-ai
  artifactName: xdev-ai_${version}_${arch}.${ext}
```

`desktop/package.json` gets `"homepage": "https://github.com/xdev-asia/vscode-ai-sdlc"`, `"license": "Apache-2.0"` (the root's, `package.json:9`; it becomes the `.deb`'s `License`, `FpmTarget.js:209`) and `"desktopName": "xdev-ai-desktop.desktop"`, so the `.desktop` file name, `StartupWMClass` and Electron's app id agree (L16; **[Unverified]** that Electron takes its Wayland app id from `desktopName`, as the comment at `LinuxTargetHelper.js:227-229` says).

- **Desktop entry:** generated by electron-builder (L16): `Name=xDev AI`, `Exec="/opt/xDev AI/xdev-ai-desktop" %U` (`.deb`) or `Exec=AppRun %U` (AppImage), `Icon=xdev-ai-desktop`, `StartupWMClass=xdev-ai-desktop`, `Categories=Development;`. No custom template.
- **Icon:** `server/public/icon-512.png` through the existing top-level `icon` (L17). No new image file.
- **The AppImage on the user's menu:** the user runs it directly; desktop integration of an AppImage is up to the user's tools (README note).
- **`PATH` of the terminals:** already read from the login shell on every OS but Windows (`desktop/src/main.ts:120-129`, `src/desktop/shell-env.ts`). Linux adds only §3's cleaning for the AppImage. Desktop spec §10 check 10 found no `PATH` difference on Linux runners; a GUI launch on a real desktop is by-hand check L-H4 (= desktop spec D22).

### §6 What the code plan must also change

- `test/desktop-main.test.cjs:63-64` asserts there is **no** `linux:` section in the yml; it becomes a test of §5's keys (targets, `executableName: xdev-ai-desktop`, `executableArgs: []`, the two `artifactName`s, `packageName: xdev-ai`).
- `test/desktop-main.test.cjs:42-45` (no `no-sandbox` text in `desktop/src` or the yml) stays, and also covers `.github/workflows/desktop.yml`. The switch name the app checks for therefore lives in `src/desktop/linux-sandbox.ts` as a constant, not in `desktop/src`.

## Files and symbols to change

- New `src/desktop/linux-sandbox.ts` (pure, no `electron` import, like `src/desktop/policy.ts`): `noSandboxSwitch` (`'no-sandbox'`), `sandboxExitCode` (`3`), `releasePageUrl`, `sandboxRefusal({ switchGiven, appImage }): { title, message, detail } | undefined`.
- New `src/desktop/linux-runtime.ts` (pure): `appImageRuntimeFolder({ env, home, version })`, `appImageEnv(env): NodeJS.ProcessEnv` (§3 cleaning), `runtimeCopyPlan({ resourcesPath, target, markerExists })` (what to copy, in what order, marker last).
- `desktop/src/main.ts`: at the top, before the smoke preparation (`:409`) and the instance lock (`:427`), call `sandboxRefusal`; refuse as §2 (dialog, or the smoke line), exit `sandboxExitCode`. In `start()` (`:390-391`), when `APPIMAGE` is set, copy per `runtimeCopyPlan` and pass the runtime folder to `appLayout`. In `readLoginShell` (`:106`) and `terminalEnv` (`:120-129`) use `appImageEnv` when `APPIMAGE` is set. The smoke result gains `sandbox` and `runtime` fields (`desktop/src/smoke.ts:37` `emitSmoke` takes any record already).
- `desktop/electron-builder.yml`: the `linux`, `appImage`, `deb` keys of §5, and a comment citing L3/L11/L13.
- `desktop/package.json`: `homepage`, `license`, `desktopName`.
- `.github/workflows/desktop.yml`: §4.
- Tests: new `test/desktop-linux-sandbox.test.cjs`, `test/desktop-linux-runtime.test.cjs` (against `dist/desktop/`, like `test/desktop-shell-env.test.cjs`); `test/desktop-main.test.cjs` as §6.
- `README.md`: Linux install (Ubuntu: the `.deb`; Fedora and others: the AppImage, `chmod +x`, FUSE 2 library or `--appimage-extract-and-run`; what the sandbox message means). `CHANGELOG.md` under **Unreleased**: "Desktop app: Linux x64 AppImage and .deb".
- Not changed: `src/daemon/**`, the page, `scripts/desktop-stage.cjs` (**[Inference]** it already stages `linux-x64`'s Node and pty package when given that Node; the CI pty step proves it), the Windows and macOS rows.

**Task split for the code plan** (test-first, each brief names this spec):

| # | Task | Files | Parallel | Depends |
| --- | --- | --- | --- | --- |
| 1 | `sandboxRefusal` and constants, with table tests (switch given/absent × AppImage/not; the texts name the `.deb` only for the AppImage) | `src/desktop/linux-sandbox.ts`, `test/desktop-linux-sandbox.test.cjs` | yes | — |
| 2 | `appImageEnv`, `appImageRuntimeFolder`, `runtimeCopyPlan`, with tests (APPDIR entries removed from each list variable, empty variables dropped, other variables kept; `XDG_DATA_HOME` vs `~/.local/share`; marker last; incomplete folder recopied) | `src/desktop/linux-runtime.ts`, `test/desktop-linux-runtime.test.cjs` | yes | — |
| 3 | yml and package.json settings, and the `test/desktop-main.test.cjs` changes of §6 | `desktop/electron-builder.yml`, `desktop/package.json`, `test/desktop-main.test.cjs` | yes | — |
| 4 | Wire 1 and 2 into the main process, the smoke fields | `desktop/src/main.ts`, `desktop/src/smoke.ts` | no | 1, 2 |
| 5 | The workflow (§4), first run on a pull request; report the measured facts (seccomp line, `APPIMAGE_EXTRACT_AND_RUN`, profile listing, runner's `xvfb-run`, icon sizes, `.deb` dependencies) back into this spec's labels | `.github/workflows/desktop.yml` | no | 3, 4 |
| 6 | README and CHANGELOG | `README.md`, `CHANGELOG.md` | yes | — |

## Acceptance checks

Tests (`npm test`, no Electron):

- **L1 Refusal rule.** `sandboxRefusal` returns a refusal whenever the switch is given, on every platform, and `undefined` otherwise; the AppImage text names the `.deb` and the release page; neither text suggests the switch.
- **L2 AppImage environment.** `appImageEnv` with `APPDIR=/tmp/.mount_x` removes `APPDIR`, `APPIMAGE`, `ARGV0`, `OWD`, `APPIMAGE_EXTRACT_AND_RUN`; turns `PATH=/tmp/.mount_x:/tmp/.mount_x/usr/sbin:/usr/bin` into `/usr/bin`; removes `LD_LIBRARY_PATH=/tmp/.mount_x/usr/lib`; keeps `HOME`, `LANG`, `SSH_AUTH_SOCK` unchanged.
- **L3 Runtime folder.** `appImageRuntimeFolder` gives `$XDG_DATA_HOME/xdev-ai/runtime/<v>` and falls back to `<home>/.local/share/…`; `runtimeCopyPlan` writes the marker last and recopies a folder without it.
- **L4 Config.** `test/desktop-main.test.cjs`: the yml has the §5 Linux keys, no `no-sandbox` text in `desktop/src`, the yml, or `desktop.yml`.

CI (`.github/workflows/desktop.yml`, `ubuntu-latest` row; done = all green on a pull request and on a tag run):

- **L-CI-1** The Node archive passes its SHA check; the pty library loads from `desktop/out/linux-unpacked/resources/daemon`.
- **L-CI-3** The installed smoke `.deb`: profile loaded, `chrome-sandbox` owned by root, `--smoke` exits 0 with the ok marker and `"sandbox":"on"`; after purge the profile is gone.
- **L-CI-4** The AppImage with the limit on exits 3 with `"error":"sandbox-unavailable"`.
- **L-CI-5** The AppImage with the limit off exits 0 with the ok marker, `"sandbox":"on"`, `"runtime":"appimage-copy"`.
- **L-CI-6** (tag runs) The package checks of §4; the job summary lists both Linux files with sizes; the release job's `SHA256SUMS` has four lines and the Release gets both Linux files.

By a person, once before the first Linux release and on each release (desktop spec D11–D17 apply as well):

- **L-H1 Ubuntu 24.04 LTS desktop (and 26.04 when it is the current LTS), x64:** `sudo apt install ./xdev-ai_<v>_amd64.deb`; *xDev AI* is in the applications menu with the icon; it opens signed in; the dock shows one icon for the window; `cat /proc/$(pgrep -f 'type=renderer' | head -1)/status | grep Seccomp` shows `2`; `sudo apt purge xdev-ai` removes the menu entry and `/etc/apparmor.d/xdev-ai-desktop`.
- **L-H2 Ubuntu 24.04, the AppImage:** `chmod +x`, start it: the message of §2 appears, no window and no daemon start (`~/.local/share/xdev-ai` gets no `runtime` folder, no `daemon.json` changes); *Open the release page* opens the browser.
- **L-H3 Fedora (current release), x64, the AppImage:** starts with the sandbox on (same Seccomp check); a terminal opens and echoes; quit the app, the daemon still serves the page (`curl -s http://127.0.0.1:<port>/` answers) and the next start reuses it (D13, D15); `runtime/<v>` exists. Note whether FUSE 2 had to be installed.
- **L-H4 PATH (= desktop spec D22) on the Ubuntu and Fedora desktops:** started from the menu, a terminal finds `claude` installed through `nvm`, and `echo $LD_LIBRARY_PATH` is empty in an AppImage-started terminal.

## Open questions

**Decided by the reviewer on 2026-12-18.** 1, 3, 4 and 5: as recommended. 2: `linux.maintainer` is `xDev AI SDLC <tdduy.dev@gmail.com>`; the reviewer named this name and address for the package, and knows that it is public in the repository and in the `.deb` metadata (`dpkg -s xdev-ai`).

1. **An opt-in to run without the sandbox?** Recommended: none in the first release; the AppImage on Ubuntu 24.04+ refuses and points to the `.deb`. Alternative: a `desktop.json` key `"allowNoSandbox": true` that a user sets by hand, with the risk stated in the README.
2. **Debian maintainer field** (`linux.maintainer`, required by L7). Which name and email may the package carry? I cannot verify a project address. Recommended: a team address the reviewer names; without one, `xDev Asia` with no email **[Unverified]** that dpkg accepts a maintainer without an email.
3. **AppImage toolset.** Recommended: the default legacy toolset (`0.0.0`, stable), with the README naming the FUSE 2 package and `--appimage-extract-and-run`. Alternative: `toolsets.appimage: "1.0.3"` (beta, `configuration.d.ts:362-364`), which **[Unverified]** needs no FUSE 2 library.
4. **Old AppImage runtime folders** (`~/.local/share/xdev-ai/runtime/<old version>`). Recommended: keep them in this release (a running daemon may use one); remove folders of versions with no running daemon in a later release.
5. **Ubuntu 22.04.** Recommended: supported by the `.deb` without a profile (L4) and by the AppImage (no limit there), but only the current LTS is checked by hand, as decided on 2026-12-15.
