// @vitest-environment jsdom
/**
 * Copy username, Copy password and Copy code, end to end: the popup, the background's controller and a fake
 * Hatchlock behind the real bridge. The app copies; the password and the code never come into the popup, so they are
 * never in its rendered HTML. The copied code's countdown changes in place every second and is announced only when
 * the copy happens and when the code expires.
 */
import { fireEvent, screen, waitFor } from '@testing-library/dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { Controller, type Injector } from '../src/background/controller';
import { Bridge } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import { ACTION_DELAY_MS, Popup } from '../src/popup/app';
import type { Request, Response } from '../src/shared/messages';
import { FakeHatchlock } from './fake-hatchlock';

const A = '0123456789abcdef';
const PASSWORD = 'pässword-Ω-7';
const CODE = '482913';

const injector: Injector = {
  probe: async (tabId) => ({ origin: 'https://example.com', target: { tabId, frameId: 0, documentId: 'doc-1' } }),
  fill: async () => ({ ok: true, username: true, password: true, code: true }),
};

let app: FakeHatchlock;
let now: number;
let timers: { at: number; fn: () => void }[];
let sent: Request[];

/** Runs the timers that are due once the clock moved by `ms`. */
function advance(ms: number): void {
  now += ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
    if (due === undefined) {
      return;
    }
    timers.splice(timers.indexOf(due), 1);
    due.fn();
  }
}

async function openPopup(): Promise<void> {
  app = new FakeHatchlock();
  app.addInstance(A, 'UNLOCKED', [{ title: 'Example', username: 'ann', password: PASSWORD, host: 'example.com',
    matchedHost: 'example.com', match: 'exact', totp: CODE }]);
  const store = memoryPairingStore();
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
  const bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
  const controller = new Controller(bridge, { get: async () => ({ active: true, url: 'https://example.com/login' }) },
    injector, 'Chrome');
  now = 1000;
  timers = [];
  sent = [];
  document.body.innerHTML = '<main id="app"></main>';
  const popup = new Popup({ root: document.getElementById('app')!, tabId: 3, close: () => undefined,
    openSettings: () => undefined,
    guard: { delayMs: ACTION_DELAY_MS, now: () => now, focused: () => true,
      later: (fn, ms) => timers.push({ at: now + ms, fn }), watchFocus: () => undefined, watchInput: () => undefined },
    send: async (request): Promise<Response> => {
      sent.push(request);
      // as runtime.sendMessage: a structured copy of the request and the response, nothing shared
      return JSON.parse(JSON.stringify(await controller.handle(JSON.parse(JSON.stringify(request)) as Request))) as
        Response;
    } });
  await popup.start();
  await screen.findByText('Example');
  advance(ACTION_DELAY_MS);
}

function html(): string {
  return document.documentElement.outerHTML;
}

beforeEach(async () => {
  await openPopup();
});

describe('copy through the app', () => {
  it('offers Copy username, Copy password and Copy code for a login with a code, each described by the login', () => {
    for (const name of ['Copy username', 'Copy password', 'Copy code']) {
      const b = screen.getByRole('button', { name });
      expect(b.getAttribute('aria-describedby')).toMatch(/^entry-1-title entry-1-user$/);
    }
  });

  it('the app copies the password: it is on the app\'s clipboard and never in the popup\'s HTML', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await screen.findByText('Password copied — cleared in 20 s.');
    expect(app.copied).toEqual([PASSWORD]);
    expect(sent.at(-1)).toEqual({ type: 'copy', instance: A, ref: expect.any(String), what: 'password', confirmed: false });
    expect(html()).not.toContain(PASSWORD);
    expect(html()).not.toContain('pässword');
    expect(app.requests.some((r) => r.type === 'secret')).toBe(false);
  });

  it('the app copies the code: the popup shows how long it is valid, never the code', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await screen.findByText('Code copied — cleared in 20 s.');
    expect(app.copied).toEqual([CODE]);
    expect(screen.getByText('The copied code is valid for 17 s more.')).toBeTruthy();
    expect(html()).not.toContain(CODE);
    expect(app.requests.some((r) => r.type === 'secret')).toBe(false);
  });

  it('the app copies the username', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Copy username' }));
    await screen.findByText('Username copied — cleared in 20 s.');
    expect(app.copied).toEqual(['ann']);
  });

  it('a protected login answers REPROMPT and offers Open Hatchlock; nothing is copied', async () => {
    app.instances.get(A)!.secretError = 'REPROMPT';
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await screen.findByText(/This login is protected/);
    expect(screen.getByRole('button', { name: 'Open Hatchlock' })).toBeTruthy();
    expect(app.copied).toEqual([]);
  });

  it('a used up budget answers CONFIRM_IN_APP as for a fill', async () => {
    app.instances.get(A)!.secretError = 'CONFIRM_IN_APP';
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await screen.findByText('Confirm this in the Hatchlock app, then click again.');
    expect(app.copied).toEqual([]);
    expect(document.querySelector('[data-countdown]')).toBeNull();
  });
});

describe('the copied code\'s countdown', () => {
  async function copyCode(): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await screen.findByText('Code copied — cleared in 20 s.');
    return document.querySelector<HTMLElement>('[data-countdown]')!;
  }

  it('counts down in place every second, outside every live region', async () => {
    const countdown = await copyCode();
    expect(countdown.closest('[role=status], [role=alert], [aria-live]')).toBeNull();
    advance(1000);
    expect(countdown.textContent).toBe('The copied code is valid for 16 s more.');
    expect(document.querySelector('[data-countdown]')).toBe(countdown); // updated, not rendered again
    advance(5000);
    expect(countdown.textContent).toBe('The copied code is valid for 11 s more.');
  });

  it('is announced politely with the copy, then not every second, then once when the code expires', async () => {
    await copyCode();
    const status = screen.getByRole('status');
    await waitFor(() => expect(status.textContent).toBe(
      'Code copied — cleared in 20 s. The copied code is valid for 17 s more.'));
    const said: string[] = [];
    new MutationObserver(() => said.push(status.textContent ?? '')).observe(status,
      { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 16; i++) {
      advance(1000);
    }
    await Promise.resolve();
    expect(said).toEqual([]);
    advance(1000);
    await waitFor(() => expect(status.textContent).toBe(
      'The copied code has expired. Copy it again for the current one.'));
    expect(document.querySelector('[data-countdown]')!.textContent)
      .toBe('The copied code has expired. Copy it again for the current one.');
    const ticks = timers.length;
    advance(5000);
    expect(timers.length).toBeLessThanOrEqual(ticks); // no tick after the end
  });

  it('ends with the next click', async () => {
    await copyCode();
    advance(ACTION_DELAY_MS); // every render restarts the action guard
    fireEvent.click(screen.getByRole('button', { name: 'Copy username' }));
    await screen.findByText('Username copied — cleared in 20 s.');
    expect(document.querySelector('[data-countdown]')).toBeNull();
    advance(20_000);
    expect(screen.getByRole('status').textContent).not.toContain('expired');
  });

  it('keeps the copy buttons usable while it runs (the ticks do not restart the action guard)', async () => {
    await copyCode();
    advance(ACTION_DELAY_MS);
    advance(1000);
    expect(screen.getByRole('button', { name: 'Copy password' }).getAttribute('aria-disabled')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await screen.findByText('Password copied — cleared in 20 s.');
  });
});
