import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_MS, INLINE_SCRIPT, InlineOpener, InlineRegistration, OPEN_MAX_PER_MINUTE, WINDOW_HEIGHT,
  WINDOW_IDLE_MS, WINDOW_WIDTH, isFromInlineScript, type ContentScripts, type InlineApis, type InlineTab,
  type WindowCreate } from '../src/background/inline';
import { listen, type MessageRuntime, type Sender } from '../src/background/wiring';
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
    const r = new InlineRegistration(s.api, { contains: async () => true }, async () => ON);
    expect(await r.sync()).toBe(true);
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

  it('unregisters when the menu is turned off or the permission is removed', async () => {
    let settings = ON;
    let permitted = true;
    const s = scripting();
    const r = new InlineRegistration(s.api, { contains: async () => permitted }, async () => settings);
    await r.sync();
    permitted = false; // permissions.onRemoved
    expect(await r.sync()).toBe(false);
    expect(s.ids.size).toBe(0);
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

function harness(over: Partial<Pick<InlineApis, 'openPopup'>> = {}): Harness {
  const h: Harness = {
    created: [], removed: [], popups: [], clock: { now: 1_000_000 },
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
    ...('openPopup' in over ? { openPopup: over.openPopup } : {}),
  };
  h.opener = new InlineOpener(h.apis);
  return h;
}

const request = { type: 'inline-open' as const, anchor: { x: 300, y: 400 } };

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

  it('else opens a small extension window for exactly that tab, near the field', async () => {
    const h = harness({ openPopup: vi.fn(() => Promise.reject(new Error('needs a user action'))) });
    expect(await h.opener.open(fromPage, request)).toEqual({ opened: 'window' });
    expect(h.created).toEqual([{ url: `${POPUP}?tab=7&t=${TOKEN}`, type: 'popup', width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT, focused: true, left: 300, top: 400 }]);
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

  it('is rate limited: one a second, ten a minute', async () => {
    const h = harness({ openPopup: vi.fn(async () => undefined) });
    expect((await h.opener.open(fromPage, request)).opened).toBe('popup');
    h.clock.now += 500;
    expect((await h.opener.open(fromPage, request)).opened).toBeNull();
    let opened = 1;
    for (let i = 0; i < 20; i++) {
      h.clock.now += 1000;
      if ((await h.opener.open(fromPage, request)).opened !== null) opened++;
    }
    expect(opened).toBe(OPEN_MAX_PER_MINUTE);
    h.clock.now += 60_000;
    expect((await h.opener.open(fromPage, request)).opened).toBe('popup');
  });

  it('a second window replaces the first', async () => {
    const h = harness();
    await h.opener.open(fromPage, request);
    h.clock.now += 2000;
    await h.opener.open(fromPage, request);
    await Promise.resolve();
    expect(h.removed).toEqual([50]);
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
    expect(await h.opener.admit(windowSender(), view())).toBe(true);
    expect(await h.opener.admit(windowSender(), { type: 'fill', instance: 'a', ref: 'r', confirmed: false }))
      .toBe(true);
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
      expect(await h.opener.admit(sender, req ?? view())).toBe(false);
    });
  }

  it('refuses everything before any window was opened, and after it was closed', async () => {
    const h = harness();
    expect(await h.opener.admit(windowSender(), view())).toBe(false);
    await h.opener.open(fromPage, request);
    expect(await h.opener.admit(windowSender(), view())).toBe(true);
    h.opener.windowClosed(50);
    await Promise.resolve();
    expect(await h.opener.admit(windowSender(), view())).toBe(false);
  });

  it('the window must claim it in time, and then expires when idle', async () => {
    const late = await opened();
    late.clock.now += CLAIM_MS + 1;
    expect(await late.opener.admit(windowSender(), view())).toBe(false);
    const h = await opened();
    expect(await h.opener.admit(windowSender(), view())).toBe(true);
    h.clock.now += WINDOW_IDLE_MS - 1;
    expect(await h.opener.admit(windowSender(), view())).toBe(true);
    h.clock.now += WINDOW_IDLE_MS + 1;
    expect(await h.opener.admit(windowSender(), view())).toBe(false);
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
    expect(await admitted).toBe(true);
  });

  it('the old window\'s page is refused once a new one was opened', async () => {
    const h = await opened();
    h.clock.now += 2000;
    let n = 0;
    (h.apis as { token: () => string }).token = () => `CCCCCCCCCCCCCCCCCCCCC${n++}`;
    await h.opener.open(fromPage, request);
    expect(await h.opener.admit(windowSender(), view())).toBe(false);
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
    const handle = vi.fn(async (r: Request): Promise<Response> => (r.type === 'view' ? { view: { kind: 'locked' } }
      : {}));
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
    expect(await deliver({ type: 'inline-open', anchor: { x: 1, y: 2 }, extra: 1 }, fromPage)).toBe('none');
    expect(await deliver({ type: 'inline-open', anchor: null }, fromPage)).toEqual({ opened: 'window' });
    expect(handle).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(1);
  });

  it('the window it opened gets the popup\'s answers; a forged window gets nothing', async () => {
    const { handle, deliver } = setup();
    await deliver({ type: 'inline-open', anchor: null }, fromPage);
    const sender: Sender = { id: ID, url: `${POPUP}?tab=7&t=${TOKEN}`, frameId: 0, tab: { id: 500, windowId: 50 } };
    expect(await deliver({ type: 'view', tabId: 7 }, sender)).toEqual({ view: { kind: 'locked' } });
    expect(await deliver({ type: 'view', tabId: 9 }, sender)).toEqual({});
    expect(await deliver({ type: 'view', tabId: 7 }, { ...sender, tab: { id: 501, windowId: 50 } })).toEqual({});
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({ type: 'view', tabId: 7 });
  });

  it('the toolbar popup is unaffected; a popup URL with a query and no tab is still refused', async () => {
    const { handle, deliver } = setup();
    expect(await deliver({ type: 'view', tabId: 7 }, { id: ID, url: POPUP })).toEqual({ view: { kind: 'locked' } });
    expect(await deliver({ type: 'view', tabId: 7 }, { id: ID, url: `${POPUP}?tab=7&t=${TOKEN}` })).toBe('none');
    expect(handle).toHaveBeenCalledTimes(1);
  });
});

beforeEach(() => {
  vi.restoreAllMocks();
});
