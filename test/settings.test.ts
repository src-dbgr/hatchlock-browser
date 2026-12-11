// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, INLINE_MENU_ORIGINS, SETTINGS_KEY, applyTheme, inlineMenuActive, loadSettings,
  parseSettings, saveSettings, type SettingsArea } from '../src/shared/settings';

function area(initial: Record<string, unknown> = {}): SettingsArea & { items: Record<string, unknown> } {
  const items = { ...initial };
  return {
    items,
    get: async (key) => (key in items ? { [key]: items[key] } : {}),
    set: async (next) => {
      Object.assign(items, next);
    },
  };
}

describe('settings', () => {
  it('defaults: fill logins and codes on, inline menu off, copy after fill off, cards and identities on, auto', () => {
    expect(DEFAULT_SETTINGS).toEqual({ version: 2, fillLogins: true, fillCodes: true, inlineMenu: false,
      copyCodeAfterFill: false, cards: true, identities: true, theme: 'auto' });
    expect(Object.isFrozen(DEFAULT_SETTINGS)).toBe(true);
  });

  it('reads a valid object as it is', () => {
    const stored = { version: 2, fillLogins: false, fillCodes: false, inlineMenu: true, copyCodeAfterFill: true,
      cards: false, identities: false, theme: 'dark' };
    expect(parseSettings(stored)).toEqual(stored);
  });

  for (const value of [undefined, null, 'x', 42, true, [], [1], { version: 3, fillLogins: false },
    { fillLogins: false }, { version: '1', fillLogins: false }]) {
    it(`falls back to the defaults for ${JSON.stringify(value)}`, () => {
      expect(parseSettings(value)).toEqual(DEFAULT_SETTINGS);
    });
  }

  it('falls back per value for wrong types and unknown choices, and drops unknown keys', () => {
    const parsed = parseSettings({ version: 1, fillLogins: 'false', fillCodes: 0, inlineMenu: null,
      copyCodeAfterFill: 'yes', cards: false, theme: 'sepia', secret: 'pw', __proto__: { identities: false } });
    expect(parsed).toEqual({ ...DEFAULT_SETTINGS, cards: false });
    expect(parsed).not.toHaveProperty('secret');
    expect(parseSettings({ version: 1, theme: 'light' }).theme).toBe('light');
    expect(parseSettings({ version: 1, theme: 'LIGHT' }).theme).toBe('auto');
  });

  it('loads from storage.local, the defaults when nothing is stored or reading fails', async () => {
    expect(await loadSettings(area())).toEqual(DEFAULT_SETTINGS);
    expect(await loadSettings(area({ [SETTINGS_KEY]: { version: 1, fillCodes: false } })))
      .toEqual({ ...DEFAULT_SETTINGS, fillCodes: false });
    const broken: SettingsArea = { get: () => Promise.reject(new Error('x')), set: async () => undefined };
    expect(await loadSettings(broken)).toEqual(DEFAULT_SETTINGS);
  });

  it('saves only the known keys and valid values, under one key', async () => {
    const a = area();
    const dirty = { ...DEFAULT_SETTINGS, theme: 'neon', extra: 'x' } as unknown as typeof DEFAULT_SETTINGS;
    expect(await saveSettings(a, dirty)).toEqual(DEFAULT_SETTINGS);
    expect(Object.keys(a.items)).toEqual([SETTINGS_KEY]);
    expect(a.items[SETTINGS_KEY]).toEqual(DEFAULT_SETTINGS);
  });
});

describe('inline menu in effect', () => {
  it('only when it is on and the permission to access websites is granted', async () => {
    const granted = { contains: vi.fn(async () => true) };
    const missing = { contains: vi.fn(async () => false) };
    const broken = { contains: vi.fn(() => Promise.reject(new Error('x'))) };
    const on = { ...DEFAULT_SETTINGS, inlineMenu: true };
    expect(await inlineMenuActive(on, granted)).toBe(true);
    expect(granted.contains).toHaveBeenCalledWith({ origins: ['http://*/*', 'https://*/*'] });
    expect(await inlineMenuActive(on, missing)).toBe(false);
    expect(await inlineMenuActive(on, broken)).toBe(false);
    expect(await inlineMenuActive(DEFAULT_SETTINGS, granted)).toBe(false);
    expect(INLINE_MENU_ORIGINS).toEqual(['http://*/*', 'https://*/*']);
  });

  it('an existing user who never chose keeps it off (no new permission is asked for by an update)', () => {
    expect(parseSettings({ version: 1, fillLogins: true }).inlineMenu).toBe(false);
    // version 1 stored the old default "on" whenever anything was saved: that is migrated to off, the rest kept
    expect(parseSettings({ version: 1, inlineMenu: true, fillCodes: false, theme: 'dark' })).toEqual({
      ...DEFAULT_SETTINGS, fillCodes: false, theme: 'dark' });
    expect(parseSettings({ version: 2, inlineMenu: true }).inlineMenu).toBe(true);
  });
});

describe('theme', () => {
  it('sets data-theme for dark and light and removes it for automatic', () => {
    applyTheme(document, 'dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    applyTheme(document, 'light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    applyTheme(document, 'auto');
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });
});
