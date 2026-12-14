// The two manifests (Chrome/Edge and Firefox) from one description. Permissions are exactly the four of the
// concept (7.1): no host permissions at install, no content scripts in the manifest, no externally_connectable, no
// web-accessible resources. The inline menu's access to websites is optional: asked for only when the user turns the
// menu on in the settings, and the content script is registered at run time then (background/inline.ts).
import { readFileSync } from 'node:fs';

/** The Firefox add-on id: a GUID, so nobody can claim a readable id first (README, "Extension ids"). */
export const GECKO_ID = '{886c2afe-c3e4-4e42-aef0-1959e5d81be4}';

/** The public key that fixes the id of the unpacked development build in Chromium browsers. */
export function devKey(root) {
  return readFileSync(new URL('keys/chrome-dev-public-key.txt', root), 'ascii').trim();
}

export const PERMISSIONS = ['nativeMessaging', 'activeTab', 'scripting', 'storage'];

/**
 * Chrome needs the API permission `sidePanel` for the side panel (`side_panel`, `sidePanel.open`). It is no host
 * permission, grants no access to any page and shows no install warning. Firefox's `sidebar_action` needs none.
 */
export const CHROME_PERMISSIONS = [...PERMISSIONS, 'sidePanel'];

/** Asked for only when the user turns on the inline menu (options page); removed again when it is turned off. */
export const OPTIONAL_HOST_PERMISSIONS = ['http://*/*', 'https://*/*'];

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; base-uri 'none'; "
  + "form-action 'none'; frame-ancestors 'none'";

/**
 * @param {'chrome' | 'firefox'} target
 * @param {{ version: string, key?: string }} options key: the development public key (Chrome only, never in a
 *   store build)
 */
export function manifest(target, { version, key }) {
  const icons = { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png',
    128: 'icons/icon-128.png' };
  const common = {
    manifest_version: 3,
    // the texts are in static/_locales (English the default, German); the browser picks its UI language
    name: '__MSG_extName__',
    version,
    description: '__MSG_extDescription__',
    default_locale: 'en',
    icons,
    action: {
      default_title: '__MSG_extName__',
      default_popup: 'popup.html',
      default_icon: { 16: icons[16], 32: icons[32] },
    },
    permissions: [...PERMISSIONS],
    optional_host_permissions: [...OPTIONAL_HOST_PERMISSIONS],
    // the settings page (switches, appearance, shortcut, disconnect); a tab of its own in both browsers
    options_ui: { page: 'options.html', open_in_tab: true },
    // the command only opens the popup; no command fills (concept 7.2)
    commands: {
      _execute_action: {
        suggested_key: { default: 'Alt+Shift+H' },
        description: '__MSG_commandOpen__',
      },
    },
    content_security_policy: { extension_pages: CSP },
  };
  if (target === 'chrome') {
    return {
      ...common,
      ...(key === undefined ? {} : { key }),
      // 116: sidePanel.open (the popup's *Open in side panel*)
      minimum_chrome_version: '116',
      permissions: [...CHROME_PERMISSIONS],
      background: { service_worker: 'background.js' },
      // the popup's UI in a panel that stays open (popup/panel.ts); the toolbar button still opens the popup
      side_panel: { default_path: 'panel.html' },
    };
  }
  if (target === 'firefox') {
    return {
      ...common,
      background: { scripts: ['background.js'] },
      // the popup's UI in the sidebar (popup/panel.ts); closed until the user opens it
      sidebar_action: {
        default_panel: 'panel.html',
        default_title: '__MSG_extName__',
        default_icon: { 16: icons[16], 32: icons[32] },
        open_at_install: false,
      },
      browser_specific_settings: {
        gecko: {
          id: GECKO_ID,
          strict_min_version: '140.0',
          data_collection_permissions: { required: ['none'] },
        },
      },
    };
  }
  throw new Error(`unknown target ${target}`);
}
