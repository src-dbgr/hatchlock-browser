import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHROME_PERMISSIONS, GECKO_ID, OPTIONAL_HOST_PERMISSIONS, PERMISSIONS, devKey, manifest } from '../scripts/manifest.mjs';
import { INLINE_SCRIPT } from '../src/background/inline';
import { INLINE_MENU_ORIGINS } from '../src/shared/settings';

const root = new URL('../', import.meta.url);

/** The id Chromium gives an extension with this public key: SHA-256 of the key, first 32 hex digits as a-p. */
function chromiumId(key: string): string {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...digest].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/** The permission set of each build: the four of the concept, and Chrome's API permission for the side panel. */
const EXPECTED_PERMISSIONS = {
  chrome: ['nativeMessaging', 'activeTab', 'scripting', 'storage', 'sidePanel'],
  firefox: ['nativeMessaging', 'activeTab', 'scripting', 'storage'],
} as const;

describe('manifests', () => {
  for (const target of ['chrome', 'firefox'] as const) {
    it(`${target}: exactly its permissions, no host access at install, no content scripts, no external messaging`, () => {
      const m = manifest(target, { version: '1.2.3' });
      expect(m.manifest_version).toBe(3);
      expect(m.permissions).toEqual(EXPECTED_PERMISSIONS[target]);
      expect(PERMISSIONS).toEqual(['nativeMessaging', 'activeTab', 'scripting', 'storage']);
      expect(CHROME_PERMISSIONS).toEqual(EXPECTED_PERMISSIONS.chrome);
      // the inline menu's access to websites is optional: asked for only when the user turns the menu on
      expect(m.optional_host_permissions).toEqual(['http://*/*', 'https://*/*']);
      expect(OPTIONAL_HOST_PERMISSIONS).toEqual(INLINE_MENU_ORIGINS);
      for (const key of ['host_permissions', 'optional_permissions', 'content_scripts',
        'externally_connectable', 'web_accessible_resources', 'key']) {
        expect(m, key).not.toHaveProperty(key);
      }
      expect(JSON.stringify(m)).not.toContain('<all_urls>');
      expect(JSON.stringify(m)).not.toMatch(/clipboard/i);
      // the command only opens the popup
      expect(Object.keys(m.commands as object)).toEqual(['_execute_action']);
      expect((m.content_security_policy as { extension_pages: string }).extension_pages)
        .toMatch(/script-src 'self';/);
    });
  }

  for (const target of ['chrome', 'firefox'] as const) {
    it(`${target}: translated texts (default English) add no permission and change no security setting`, () => {
      const m = manifest(target, { version: '1.2.3' });
      expect(m.default_locale).toBe('en');
      expect(existsSync(new URL('static/_locales/en/messages.json', root))).toBe(true);
      expect(existsSync(new URL('static/_locales/de/messages.json', root))).toBe(true);
      expect((m.commands as { _execute_action: { description: string } })._execute_action.description)
        .toBe('__MSG_commandOpen__');
      expect(m.permissions).toEqual(EXPECTED_PERMISSIONS[target]);
      expect((m.content_security_policy as { extension_pages: string }).extension_pages).toBe("default-src 'none'; "
        + "script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; "
        + "frame-ancestors 'none'");
    });
  }

  for (const target of ['chrome', 'firefox'] as const) {
    it(`${target}: the options page opens in a tab and adds no permission`, () => {
      const m = manifest(target, { version: '1.2.3' });
      expect(m.options_ui).toEqual({ page: 'options.html', open_in_tab: true });
      expect(m).not.toHaveProperty('options_page');
      expect(m.permissions).toEqual(EXPECTED_PERMISSIONS[target]);
    });
  }

  for (const target of ['chrome', 'firefox'] as const) {
    it(`${target}: opening a login frame of another site in a new tab adds no permission (tabs.create needs none)`,
      () => {
        const m = manifest(target, { version: '1.2.3' });
        expect(m.permissions).toEqual(EXPECTED_PERMISSIONS[target]);
        for (const permission of ['tabs', 'webNavigation', 'webRequest']) {
          expect(m.permissions as string[]).not.toContain(permission);
        }
        expect(m).not.toHaveProperty('host_permissions');
        expect(m).not.toHaveProperty('optional_permissions');
      });
  }

  it('chrome: the side panel shows panel.html and adds only the sidePanel API permission, no host access', () => {
    const m = manifest('chrome', { version: '1.2.3' });
    expect(m.side_panel).toEqual({ default_path: 'panel.html' });
    expect(m).not.toHaveProperty('sidebar_action');
    // the toolbar button still opens the popup (whose click grants activeTab); the panel is opened from there
    expect((m.action as { default_popup: string }).default_popup).toBe('popup.html');
    expect(m.minimum_chrome_version).toBe('116');
    const added = (m.permissions as string[]).filter((p) => !PERMISSIONS.includes(p));
    expect(added).toEqual(['sidePanel']);
    expect(m).not.toHaveProperty('host_permissions');
    expect(m.optional_host_permissions).toEqual(['http://*/*', 'https://*/*']);
    expect(existsSync(new URL('static/panel.html', root))).toBe(true);
  });

  it('firefox: the sidebar shows panel.html, closed at install, with no permission at all', () => {
    const m = manifest('firefox', { version: '1.2.3' });
    expect(m.sidebar_action).toEqual({ default_panel: 'panel.html', default_title: '__MSG_extName__',
      default_icon: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' }, open_at_install: false });
    expect(m).not.toHaveProperty('side_panel');
    expect(m.permissions).toEqual(PERMISSIONS);
    expect(m).not.toHaveProperty('host_permissions');
    expect(m.optional_host_permissions).toEqual(['http://*/*', 'https://*/*']);
  });

  it('the side panel is the popup page: the same script and styles, marked as the panel', () => {
    const popup = readFileSync(new URL('static/popup.html', root), 'utf8');
    const panel = readFileSync(new URL('static/panel.html', root), 'utf8');
    expect(panel).toBe(popup.replace('<html lang="en">', '<html lang="en" data-ui="panel">'));
    expect(panel).toContain('<script src="popup.js" defer></script>');
  });

  it('the registered content script stays within the optional host permissions: top frame, document_idle', () => {
    expect(INLINE_SCRIPT).toEqual({ id: 'hatchlock-inline-menu', matches: ['http://*/*', 'https://*/*'],
      js: ['inline.js'], runAt: 'document_idle', allFrames: false });
    for (const match of INLINE_SCRIPT.matches) {
      expect(OPTIONAL_HOST_PERMISSIONS).toContain(match);
    }
  });

  it('chrome: a service worker; the development key gives the documented id', () => {
    const key = devKey(root);
    const m = manifest('chrome', { version: '1.0.0', key });
    expect(m.background).toEqual({ service_worker: 'background.js' });
    expect(m.key).toBe(key);
    expect(chromiumId(key)).toBe('mhcopiloajlhhfohjljlihddjfkhhnij');
  });

  it('the development key is a public key only', () => {
    const der = Buffer.from(devKey(root), 'base64');
    // SubjectPublicKeyInfo of rsaEncryption: SEQUENCE { SEQUENCE { OID 1.2.840.113549.1.1.1 … } BIT STRING }
    expect(der.subarray(0, 4).toString('hex')).toBe('30820122');
    expect(der.includes(Buffer.from('2a864886f70d010101', 'hex'))).toBe(true);
    expect(der.length).toBe(294);
  });

  it('firefox: background scripts and a fixed GUID add-on id, no data collection', () => {
    const m = manifest('firefox', { version: '1.0.0' });
    expect(m.background).toEqual({ scripts: ['background.js'] });
    expect(GECKO_ID).toMatch(/^\{[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\}$/);
    expect(m.browser_specific_settings).toEqual({ gecko: { id: GECKO_ID, strict_min_version: '140.0',
      data_collection_permissions: { required: ['none'] } } });
  });
});
