// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OptionsPage, type Command, type OptionsPageOptions } from '../src/options/app';
import type { Request, Response } from '../src/shared/messages';
import { DEFAULT_SETTINGS, SETTINGS_KEY, type SettingsArea } from '../src/shared/settings';

let items: Record<string, unknown>;
let failWrites: boolean;
let requests: Request[];
let answer: (request: Request) => Response;
let commands: Command[];
let granted: boolean;
let grant: boolean;
let permissionCalls: string[];

const permissions = {
  contains: async () => granted,
  request: vi.fn(async (p: { origins: string[] }) => {
    permissionCalls.push(`request ${p.origins.join(' ')}`);
    granted = granted || grant;
    return grant;
  }),
  remove: vi.fn(async (p: { origins: string[] }) => {
    permissionCalls.push(`remove ${p.origins.join(' ')}`);
    granted = false;
    return true;
  }),
};

const area: SettingsArea = {
  get: async (key) => (key in items ? { [key]: items[key] } : {}),
  set: async (next) => {
    if (failWrites) throw new Error('quota');
    Object.assign(items, structuredClone(next));
  },
};

async function open(over: Partial<OptionsPageOptions> = {}): Promise<void> {
  document.documentElement.removeAttribute('data-theme');
  document.body.innerHTML = '<main id="app"></main>';
  const page = new OptionsPage({ root: document.getElementById('app')!, doc: document, area, permissions,
    send: async (request) => {
      requests.push(request);
      return answer(request);
    },
    commands: async () => commands, target: 'chrome', openShortcuts: null, ...over });
  await page.start();
}

function checked(label: string): boolean {
  return screen.getByLabelText<HTMLInputElement>(label).checked;
}

function stored(): unknown {
  return items[SETTINGS_KEY];
}

beforeEach(() => {
  items = {};
  failWrites = false;
  requests = [];
  answer = () => ({});
  commands = [{ name: '_execute_action', shortcut: 'Alt+Shift+H' }];
  granted = false;
  grant = true;
  permissionCalls = [];
});

describe('switches', () => {
  it('shows the defaults when nothing is stored', async () => {
    await open();
    expect(checked('Fill logins')).toBe(true);
    expect(checked('Fill one-time codes')).toBe(true);
    expect(checked('Menu inside the page')).toBe(false);
    expect(checked('Copy the one-time code after filling a login'))
      .toBe(false);
    expect(checked('Cards')).toBe(true);
    expect(checked('Identities')).toBe(true);
    expect(checked('Automatic (follows the system)')).toBe(true);
    expect(screen.getByText(/not in this version yet/)).toBeTruthy();
  });

  it('lists Copy the one-time code after filling a login with the fills (it works now), not under Coming later', async () => {
    await open();
    const copy = screen.getByLabelText('Copy the one-time code after filling a login');
    expect(copy.closest('fieldset')?.querySelector('legend')?.textContent).toBe('Filling');
    expect(screen.getByLabelText('Cards').closest('fieldset')?.querySelector('legend')?.textContent)
      .toBe('Coming later');
  });

  it('shows what is stored, and the defaults for malformed values', async () => {
    items[SETTINGS_KEY] = { version: 1, fillLogins: false, fillCodes: 'no', theme: 'sepia' };
    await open();
    expect(checked('Fill logins')).toBe(false);
    expect(checked('Fill one-time codes')).toBe(true);
    expect(checked('Automatic (follows the system)')).toBe(true);
  });

  it('saves each change as the whole validated object', async () => {
    await open();
    fireEvent.click(screen.getByLabelText('Fill logins'));
    await screen.findByText('Saved.');
    expect(stored()).toEqual({ ...DEFAULT_SETTINGS, fillLogins: false });
    fireEvent.click(screen.getByLabelText('Copy the one-time code after filling a login'));
    fireEvent.click(screen.getByLabelText('Cards'));
    await waitFor(() => expect(stored()).toEqual({ ...DEFAULT_SETTINGS, fillLogins: false, copyCodeAfterFill: true,
      cards: false }));
    expect(Object.keys(items)).toEqual([SETTINGS_KEY]);
  });

  it('says when saving fails and shows what is stored', async () => {
    await open();
    failWrites = true;
    fireEvent.click(screen.getByLabelText('Fill one-time codes'));
    await screen.findByText('The settings could not be saved.');
    expect(checked('Fill one-time codes')).toBe(true);
    expect(stored()).toBeUndefined();
  });

  it('describes every switch for assistive technology', async () => {
    await open();
    for (const input of document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
      const hint = document.getElementById(input.getAttribute('aria-describedby')!);
      expect(hint?.textContent).not.toBe('');
    }
  });
});

describe('the menu inside the page', () => {
  const ORIGINS = 'http://*/* https://*/*';

  it('is off by default, with no permission asked for, and explains what turning it on asks for', async () => {
    await open();
    expect(checked('Menu inside the page')).toBe(false);
    expect(permissionCalls).toEqual([]);
    const hint = document.getElementById(screen.getByLabelText('Menu inside the page').getAttribute('aria-describedby')!
      .split(' ')[0]!);
    expect(hint?.textContent).toMatch(/permission to access the websites/);
    expect(hint?.textContent).toMatch(/never fills/);
  });

  it('turning it on asks for the permission in the click, then saves it', async () => {
    await open();
    fireEvent.click(screen.getByLabelText('Menu inside the page'));
    // asked synchronously, in the click's own task (browsers require a user action)
    expect(permissionCalls).toEqual([`request ${ORIGINS}`]);
    await screen.findByText('Saved.');
    expect(stored()).toEqual({ ...DEFAULT_SETTINGS, inlineMenu: true });
    expect(checked('Menu inside the page')).toBe(true);
  });

  it('a refused permission leaves it off and says why', async () => {
    grant = false;
    await open();
    fireEvent.click(screen.getByLabelText('Menu inside the page'));
    await screen.findByText(/did not grant the permission/);
    expect(checked('Menu inside the page')).toBe(false);
    expect(stored()).toBeUndefined();
  });

  it('turning it off saves that and gives the permission back', async () => {
    items[SETTINGS_KEY] = { version: 2, inlineMenu: true };
    granted = true;
    await open();
    expect(checked('Menu inside the page')).toBe(true);
    fireEvent.click(screen.getByLabelText('Menu inside the page'));
    await waitFor(() => expect(permissionCalls).toEqual([`remove ${ORIGINS}`]));
    expect(stored()).toEqual({ ...DEFAULT_SETTINGS, inlineMenu: false });
    expect(checked('Menu inside the page')).toBe(false);
  });

  it('a stored "on" from version 1 (the old default, never a choice) becomes off, without any explanation', async () => {
    items[SETTINGS_KEY] = { version: 1, inlineMenu: true, fillCodes: false };
    await open();
    expect(checked('Menu inside the page')).toBe(false);
    expect(checked('Fill one-time codes')).toBe(false);
    expect(screen.queryByText(/no longer has the permission/)).toBeNull();
  });

  it('on, but the permission was removed in the browser: shown off, with the explanation', async () => {
    items[SETTINGS_KEY] = { version: 2, inlineMenu: true };
    granted = false;
    await open();
    expect(checked('Menu inside the page')).toBe(false);
    expect(screen.getByText(/no longer has the permission/)).toBeTruthy();
    expect(screen.getByLabelText('Menu inside the page').getAttribute('aria-describedby')).toMatch(/inline-problem/);
  });

  it('follows a permission change made while the page is open', async () => {
    items[SETTINGS_KEY] = { version: 2, inlineMenu: true };
    granted = true;
    const page = new OptionsPage({ root: (document.body.innerHTML = '<main id="app"></main>',
      document.getElementById('app')!), doc: document, area, permissions, send: async () => ({}),
      commands: async () => commands, target: 'chrome', openShortcuts: null });
    await page.start();
    expect(checked('Menu inside the page')).toBe(true);
    granted = false;
    await page.permissionsChanged();
    expect(checked('Menu inside the page')).toBe(false);
    expect(screen.getByText(/no longer has the permission/)).toBeTruthy();
  });
});

describe('appearance', () => {
  it('applies the stored theme on load', async () => {
    items[SETTINGS_KEY] = { version: 1, theme: 'dark' };
    await open();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(checked('Dark')).toBe(true);
  });

  it('switches between dark, light and automatic, and saves the choice', async () => {
    await open();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    fireEvent.click(screen.getByLabelText('Light'));
    await waitFor(() => expect(document.documentElement.getAttribute('data-theme')).toBe('light'));
    expect(stored()).toEqual({ ...DEFAULT_SETTINGS, theme: 'light' });
    fireEvent.click(screen.getByLabelText('Dark'));
    await waitFor(() => expect(document.documentElement.getAttribute('data-theme')).toBe('dark'));
    fireEvent.click(screen.getByLabelText('Automatic (follows the system)'));
    await waitFor(() => expect(document.documentElement.hasAttribute('data-theme')).toBe(false));
    expect(stored()).toEqual(DEFAULT_SETTINGS);
  });
});

describe('keyboard shortcut', () => {
  it('shows the current shortcut and how to change it in Chrome', async () => {
    await open();
    const section = screen.getByRole('region', { name: 'Keyboard shortcut' });
    expect(within(section).getByText('Alt+Shift+H').tagName).toBe('KBD');
    expect(within(section).getByText(/chrome:\/\/extensions\/shortcuts/)).toBeTruthy();
    expect(within(section).queryByRole('button')).toBeNull();
  });

  it('says when no shortcut is set, and explains the way in Firefox', async () => {
    commands = [{ name: '_execute_action', shortcut: '' }];
    await open({ target: 'firefox' });
    expect(screen.getByText('Open Hatchlock: no shortcut set.')).toBeTruthy();
    expect(screen.getByText(/Manage Extension Shortcuts/)).toBeTruthy();
  });

  it('opens the browser\'s shortcut settings where it can, and explains when the browser refuses', async () => {
    const openShortcuts = vi.fn(() => Promise.reject(new Error('forbidden')));
    await open({ openShortcuts });
    fireEvent.click(screen.getByRole('button', { name: 'Change shortcut' }));
    expect(openShortcuts).toHaveBeenCalledTimes(1);
    await screen.findByText(/did not open its shortcut settings/);
  });

  it('survives a browser that does not report its commands', async () => {
    await open({ commands: () => Promise.reject(new Error('x')) });
    expect(screen.getByText('The browser did not report the shortcut.')).toBeTruthy();
  });
});

describe('disconnect', () => {
  it('asks first, then sends only disconnect to the background', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
    expect(requests).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(requests).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
    answer = () => ({ outcome: { kind: 'done', what: 'disconnected' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByText('This browser is disconnected from Hatchlock.');
    expect(requests).toEqual([{ type: 'disconnect' }]);
  });

  it('says when the app could not be told', async () => {
    await open();
    answer = () => ({ outcome: { kind: 'disconnected-locally' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByText(/Hatchlock could not be told/);
  });

  it('says when the background cannot be reached', async () => {
    await open({ send: () => Promise.reject(new Error('x')) });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByText(/could not reach its background/);
  });
});

it('writes no markup from anything it shows', async () => {
  commands = [{ name: '_execute_action', shortcut: '<img src=x onerror=alert(1)>' }];
  await open();
  expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
  expect(document.querySelector('img')).toBeNull();
});
