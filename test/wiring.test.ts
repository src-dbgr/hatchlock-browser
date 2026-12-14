import { describe, expect, it, vi } from 'vitest';
import { MAX_PANELS, injector, isFromPanel, isFromPopup, listen, parsePanelMessage, perUi, type MessageRuntime,
  type Scripting, type Sender } from '../src/background/wiring';
import type { InlineOpenAnswer, Request, Response } from '../src/shared/messages';

const ID = 'mhcopiloajlhhfohjljlihddjfkhhnij';
const POPUP = `chrome-extension://${ID}/popup.html`;
const OPTIONS = `chrome-extension://${ID}/options.html`;
const PANEL = `chrome-extension://${ID}/panel.html`;
const TOKEN = 'AbCdEfGhIjKlMnOpQrSt_-';
const OTHER = 'zzzzzzzzzzzzzzzzzzzzzz';

/** A mocked runtime: `deliver` plays the browser handing a message to the background's listener. */
function runtime() {
  let listener: Parameters<MessageRuntime['onMessage']['addListener']>[0] | undefined;
  const mock: MessageRuntime = {
    id: ID,
    getURL: (path) => `chrome-extension://${ID}/${path}`,
    onMessage: { addListener: (l) => {
      listener = l;
    } },
  };
  const deliver = async (message: unknown, sender: Sender): Promise<{ handled: boolean;
    response?: Response | InlineOpenAnswer }> => {
    let response: Response | InlineOpenAnswer | undefined;
    await new Promise<void>((resolve) => {
      const handled = listener!(message, sender, (r) => {
        response = r;
        resolve();
      });
      if (!handled) resolve();
    });
    return response === undefined ? { handled: false } : { handled: true, response };
  };
  return { mock, deliver };
}

describe('the sender gate (L6)', () => {
  it('answers the extension\'s own popup', async () => {
    const { mock, deliver } = runtime();
    const handle = vi.fn(async (): Promise<Response> => ({ view: { kind: 'locked' } }));
    listen(mock, handle);
    expect(await deliver({ type: 'view', tabId: 1 }, { id: ID, url: POPUP })).toEqual({ handled: true,
      response: { view: { kind: 'locked' } } });
    expect(handle).toHaveBeenCalledWith({ type: 'view', tabId: 1 }, 'popup');
  });

  const refused: [string, Sender][] = [
    ['a tab (a content script in a page)', { id: ID, url: POPUP, tab: { id: 3 } }],
    ['another extension', { id: 'abcdefghijklmnopabcdefghijklmnop', url: POPUP }],
    ['a sender without an id', { url: POPUP }],
    ['another page of the extension', { id: ID, url: `chrome-extension://${ID}/other.html` }],
    ['the popup with a query', { id: ID, url: `${POPUP}?x` }],
    ['a web page', { id: ID, url: 'https://example.com/' }],
    ['no url', { id: ID }],
  ];
  for (const [name, sender] of refused) {
    it(`ignores ${name}`, async () => {
      const { mock, deliver } = runtime();
      const handle = vi.fn(async (): Promise<Response> => ({}));
      listen(mock, handle);
      expect(await deliver({ type: 'view', tabId: 1 }, sender)).toEqual({ handled: false });
      expect(handle).not.toHaveBeenCalled();
      expect(isFromPopup(sender, ID, POPUP)).toBe(false);
    });
  }

  it('ignores a request of an unknown shape, even from the popup', async () => {
    const { mock, deliver } = runtime();
    const handle = vi.fn(async (): Promise<Response> => ({}));
    listen(mock, handle);
    expect(await deliver({ type: 'secret', ref: 'x' }, { id: ID, url: POPUP })).toEqual({ handled: false });
    expect(handle).not.toHaveBeenCalled();
  });

  it('runs requests one at a time', async () => {
    const { mock, deliver } = runtime();
    const order: string[] = [];
    listen(mock, async (request) => {
      order.push(`start ${request.type}`);
      await new Promise((r) => setTimeout(r, request.type === 'view' ? 20 : 0));
      order.push(`end ${request.type}`);
      return {};
    });
    await Promise.all([deliver({ type: 'view', tabId: 1 }, { id: ID, url: POPUP }),
      deliver({ type: 'start' }, { id: ID, url: POPUP })]);
    expect(order).toEqual(['start view', 'end view', 'start start', 'end start']);
  });
});

describe('the options page', () => {
  it('may send Disconnect only, also from its tab', async () => {
    const { mock, deliver } = runtime();
    const handle = vi.fn(async (): Promise<Response> => ({ outcome: { kind: 'done', what: 'disconnected' } }));
    listen(mock, handle);
    for (const sender of [{ id: ID, url: OPTIONS }, { id: ID, url: OPTIONS, tab: { id: 4 } }]) {
      expect(await deliver({ type: 'disconnect' }, sender)).toEqual({ handled: true,
        response: { outcome: { kind: 'done', what: 'disconnected' } } });
    }
    expect(handle).toHaveBeenCalledTimes(2);
  });

  const others: unknown[] = [{ type: 'view', tabId: 1 }, { type: 'fill', instance: 'a', ref: 'r', confirmed: true },
    { type: 'fill-code', instance: 'a', ref: 'r' }, { type: 'copy', instance: 'a', ref: 'r', what: 'password', confirmed: false },
    { type: 'pair-begin' }, { type: 'pair-confirm', code: '123456' }, { type: 'start' }, { type: 'open-app' },
    { type: 'forget' }];
  for (const message of others) {
    it(`gets no answer to ${(message as { type: string }).type}`, async () => {
      const { mock, deliver } = runtime();
      const handle = vi.fn(async (): Promise<Response> => ({}));
      listen(mock, handle);
      expect(await deliver(message, { id: ID, url: OPTIONS })).toEqual({ handled: false });
      expect(handle).not.toHaveBeenCalled();
    });
  }

  it('is recognised by the extension id and the exact URL only', async () => {
    const { mock, deliver } = runtime();
    const handle = vi.fn(async (): Promise<Response> => ({}));
    listen(mock, handle);
    for (const sender of [{ id: 'abcdefghijklmnopabcdefghijklmnop', url: OPTIONS }, { id: ID, url: `${OPTIONS}#x` },
      { url: OPTIONS }]) {
      expect(await deliver({ type: 'disconnect' }, sender)).toEqual({ handled: false });
    }
    expect(handle).not.toHaveBeenCalled();
  });
});

describe('the side panel', () => {
  it('sends the popup\'s requests under its own token: each panel has its own UI, apart from the popup', async () => {
    const { mock, deliver } = runtime();
    const handle = vi.fn<(request: Request, ui: string, windowId?: number) => Promise<Response>>(async () => ({ view: { kind: 'locked' } }));
    listen(mock, handle);
    for (const request of [{ type: 'view', tabId: 5 }, { type: 'fill', instance: '0123456789abcdef', ref: 'r',
      confirmed: false }, { type: 'disconnect' }]) {
      expect(await deliver({ panel: TOKEN, window: 2, request }, { id: ID, url: PANEL })).toEqual({ handled: true,
        response: { view: { kind: 'locked' } } });
    }
    await deliver({ panel: OTHER, window: 5, request: { type: 'view', tabId: 6 } }, { id: ID, url: PANEL });
    expect(handle.mock.calls.map(([request, ui, windowId]) => [request.type, ui, windowId])).toEqual([
      ['view', `panel:${TOKEN}`, 2], ['fill', `panel:${TOKEN}`, 2], ['disconnect', `panel:${TOKEN}`, 2],
      ['view', `panel:${OTHER}`, 5]]);
  });

  const refused: [string, unknown, Sender][] = [
    ['the panel page opened in a tab', { panel: TOKEN, window: 2, request: { type: 'view', tabId: 1 } },
      { id: ID, url: PANEL, tab: { id: 3 } }],
    ['another extension', { panel: TOKEN, window: 2, request: { type: 'view', tabId: 1 } },
      { id: 'abcdefghijklmnopabcdefghijklmnop', url: PANEL }],
    ['the panel with a query', { panel: TOKEN, window: 2, request: { type: 'view', tabId: 1 } }, { id: ID, url: `${PANEL}?x` }],
    ['a bare request without a token', { type: 'view', tabId: 1 }, { id: ID, url: PANEL }],
    ['a short token', { panel: 'abc', window: 2, request: { type: 'view', tabId: 1 } }, { id: ID, url: PANEL }],
    ['no window', { panel: TOKEN, request: { type: 'view', tabId: 1 } }, { id: ID, url: PANEL }],
    ['a window that is no number', { panel: TOKEN, window: '2', request: { type: 'view', tabId: 1 } },
      { id: ID, url: PANEL }],
    ['a token with other characters', { panel: 'AbCdEfGhIjKlMnOpQrSt/+', window: 2, request: { type: 'view', tabId: 1 } },
      { id: ID, url: PANEL }],
    ['a request of an unknown shape', { panel: TOKEN, window: 2, request: { type: 'secret', ref: 'x' } }, { id: ID, url: PANEL }],
    ['the popup sending a panel message', { panel: TOKEN, window: 2, request: { type: 'view', tabId: 1 } }, { id: ID, url: POPUP }],
  ];
  for (const [name, message, sender] of refused) {
    it(`ignores ${name}`, async () => {
      const { mock, deliver } = runtime();
      const handle = vi.fn(async (): Promise<Response> => ({}));
      listen(mock, handle);
      expect(await deliver(message, sender)).toEqual({ handled: false });
      expect(handle).not.toHaveBeenCalled();
    });
  }

  it('is recognised by the extension id, the exact URL and no tab', () => {
    expect(isFromPanel({ id: ID, url: PANEL }, ID, PANEL)).toBe(true);
    expect(isFromPanel({ id: ID, url: PANEL, tab: { id: 1 } }, ID, PANEL)).toBe(false);
    expect(isFromPanel({ id: ID, url: POPUP }, ID, PANEL)).toBe(false);
    expect(parsePanelMessage({ panel: TOKEN, window: 4, request: { type: 'view', tabId: 2 } })).toEqual({
      ui: `panel:${TOKEN}`, windowId: 4, request: { type: 'view', tabId: 2 } });
    expect(parsePanelMessage(null)).toBeNull();
  });

  it('keeps the views of the most recently used panels only; the popup and the windows are not affected', () => {
    let made = 0;
    const uis = perUi(() => ({ n: made++ }));
    const popup = uis.get('popup');
    const window = uis.get('window:1');
    const first = uis.get('panel:p0', 1);
    const second = uis.get('panel:p1', 1);
    expect(uis.get('panel:p0')).toBe(first); // used again: now the most recent
    for (let i = 2; i <= MAX_PANELS; i++) {
      uis.get(`panel:p${i}`, 1);
    }
    // p1 was the least recently used: dropped, a new one is made on its next request; p0 stays
    expect(uis.get('panel:p0')).toBe(first);
    expect(uis.get('panel:p1')).not.toBe(second);
    expect(uis.get('popup')).toBe(popup);
    expect(uis.get('window:1')).toBe(window);
  });

  it('drops the views of the panels of a window that closed', () => {
    let made = 0;
    const uis = perUi(() => ({ n: made++ }));
    const a = uis.get('panel:a', 1);
    const b = uis.get('panel:b', 2);
    const popup = uis.get('popup');
    uis.windowClosed(1);
    expect(uis.get('panel:a', 1)).not.toBe(a);
    expect(uis.get('panel:b', 2)).toBe(b);
    expect(uis.get('popup')).toBe(popup);
  });
});

describe('the injection target (L3)', () => {
  function scripting(documentId: string | undefined): Scripting & { calls: unknown[] } {
    const calls: unknown[] = [];
    return {
      calls,
      executeScript: async (injection) => {
        calls.push(injection.target);
        return [{ frameId: 0, ...(documentId === undefined ? {} : { documentId }), result: injection.args === undefined
          ? 'https://example.com' : { ok: true, username: true, password: true, code: false } }];
      },
    };
  }

  it('chrome: fills exactly the probed document', async () => {
    const s = scripting('doc-9');
    const inject = injector(s, 'chrome');
    const probe = await inject.probe(5);
    expect(probe).toEqual({ origin: 'https://example.com', target: { tabId: 5, frameId: 0, documentId: 'doc-9' } });
    await inject.fill(probe!.target, 'https://example.com', 'login', false, '', '');
    expect(s.calls).toEqual([{ tabId: 5, frameIds: [0] }, { tabId: 5, documentIds: ['doc-9'] }]);
  });

  it('chrome: a probe without a documentId is a page that cannot be filled, never frame 0', async () => {
    const s = scripting(undefined);
    const inject = injector(s, 'chrome');
    expect(await inject.probe(5)).toBeNull();
    await expect(inject.fill({ tabId: 5, frameId: 0 }, 'https://example.com', 'login', true, 'a', 'b')).rejects
      .toThrow();
    expect(s.calls).toEqual([{ tabId: 5, frameIds: [0] }]);
  });

  it('firefox: the tab\'s top frame', async () => {
    const s = scripting(undefined);
    const inject = injector(s, 'firefox');
    const probe = await inject.probe(5);
    expect(probe?.target).toEqual({ tabId: 5, frameId: 0, documentId: undefined });
    await inject.fill(probe!.target, 'https://example.com', 'login', false, '', '');
    expect(s.calls).toEqual([{ tabId: 5, frameIds: [0] }, { tabId: 5, frameIds: [0] }]);
  });
});

describe('the frames (concept 6.6)', () => {
  const probe = (origin: string, top = false) => ({ origin, top, own: true, focused: false, login: true,
    child: !top, address: `${origin}/login` });

  function scripting(results: { frameId: number; documentId?: string; result?: unknown }[]):
    Scripting & { calls: { target: unknown; args?: unknown[] }[] } {
    const calls: { target: unknown; args?: unknown[] }[] = [];
    return {
      calls,
      executeScript: async (injection) => {
        calls.push({ target: injection.target, ...(injection.args === undefined ? {} : { args: injection.args }) });
        return injection.args === undefined ? results
          : [{ frameId: 3, result: { ok: true, username: true, password: true, code: false } }];
      },
    };
  }

  it('probes every frame it may reach, each with the frame id and document id the browser gave', async () => {
    const s = scripting([
      { frameId: 0, documentId: 'doc-top', result: probe('https://shop.example', true) },
      { frameId: 3, documentId: 'doc-idp', result: probe('https://login.idp.example') },
      { frameId: 4, result: probe('https://no-document-id.example') },
      { frameId: 5, documentId: 'doc-5', result: 'https://login.idp.example' },
      { frameId: 6, documentId: 'doc-6', result: { ...probe('https://x.example'), own: 'yes' } },
      { frameId: 8, documentId: 'doc-8', result: { origin: 'https://x.example', top: false, own: true, focused: false,
        login: true } },
      { frameId: -1, documentId: 'doc-7', result: probe('https://x.example') },
    ]);
    const frames = await injector(s, 'chrome').frames!(5);
    expect(s.calls[0]?.target).toEqual({ tabId: 5, allFrames: true });
    expect(frames.map((f) => [f.target, f.origin])).toEqual([
      [{ tabId: 5, frameId: 0, documentId: 'doc-top' }, 'https://shop.example'],
      [{ tabId: 5, frameId: 3, documentId: 'doc-idp' }, 'https://login.idp.example'],
    ]);
  });

  it('takes a frame\'s address only as null or a string of bounded length (else the answer describes no frame)', async () => {
    const s = scripting([
      { frameId: 0, documentId: 'doc-top', result: { ...probe('https://shop.example', true), address: null } },
      { frameId: 3, documentId: 'doc-3', result: { ...probe('https://login.idp.example'), address: 42 } },
      { frameId: 4, documentId: 'doc-4', result: { ...probe('https://login.idp.example'),
        address: `https://login.idp.example/${'a'.repeat(2048)}` } },
      { frameId: 5, documentId: 'doc-5', result: { ...probe('https://login.idp.example'), address: undefined } },
      { frameId: 6, documentId: 'doc-6', result: probe('https://login.idp.example') },
    ]);
    const frames = await injector(s, 'chrome').frames!(5);
    expect(frames.map((f) => [f.target.frameId, f.address])).toEqual([[0, null], [6, 'https://login.idp.example/login']]);
  });

  it('firefox: frames by their frame id', async () => {
    const s = scripting([{ frameId: 3, result: probe('https://login.idp.example') }]);
    const frames = await injector(s, 'firefox').frames!(5);
    expect(frames.map((f) => f.target)).toEqual([{ tabId: 5, frameId: 3, documentId: undefined }]);
  });

  it('tells the fill script whether it must run in a frame or in the top document', async () => {
    const s = scripting([]);
    const chrome = injector(s, 'chrome');
    await chrome.fill({ tabId: 5, frameId: 2, documentId: 'doc-2' }, 'https://shop.example', 'login', true, 'a', 'b');
    await chrome.fill({ tabId: 5, frameId: 0, documentId: 'doc-top' }, 'https://shop.example', 'login', true, 'a', 'b');
    await injector(s, 'firefox').fill({ tabId: 5, frameId: 2 }, 'https://shop.example', 'login', true, 'a', 'b');
    expect(s.calls.map((c) => [c.target, c.args?.[7]])).toEqual([
      [{ tabId: 5, documentIds: ['doc-2'] }, true],
      [{ tabId: 5, documentIds: ['doc-top'] }, false],
      [{ tabId: 5, frameIds: [2] }, true],
    ]);
  });
});
