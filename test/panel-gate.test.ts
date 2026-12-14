import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabInfo } from '../src/background/controller';
import { HANDOFF_MS, PanelGate, route, type PanelController } from '../src/background/panel';
import type { Request, Response } from '../src/shared/messages';

const PAGE = { origin: 'https://example.com', scheme: 'https', host: 'example.com', port: 443 };

let tab: TabInfo;
let hosts: boolean;
let now: number;
let hostAsks: string[];
let gate: PanelGate;

function controller(shown: { tabId: number; origin: string } | null = null) {
  return {
    handle: vi.fn<(request: Request) => Promise<Response>>(async () => ({ view: { kind: 'locked' } })),
    shown: () => shown,
    forgetView: vi.fn(),
  } satisfies PanelController;
}

beforeEach(() => {
  tab = { active: true, url: 'https://example.com/login' };
  hosts = false;
  now = 1000;
  hostAsks = [];
  gate = new PanelGate({
    tabs: { get: async () => tab },
    hostAccess: async (origin) => {
      hostAsks.push(origin);
      return hosts;
    },
    now: () => now,
  });
});

describe('the side panel\'s gate', () => {
  it('under host permissions: asks first, nothing reaches the controller (no probe, no lookup)', async () => {
    hosts = true;
    const c = controller();
    expect(await route({ type: 'view', tabId: 7 }, 'panel:x', c, gate)).toEqual({ view: { kind: 'ask', page: PAGE } });
    expect(c.handle).not.toHaveBeenCalled();
    expect(c.forgetView).toHaveBeenCalled();
    expect(hostAsks).toEqual(['https://example.com']);
  });

  it('the user\'s click (show) builds the view', async () => {
    hosts = true;
    const c = controller();
    await route({ type: 'view', tabId: 7, show: 'https://example.com' }, 'panel:x', c, gate);
    expect(c.handle).toHaveBeenCalledWith({ type: 'view', tabId: 7, show: 'https://example.com' },
      'https://example.com');
    expect(hostAsks).toEqual([]);
  });

  it('without host permissions the page is readable only under a user action\'s grant: built at once', async () => {
    const c = controller();
    expect(await route({ type: 'view', tabId: 7 }, 'panel:x', c, gate)).toEqual({ view: { kind: 'locked' } });
    expect(c.handle).toHaveBeenCalled();
  });

  it('a page it cannot read (no grant, a browser page, not the active tab) goes on to the controller', async () => {
    hosts = true;
    for (const t of [{ active: true }, { active: true, url: 'chrome://settings' },
      { active: false, url: 'https://example.com/' }]) {
      tab = t;
      const c = controller();
      await route({ type: 'view', tabId: 7 }, 'panel:x', c, gate);
      expect(c.handle).toHaveBeenCalled();
    }
    expect(hostAsks).toEqual([]);
  });

  it('a host permission that cannot be checked counts as granted: asks first', async () => {
    gate = new PanelGate({ tabs: { get: async () => tab }, hostAccess: async () => {
      throw new Error('no');
    }, now: () => now });
    expect(await gate.decide(7)).toEqual({ ask: { kind: 'ask', page: PAGE } });
  });

  it('the popup\'s hand-off: its page once, same tab and origin, within the time', async () => {
    hosts = true;
    const popup = controller({ tabId: 7, origin: 'https://example.com' });
    expect(await route({ type: 'panel-handoff' }, 'popup', popup, gate)).toEqual({});
    const c = controller();
    await route({ type: 'view', tabId: 7 }, 'panel:x', c, gate);
    expect(c.handle).toHaveBeenCalledTimes(1);
    // used once: the next load of the page asks again
    expect(await gate.decide(7)).toEqual({ ask: { kind: 'ask', page: PAGE } });

    await route({ type: 'panel-handoff' }, 'popup', popup, gate);
    expect(await gate.decide(8)).toEqual({ ask: { kind: 'ask', page: PAGE } }); // another tab
    await route({ type: 'panel-handoff' }, 'popup', popup, gate);
    tab = { active: true, url: 'https://other.example/' };
    expect(await gate.decide(7)).toHaveProperty('ask'); // another origin
    tab = { active: true, url: 'https://example.com/' };
    await route({ type: 'panel-handoff' }, 'popup', popup, gate);
    now += HANDOFF_MS + 1;
    expect(await gate.decide(7)).toEqual({ ask: { kind: 'ask', page: PAGE } }); // too late
  });

  it('a hand-off only from the toolbar popup, and only of a page it showed', async () => {
    hosts = true;
    for (const ui of ['panel:x', 'window:1', 'options']) {
      await route({ type: 'panel-handoff' }, ui, controller({ tabId: 7, origin: 'https://example.com' }), gate);
      expect(await gate.decide(7)).toHaveProperty('ask');
    }
    await route({ type: 'panel-handoff' }, 'popup', controller(null), gate);
    expect(await gate.decide(7)).toHaveProperty('ask');
  });

  it('the popup and the inline menu\'s windows never go through the gate', async () => {
    hosts = true;
    for (const ui of ['popup', 'window:1']) {
      const c = controller();
      await route({ type: 'view', tabId: 7 }, ui, c, gate);
      expect(c.handle).toHaveBeenCalled();
    }
    expect(hostAsks).toEqual([]);
  });

  it('other requests of a panel go to its controller as they are', async () => {
    hosts = true;
    const c = controller();
    await route({ type: 'fill', instance: '0123456789abcdef', ref: 'r', confirmed: false }, 'panel:x', c, gate);
    expect(c.handle).toHaveBeenCalled();
  });
});
