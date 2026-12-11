import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GECKO_ID, devKey, manifest } from '../scripts/manifest.mjs';

const root = new URL('../', import.meta.url);

/** The id Chromium gives an extension with this public key: SHA-256 of the key, first 32 hex digits as a-p. */
function chromiumId(key: string): string {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...digest].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

describe('manifests', () => {
  for (const target of ['chrome', 'firefox'] as const) {
    it(`${target}: exactly the four permissions, no host access, no content scripts, no external messaging`, () => {
      const m = manifest(target, { version: '1.2.3' });
      expect(m.manifest_version).toBe(3);
      expect(m.permissions).toEqual(['nativeMessaging', 'activeTab', 'scripting', 'storage']);
      for (const key of ['host_permissions', 'optional_permissions', 'optional_host_permissions', 'content_scripts',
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
    it(`${target}: the options page opens in a tab and adds no permission`, () => {
      const m = manifest(target, { version: '1.2.3' });
      expect(m.options_ui).toEqual({ page: 'options.html', open_in_tab: true });
      expect(m).not.toHaveProperty('options_page');
      expect(m.permissions).toEqual(['nativeMessaging', 'activeTab', 'scripting', 'storage']);
    });
  }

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
