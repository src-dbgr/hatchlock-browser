import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_MS, INLINE_SCRIPT, InlineOpener, InlineRegistration, MAX_WINDOWS, OPEN_MAX_PER_MINUTE, PERSIST_EVERY_MS,
  OPEN_MAX_PER_TAB_PER_MINUTE, WINDOW_HEIGHT, WINDOW_IDLE_MS, WINDOW_OFFSET_TOP, WINDOW_WIDTH, isFromInlineScript,
  type ContentScripts, type InlineApis, type InlineTab, type SessionArea, type WindowCreate } from '../src/background/inline';
import { listen, perUi, type MessageRuntime, type Sender } from '../src/background/wiring';
import type { InlineOpenAnswer, Request, Response } from '../src/shared/messages';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings';

const ID = 'mhcopiloajlhhfohjljlihddjfkhhnij';
const POPUP = `chrome-extension://${ID}/popup.html`;
const TOKEN = 'AAAAAAAAAAAAAAAAAAAAAA';
const PAGE = 'https://example.com/login?next=/';
const ON: Settings = { ...DEFAULT_SETTINGS, inlineMenu: true };

/** The content script in the top frame of tab 7 (window 2). */
const fromPage: Sender = { id: ID, url: PAGE, origin: 'https://example.com', frameId: 0, tab: { id: 7, windowId: 2 } };

// ------------------------------------------------------------------ registration

describe('registration of the content script', () => {
  function scripting(initial: string[] = []) {
    const ids = new Set(initial);
    const calls: string[] = [];
    const api: ContentScripts = {
      getRegisteredContentScripts: async (filter) => [...ids].filter((id) => filter.ids.includes(id)).map((id) => ({ id })),
      registerContentScripts: async (scripts) => {
        for (const s of scripts) {
          calls.push(`register ${JSON.stringify(s)}`);
          ids.add(s.id);
        }
      },
      unregisterContentScripts: async (filter) => {
        calls.push(`unregister ${filter.ids.join(',')}`);
        for (const id of filter.ids) ids.delete(id);
      },
    };
    return { api, ids, calls };
  }

  it('registers the script (top frame, document_idle, http and https) when the menu is on and permitted', async () => {
    const s = scripting();
    const local: Record<string, unknown> = {};
    const r = new InlineRegistration(s.api, { contains: async () => true }, async () => ON,
      { set: async (items) => void Object.assign(local, items) });
    expect(await r.sync()).toBe(true);
    expect(local).toEqual({ inlineMenuActive: true });
    expect(s.calls).toEqual([`register ${JSON.stringify({ id: 'hatchlock-inline-menu',
      matches: ['http://*/*', 'https://*/*'], js: ['inline.js'], runAt: 'document_idle', allFrames: false })}`]);
    // nothing twice
    expect(await r.sync()).toBe(true);
    expect(s.calls).toHaveLength(1);
  });

  it('registers nothing by default (the setting is off) and nothing without the permission', async () => {
    for (const [settings, permitted] of [[DEFAULT_SETTINGS, true], [ON, false]] as const) {
      const s = scripting();
      const r = new InlineRegistration(s.api, { contains: async () => permitted }, async () => settings);
      expect(await r.sync()).toBe(false);
      expect(s.calls).toEqual([]);
    }
  });

  it('unregisters when the menu is turned off or the permission is removed, and tells the open pages', async () => {
    let settings = ON;
    let permitted = true;
    const s = scripting();
    const local: Record<string, unknown> = {};
    const r = new InlineRegistration(s.api, { contains: async () => permitted }, async () => settings,
      { set: async (items) => void Object.assign(local, items) });
    await r.sync();
    permitted = false; // permissions.onRemoved
    expect(await r.sync()).toBe(false);
    expect(s.ids.size).toBe(0);
    expect(local).toEqual({ inlineMenuActive: false });
    permitted = true;
    await r.sync();
    settings = DEFAULT_SETTINGS; // storage.onChanged
    await r.sync();
    expect(s.calls.map((c) => c.split(' ')[0])).toEqual(['register', 'unregister', 'register', 'unregister']);
  });

  it('a failing permission query counts as no permission; a failing API leaves it unregistered', async () => {
    const s = scripting([INLINE_SCRIPT.id]);
    const r = new InlineRegistration(s.api, { contains: () => Promise.reject(new Error('x')) }, async () => ON);
    expect(await r.sync()).toBe(false);
    expect(s.ids.size).toBe(0);
    const broken = new InlineRegistration({ ...s.api, registerContentScripts: () => Promise.reject(new Error('x')) },
      { contains: async () => true }, async () => ON);
    expect(await broken.sync()).toBe(false);
  });

  it('runs one sync at a time', async () => {
    const s = scripting();
    let permitted = true;
    const r = new InlineRegistration(s.api, { contains: async () => permitted }, async () => ON);
    const first = r.sync();
    permitted = false;
    const second = r.sync();
    await Promise.all([first, second]);
    expect(s.ids.size).toBe(0);
  });
});

// ------------------------------------------------------------------ the open request

interface Harness {
  session: Record<string, unknown>;
  apis: InlineApis;
  opener: InlineOpener;
  created: WindowCreate[];
  removed: number[];
  popups: { windowId: number }[];
  clock: { now: number };
  tab: InlineTab;
  settings: Settings;
  permitted: boolean;
  createFails: number;
}

function sessionArea(items: Record<string, unknown>): SessionArea {
  return {
    get: async (key) => (key in items ? { [key]: structuredClone(items[key]) } : {}),
    set: async (next) => void Object.assign(items, structuredClone(next)),
  };
}

function harness(over: Partial<Pick<InlineApis, 'openPopup'>> = {}, session: Record<string, unknown> = {}): Harness {
  const h: Harness = {
    session, created: [], removed: [], popups: [], clock: { now: 1_000_000 },
    tab: { id: 7, windowId: 2, active: true, url: 'https://example.com/login' },
    settings: ON, permitted: true, createFails: 0,
  } as unknown as Harness;
  let nextWindow = 50;
  h.apis = {
    runtimeId: ID,
    popupUrl: POPUP,
    tabs: { get: async (tabId) => {
      if (tabId !== h.tab.id) throw new Error('no tab');
      return h.tab;
    } },
    windows: {
      get: async (windowId) => (windowId === 2 ? { id: 2, left: 100, top: 50, width: 1200, height: 900 }
        : Promise.reject(new Error('no window'))),
      create: async (options) => {
        h.created.push(options);
        if (h.createFails > 0) {
          h.createFails -= 1;
          throw new Error('bounds');
        }
        const id = nextWindow++;
        return { id, tabs: [{ id: id * 10 }] };
      },
      remove: async (windowId) => {
        h.removed.push(windowId);
      },
    },
    permissions: { contains: async () => h.permitted },
    settings: async () => h.settings,
    now: () => h.clock.now,
    token: () => TOKEN,
    session: sessionArea(session),
    ...('openPopup' in over ? { openPopup: over.openPopup } : {}),
  };
  h.opener = new InlineOpener(h.apis);
  return h;
}

const request = { type: 'inline-open' as const };

describe('the content script\'s sender', () => {
  it('is our extension, the top frame of a tab, a http(s) document whose reported origin matches', () => {
    expect(isFromInlineScript(fromPage, ID)).toBe(true);
    expect(isFromInlineScript({ ...fromPage, origin: undefined }, ID)).toBe(true); // Firefox reports no origin
  });

  const refused: [string, Sender][] = [
    ['another extension', { ...fromPage, id: 'abcdefghijklmnopabcdefghijklmnop' }],
    ['a frame', { ...fromPage, frameId: 3 }],
    ['no frame id', { ...fromPage, frameId: undefined }],
    ['no tab (the toolbar popup)', { ...fromPage, tab: undefined }],
    ['a tab without id', { ...fromPage, tab: { windowId: 2 } }],
    ['a sandboxed document (opaque origin)', { ...fromPage, origin: 'null' }],
    ['a document of another origin than its URL', { ...fromPage, origin: 'https://evil.example' }],
    ['an extension page in a tab (the extension window)', { id: ID, url: `${POPUP}?tab=7&t=${TOKEN}`, frameId: 0,
      tab: { id: 500, windowId: 50 } }],
    ['a non-http page', { ...fromPage, url: 'file:///tmp/login.html', origin: undefined }],
  ];
  for (const [name, sender] of refused) {
    it(`refuses ${name}`, async () => {
      expect(isFromInlineScript(sender, ID)).toBe(false);
      const h = harness({ openPopup: vi.fn(async () => undefined) });
      expect(await h.opener.open(sender, request)).toEqual({ opened: null });
      expect(h.created).toEqual([]);
    });
  }
});

describe('opening the extension\'s UI', () => {
  it('opens the toolbar popup of the tab\'s window where the browser allows it', async () => {
    const openPopup = vi.fn(async () => undefined);
    const h = harness({ openPopup });
    expect(await h.opener.open(fromPage, request)).toEqual({ opened: 'popup' });
    expect(openPopup).toHaveBeenCalledWith({ windowId: 2 });
    expect(h.created).toEqual([]);
  });

  it('else opens a small extension window for exactly that tab, placed by the background over the browser window',
    async () => {
      const h = harness({ openPopup: vi.fn(() => Promise.reject(new Error('needs a user action'))) });
      expect(await h.opener.open(fromPage, request)).toEqual({ opened: 'window' });
      expect(h.created).toEqual([{ url: `${POPUP}?tab=7&t=${TOKEN}`, type: 'popup', width: WINDOW_WIDTH,
        height: WINDOW_HEIGHT, focused: true, left: 100 + (1200 - WINDOW_WIDTH) / 2, top: 50 + WINDOW_OFFSET_TOP }]);
    });

  it('the browser window cannot be read: the window wherever the browser puts it', async () => {
    const h = harness();
    h.tab = { ...h.tab, windowId: 3 };
    expect(await h.opener.open(fromPage, request)).toEqual({ opened: 'window' });
    expect(h.created[0]).not.toHaveProperty('left');
  });

  it('a position the browser refuses: the window anywhere', async () => {
    const h = harness();
    h.createFails = 1;
    expect(await h.opener.open(fromPage, request)).toEqual({ opened: 'window' });
    expect(h.created[1]).not.toHaveProperty('left');
  });

  it('refuses when the menu is not in effect (off, or no permission)', async () => {
    for (const [settings, permitted] of [[DEFAULT_SETTINGS, true], [ON, false]] as const) {
      const h = harness();
      h.settings = settings;
      h.permitted = permitted;
      expect(await h.opener.open(fromPage, request)).toEqual({ opened: null });
      expect(h.created).toEqual([]);
    }
  });

  it('refuses when the tab now shows another origin, is not active, or is gone', async () => {
    for (const tab of [{ id: 7, windowId: 2, active: true, url: 'https://evil.example/' },
      { id: 7, windowId: 2, active: false, url: 'https://example.com/' },
      { id: 8, windowId: 2, active: true, url: 'https://example.com/' },
      { id: 7, windowId: 2, active: true, url: 'http://example.com/' }]) {
      const h = harness();
      h.tab = tab;
      expect(await h.opener.open(fromPage, request)).toEqual({ opened: null });
      expect(h.created).toEqual([]);
    }
  });

  it('is rate limited per tab: one a second, a few a minute', async () => {
    const h = harness({ openPopup: vi.fn(async () => undefined) });
    expect((await h.opener.open(fromPage, request)).opened).toBe('popup');
    h.clock.now += 500;
    expect((await h.opener.open(fromPage, request)).opened).toBeNull();
    let opened = 1;
    for (let i = 0; i < 20; i++) {
      h.clock.now += 1000;
      if ((await h.opener.open(fromPage, request)).opened !== null) opened++;
    }
    expect(opened).toBe(OPEN_MAX_PER_TAB_PER_MINUTE);
    h.clock.now += 60_000;
    expect((await h.opener.open(fromPage, request)).opened).toBe('popup');
  });

  it('and overall, across tabs', async () => {
    const h = harness({ openPopup: vi.fn(async () => undefined) });
    let opened = 0;
    for (let i = 0; i < 30; i++) {
      const id = 100 + i;
      h.tab = { id, windowId: 2, active: true, url: 'https://example.com/' };
      if ((await h.opener.open({ ...fromPage, tab: { id, windowId: 2 } }, request)).opened !== null) opened++;
      h.clock.now += 100;
    }
    expect(opened).toBe(OPEN_MAX_PER_MINUTE);
  });

  it('a new window for the same tab replaces its window; windows of other tabs stay', async () => {
    const h = harness();
    let n = 0;
    (h.apis as { token: () => string }).token = () => `CCCCCCCCCCCCCCCCCCCCC${n++}`;
    await h.opener.open(fromPage, request); // tab 7: window 50
    h.tab = { id: 8, windowId: 2, active: true, url: 'https://example.com/' };
    await h.opener.open({ ...fromPage, tab: { id: 8, windowId: 2 } }, request); // tab 8: window 51
    await Promise.resolve();
    expect(h.removed).toEqual([]);
    h.clock.now += 2000;
    h.tab = { id: 7, windowId: 2, active: true, url: 'https://example.com/' };
    await h.opener.open(fromPage, request); // tab 7 again: window 52 replaces 50
    await Promise.resolve();
    expect(h.removed).toEqual([50]);
    expect(h.opener.windowKeys().size).toBe(2);
  });

  it(`at most ${MAX_WINDOWS} windows: the oldest is closed`, async () => {
    const h = harness();
    let n = 0;
    (h.apis as { token: () => string }).token = () => `CCCCCCCCCCCCCCCCCCCCC${n++}`;
    for (let i = 0; i <= MAX_WINDOWS; i++) {
      h.tab = { id: 20 + i, windowId: 2, active: true, url: 'https://example.com/' };
      await h.opener.open({ ...fromPage, tab: { id: 20 + i, windowId: 2 } }, request);
    }
    await Promise.resolve();
    expect(h.removed).toEqual([50]);
    expect(h.opener.windowKeys().size).toBe(MAX_WINDOWS);
  });
});

// ------------------------------------------------------------------ the window's gate

describe('the extension window\'s gate', () => {
  const windowSender = (over: Partial<Sender> = {}): Sender => ({ id: ID, url: `${POPUP}?tab=7&t=${TOKEN}`,
    frameId: 0, tab: { id: 500, windowId: 50 }, ...over });
  const view = (tabId = 7): Request => ({ type: 'view', tabId });

  async function opened(): Promise<Harness> {
    const h = harness();
    expect((await h.opener.open(fromPage, request)).opened).toBe('window');
    return h;
  }

  it('admits the window it opened, for the target tab, and its other requests', async () => {
    const h = await opened();
    expect(h.opener.mayBeWindow(windowSender())).toBe(true);
    expect(await h.opener.admit(windowSender(), view())).toBe(`window:${TOKEN}`);
    expect(await h.opener.admit(windowSender(), { type: 'fill', instance: 'a', ref: 'r', confirmed: false }))
      .toBe(`window:${TOKEN}`);
  });

  const refused: [string, Sender, Request?][] = [
    ['a view of another tab', windowSender(), { type: 'view', tabId: 8 }],
    ['another token', windowSender({ url: `${POPUP}?tab=7&t=BBBBBBBBBBBBBBBBBBBBBB` })],
    ['another tab in the URL', windowSender({ url: `${POPUP}?tab=8&t=${TOKEN}` })],
    ['extra parameters', windowSender({ url: `${POPUP}?tab=7&t=${TOKEN}&x=1` })],
    ['a fragment', windowSender({ url: `${POPUP}?tab=7&t=${TOKEN}#x` })],
    ['the page in another tab (opened by hand)', windowSender({ tab: { id: 501, windowId: 50 } })],
    ['the page in another window', windowSender({ tab: { id: 500, windowId: 51 } })],
    ['a frame', windowSender({ frameId: 1 })],
    ['another extension', windowSender({ id: 'abcdefghijklmnopabcdefghijklmnop' })],
    ['a web page with the same query', windowSender({ url: `https://example.com/popup.html?tab=7&t=${TOKEN}` })],
  ];
  for (const [name, sender, req] of refused) {
    it(`refuses ${name}`, async () => {
      const h = await opened();
      expect(await h.opener.admit(sender, req ?? view())).toBeNull();
    });
  }

  it('refuses everything before any window was opened, and after it was closed', async () => {
    const h = harness();
    expect(await h.opener.admit(windowSender(), view())).toBeNull();
    await h.opener.open(fromPage, request);
    expect(await h.opener.admit(windowSender(), view())).not.toBeNull();
    await h.opener.windowClosed(50);
    expect(await h.opener.admit(windowSender(), view())).toBeNull();
  });

  it('the window must claim it in time, and then expires when idle', async () => {
    const late = await opened();
    late.clock.now += CLAIM_MS + 1;
    expect(await late.opener.admit(windowSender(), view())).toBeNull();
    const h = await opened();
    expect(await h.opener.admit(windowSender(), view())).not.toBeNull();
    h.clock.now += WINDOW_IDLE_MS - 1;
    expect(await h.opener.admit(windowSender(), view())).not.toBeNull();
    h.clock.now += WINDOW_IDLE_MS + 1;
    expect(await h.opener.admit(windowSender(), view())).toBeNull();
  });

  it('admits a request that arrives before windows.create answered, once it did', async () => {
    const h = harness();
    let release: (() => void) | undefined;
    const create = h.apis.windows.create;
    (h.apis.windows as { create: InlineApis['windows']['create'] }).create = async (o) => {
      await new Promise<void>((r) => {
        release = r;
      });
      return create(o);
    };
    const opening = h.opener.open(fromPage, request);
    await vi.waitFor(() => expect(release).toBeDefined());
    const admitted = h.opener.admit(windowSender(), view());
    release!();
    expect(await opening).toEqual({ opened: 'window' });
    expect(await admitted).not.toBeNull();
  });

  it('survives a restart of the background through storage.session; not past the window\'s end', async () => {
    const h = await opened();
    expect(await h.opener.admit(windowSender(), view())).not.toBeNull();
    // a new background (the service worker was stopped) with the same storage.session
    const restarted = harness({}, h.session);
    restarted.clock.now = h.clock.now + 1000;
    expect(await restarted.opener.admit(windowSender(), view())).toBe(`window:${TOKEN}`);
    expect(await restarted.opener.admit(windowSender({ tab: { id: 501, windowId: 50 } }), view())).toBeNull();
    await restarted.opener.windowClosed(50);
    const again = harness({}, h.session);
    again.clock.now = restarted.clock.now;
    expect(await again.opener.admit(windowSender(), view())).toBeNull();
  });

  it('writes the extended time through to storage.session, so a restarted background still admits the window',
    async () => {
      const h = await opened();
      expect(await h.opener.admit(windowSender(), view())).not.toBeNull();
      h.clock.now += PERSIST_EVERY_MS + 1;
      expect(await h.opener.admit(windowSender(), view())).not.toBeNull();
      // long after the claim time, within the idle time of the last request
      const restarted = harness({}, h.session);
      restarted.clock.now = h.clock.now + WINDOW_IDLE_MS - 1;
      expect(await restarted.opener.admit(windowSender(), view())).not.toBeNull();
    });

  it('an expectation that expired (also one restored after a restart) is refused, but the window is not closed',
    async () => {
      const h = await opened();
      const restarted = harness({}, h.session);
      restarted.clock.now = h.clock.now + CLAIM_MS + 1;
      expect(await restarted.opener.admit(windowSender(), view())).toBeNull();
      await Promise.resolve();
      expect(restarted.removed).toEqual([]);
      expect(restarted.opener.windowKeys().size).toBe(0);
      h.clock.now += CLAIM_MS + 1;
      expect(await h.opener.admit(windowSender(), view())).toBeNull();
      await Promise.resolve();
      expect(h.removed).toEqual([]);
    });

  it('ignores malformed stored expectations', async () => {
    const h = harness({}, { inlineWindows: [{ token: 'short', targetTabId: 7, windowId: 50, popupTabId: 500,
      expires: 2e6 }, { token: TOKEN, targetTabId: -1, windowId: 50, popupTabId: 500, expires: 2e6 }, 'x'] });
    expect(await h.opener.admit(windowSender(), view())).toBeNull();
    expect(await h.opener.admit(windowSender({ url: `${POPUP}?tab=-1&t=${TOKEN}` }), view())).toBeNull();
  });

  it('the old window\'s page is refused once a new one was opened', async () => {
    const h = await opened();
    h.clock.now += 2000;
    let n = 0;
    (h.apis as { token: () => string }).token = () => `CCCCCCCCCCCCCCCCCCCCC${n++}`;
    await h.opener.open(fromPage, request);
    expect(await h.opener.admit(windowSender(), view())).toBeNull();
  });
});

// ------------------------------------------------------------------ through the listener

describe('the listener with the inline routes', () => {
  function setup() {
    let listener: Parameters<MessageRuntime['onMessage']['addListener']>[0] | undefined;
    const runtime: MessageRuntime = {
      id: ID,
      getURL: (path) => `chrome-extension://${ID}/${path}`,
      onMessage: { addListener: (l) => {
        listener = l;
      } },
    };
    const h = harness({ openPopup: vi.fn(() => Promise.reject(new Error('no'))) });
    const handle = vi.fn(async (r: Request, ui: string): Promise<Response> => (r.type === 'view' && ui !== ''
      ? { view: { kind: 'locked' } } : {}));
    listen(runtime, handle, undefined, {
      isFromPage: (sender) => isFromInlineScript(sender, ID),
      open: (sender, req) => h.opener.open(sender, req),
      mayBeWindow: (sender) => h.opener.mayBeWindow(sender),
      admit: (sender, req) => h.opener.admit(sender, req),
    });
    const deliver = async (message: unknown, sender: Sender): Promise<Response | InlineOpenAnswer | 'none'> => {
      let response: Response | InlineOpenAnswer | 'none' = 'none';
      await new Promise<void>((resolve) => {
        const handled = listener!(message, sender, (r) => {
          response = r;
          resolve();
        });
        if (!handled) resolve();
      });
      return response;
    };
    return { h, handle, deliver };
  }

  it('the content script may only ask to open, and gets only whether something opened', async () => {
    const { h, handle, deliver } = setup();
    expect(await deliver({ type: 'view', tabId: 7 }, fromPage)).toBe('none');
    expect(await deliver({ type: 'fill', instance: 'a', ref: 'r', confirmed: true }, fromPage)).toBe('none');
    expect(await deliver({ type: 'inline-open', anchor: { x: 1, y: 2 } }, fromPage)).toBe('none');
    expect(await deliver({ type: 'inline-open' }, fromPage)).toEqual({ opened: 'window' });
    expect(handle).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(1);
  });

  it('the window it opened gets the popup\'s answers; a forged window gets nothing', async () => {
    const { handle, deliver } = setup();
    await deliver({ type: 'inline-open' }, fromPage);
    const sender: Sender = { id: ID, url: `${POPUP}?tab=7&t=${TOKEN}`, frameId: 0, tab: { id: 500, windowId: 50 } };
    expect(await deliver({ type: 'view', tabId: 7 }, sender)).toEqual({ view: { kind: 'locked' } });
    expect(await deliver({ type: 'view', tabId: 9 }, sender)).toEqual({});
    expect(await deliver({ type: 'view', tabId: 7 }, { ...sender, tab: { id: 501, windowId: 50 } })).toEqual({});
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({ type: 'view', tabId: 7 }, `window:${TOKEN}`);
  });

  it('the toolbar popup is unaffected; a popup URL with a query and no tab is still refused', async () => {
    const { handle, deliver } = setup();
    expect(await deliver({ type: 'view', tabId: 7 }, { id: ID, url: POPUP })).toEqual({ view: { kind: 'locked' } });
    expect(handle).toHaveBeenLastCalledWith({ type: 'view', tabId: 7 }, 'popup');
    expect(await deliver({ type: 'view', tabId: 7 }, { id: ID, url: `${POPUP}?tab=7&t=${TOKEN}` })).toBe('none');
    expect(handle).toHaveBeenCalledTimes(1);
  });
});

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('state per UI (a Fill acts on the tab that UI viewed)', () => {
  it('window A views tab 1, the toolbar popup views tab 2, then A fills: tab 1', async () => {
    let listener: Parameters<MessageRuntime['onMessage']['addListener']>[0] | undefined;
    const runtime: MessageRuntime = { id: ID, getURL: (path) => `chrome-extension://${ID}/${path}`,
      onMessage: { addListener: (l) => {
        listener = l;
      } } };
    // a stand-in for the Controller: remembers the tab of its last view, fills there
    class Ui {
      tab: number | null = null;
      async handle(r: Request): Promise<Response> {
        if (r.type === 'view') {
          this.tab = r.tabId;
          return {};
        }
        return { outcome: { kind: 'failed', code: `TAB_${String(this.tab)}` } };
      }
    }
    const uis = perUi(() => new Ui());
    const h = harness({ openPopup: vi.fn(() => Promise.reject(new Error('no'))) });
    h.tab = { id: 1, windowId: 2, active: true, url: 'https://example.com/' };
    listen(runtime, (r, ui) => uis.get(ui).handle(r), undefined, {
      isFromPage: (sender) => isFromInlineScript(sender, ID),
      open: (sender, req) => h.opener.open(sender, req),
      mayBeWindow: (sender) => h.opener.mayBeWindow(sender),
      admit: (sender, req) => h.opener.admit(sender, req),
    });
    const deliver = (message: unknown, sender: Sender) => new Promise<unknown>((resolve) => {
      if (!listener!(message, sender, resolve)) resolve('none');
    });
    await deliver({ type: 'inline-open' }, { ...fromPage, tab: { id: 1, windowId: 2 } });
    const windowA: Sender = { id: ID, url: `${POPUP}?tab=1&t=${TOKEN}`, frameId: 0, tab: { id: 500, windowId: 50 } };
    const toolbar: Sender = { id: ID, url: POPUP };
    await deliver({ type: 'view', tabId: 1 }, windowA);
    await deliver({ type: 'view', tabId: 2 }, toolbar);
    const fill = { type: 'fill', instance: 'a', ref: 'r', confirmed: false };
    expect(await deliver(fill, windowA)).toEqual({ outcome: { kind: 'failed', code: 'TAB_1' } });
    expect(await deliver(fill, toolbar)).toEqual({ outcome: { kind: 'failed', code: 'TAB_2' } });
    // a closed window's state is dropped
    await h.opener.windowClosed(50);
    uis.prune(h.opener.windowKeys());
    expect(uis.get(`window:${TOKEN}`).tab).toBeNull();
  });
});
