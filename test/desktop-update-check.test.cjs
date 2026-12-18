const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const { newerDesktopRelease, releasesUrl } = require('../dist/desktop/update-check.js');

// The notify-only update check (docs/specs/2026-12-15-desktop-app-design.md, section 8).

const base = 'https://github.com/xdev-asia/vscode-ai-sdlc/releases/tag/';
const release = (tag, assets, extra = {}) => ({
  tag_name: tag, draft: false, prerelease: false, html_url: `${base}${tag}`, assets: assets.map(name => ({ name })), ...extra
});

describe('newerDesktopRelease', () => {
  test('the URL asks for the releases of the repository', () => {
    assert.equal(releasesUrl, 'https://api.github.com/repos/xdev-asia/vscode-ai-sdlc/releases?per_page=30');
  });

  test('a newer release with an .exe asset is offered', () => {
    assert.deepEqual(newerDesktopRelease([release('v1.2.3', ['xdev-ai-1.2.3.exe'])], '1.2.2'), { version: '1.2.3', url: `${base}v1.2.3` });
  });

  test('every desktop asset kind counts', () => {
    for (const name of ['a.exe', 'a.dmg', 'a.AppImage', 'a.deb']) {
      assert.equal(newerDesktopRelease([release('v2.0.0', [name])], '1.0.0')?.version, '2.0.0', name);
    }
  });

  test('the newest of several is chosen, whatever the order', () => {
    const list = [release('v1.3.0', ['a.dmg']), release('v1.10.0', ['a.dmg']), release('v1.9.0', ['a.dmg'])];
    assert.equal(newerDesktopRelease(list, '1.0.0')?.version, '1.10.0');
  });

  test('the same version or an older one gives nothing', () => {
    assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'])], '1.2.3'), undefined);
    assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'])], '1.3.0'), undefined);
  });

  test('a newer release with only a .vsix asset is not offered', () => {
    assert.equal(newerDesktopRelease([release('v1.2.3', ['xdev-ai-1.2.3.vsix'])], '1.0.0'), undefined);
    assert.equal(newerDesktopRelease([release('v1.2.3', [])], '1.0.0'), undefined);
  });

  test('a draft or a prerelease is skipped', () => {
    assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'], { draft: true })], '1.0.0'), undefined);
    assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'], { prerelease: true })], '1.0.0'), undefined);
  });

  test('a tag with a suffix or without v is skipped', () => {
    assert.equal(newerDesktopRelease([release('v1.2.3-rc', ['a.exe'])], '1.0.0'), undefined);
    assert.equal(newerDesktopRelease([release('1.2.3', ['a.exe'])], '1.0.0'), undefined);
  });

  test('a url outside the repository releases is refused', () => {
    for (const html_url of ['https://evil.example/xdev-asia/vscode-ai-sdlc/releases/tag/v1.2.3', 'https://github.com/other/repo/releases/tag/v1.2.3', 'http://github.com/xdev-asia/vscode-ai-sdlc/releases/tag/v1.2.3', 'javascript:alert(1)', 3]) {
      assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'], { html_url })], '1.0.0'), undefined, String(html_url));
    }
  });

  test('malformed input gives undefined and never throws', () => {
    for (const json of [undefined, null, 3, 'x', {}, { tag_name: 'v9.0.0' }, [], [null], [3], ['x'], [{}], [{ tag_name: 3 }], [{ tag_name: 'v9.0.0', assets: 'a.exe' }], [{ tag_name: 'v9.0.0', html_url: base, assets: [null, 3, {}] }]]) {
      assert.equal(newerDesktopRelease(json, '1.0.0'), undefined, JSON.stringify(json));
    }
    assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'])], 'not a version'), undefined);
    assert.equal(newerDesktopRelease([release('v1.2.3', ['a.exe'])], undefined), undefined);
  });
});
