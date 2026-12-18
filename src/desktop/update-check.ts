import { olderVersion } from './app-support';

/**
 * The notify-only update check of the desktop app (docs/specs/2026-12-15-desktop-app-design.md, section 8). Pure: the main process fetches
 * `releasesUrl` and hands the JSON here. Nothing is downloaded or installed; the menu opens the release page in the system browser.
 */

export const releasesUrl = 'https://api.github.com/repos/xdev-asia/vscode-ai-sdlc/releases?per_page=30';

const releasePage = 'https://github.com/xdev-asia/vscode-ai-sdlc/releases/';
const desktopAsset = /\.(exe|dmg|AppImage|deb)$/;
const tagPattern = /^v(\d+\.\d+\.\d+)$/;

/** The newest published release with a desktop asset whose version is higher than `appVersion`; `undefined` when none or the input is malformed. */
export function newerDesktopRelease(json: unknown, appVersion: string): { version: string; url: string } | undefined {
  try {
    if (!Array.isArray(json)) return undefined;
    let best: { version: string; url: string } | undefined;
    for (const item of json as unknown[]) {
      if (typeof item !== 'object' || item === null) continue;
      const { tag_name, draft, prerelease, html_url, assets } = item as Record<string, unknown>;
      if (draft !== false || prerelease !== false) continue;
      if (typeof tag_name !== 'string' || typeof html_url !== 'string' || !html_url.startsWith(releasePage) || !Array.isArray(assets)) continue;
      const tag = tagPattern.exec(tag_name);
      if (!tag) continue;
      const carriesDesktop = (assets as unknown[]).some(asset =>
        typeof asset === 'object' && asset !== null && typeof (asset as Record<string, unknown>).name === 'string' && desktopAsset.test((asset as { name: string }).name));
      if (!carriesDesktop) continue;
      const version = tag[1];
      if (!olderVersion(appVersion, version)) continue;
      if (!best || olderVersion(best.version, version)) best = { version, url: html_url };
    }
    return best;
  } catch {
    return undefined;
  }
}
