// @vitest-environment jsdom
import { fireEvent, screen } from '@testing-library/dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Popup } from '../src/popup/app';
import { panelOpener, panelToken, watchActiveTab, type TabEvents } from '../src/popup/panel';
import type { CandidateView, Request, Response, View } from '../src/shared/messages';

const A = '0123456789abcdef';

function page(host: string) {
  return { origin: `https://${host}`, scheme: 'https' as const, host, port: 443 };
}

function candidate(ref: string, title: string): CandidateView {
  return { instance: A, ref, title, username: 'ann', matchedHost: 'example.com', match: 'exact', reprompt: false,
    hasTotp: false, health: [] };
}

function ready(host: string, candidates: CandidateView[]): View {
  return { kind: 'ready', page: page(host), pageProblem: null, vaults: [{ instance: A, vault: 'Personal', candidates,
    truncated: false, lookalike: null }], locked: 0, noAccess: 0, lookupProblem: null };
}

const NO_GRANT: View = { kind: 'ready', page: null, pageProblem: 'no-grant', vaults: [], locked: 0, noAccess: 0,
  lookupProblem: null };

let requests: Request[];
let answer: (request: Request) => Promise<Response>;
let close: ReturnType<typeof vi.fn<() => void>>;

function make(over: { panel?: boolean; openPanel?: () => void } = {}): Popup {
  document.body.innerHTML = '<main id="app"></main>';
  return new Popup({ root: document.getElementById('app')!, tabId: 3, close, openSettings: () => undefined,
    guard: { delayMs: 0, now: () => 0, focused: () => true, later: () => undefined, watchFocus: () => undefined,
      watchInput: () => undefined },
    send: (request) => {
      requests.push(request);
      return answer(request);
    },
    panel: true, ...over });
}

beforeEach(() => {
  requests = [];
  answer = async () => ({});
  close = vi.fn<() => void>();
});

describe('the side panel\'s UI (the popup in panel mode)', () => {
  it('without a grant for the page: says how to grant it, and Check again asks once more', async () => {
    answer = async () => ({ view: NO_GRANT });
    const panel = make();
    await panel.start();
    expect(screen.getByText(/Click the Hatchlock button in the toolbar on this page/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Fill/ })).toBeNull();
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByText('Example');
    expect(requests).toEqual([{ type: 'view', tabId: 3 }, { type: 'view', tabId: 3 }]);
  });

  it('the toolbar popup says the page is not supported for the same answer, without the panel\'s hint', async () => {
    answer = async () => ({ view: NO_GRANT });
    await make({ panel: false }).start();
    expect(screen.getByText('Hatchlock fills only on http and https pages.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('getting the focus back asks again only while it had no grant', async () => {
    answer = async () => ({ view: NO_GRANT });
    const panel = make();
    await panel.start();
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    await panel.refocused();
    expect(screen.getByText('Example')).toBeTruthy();
    await panel.refocused();
    expect(requests).toHaveLength(2);
  });

  it('a tab switch drops the earlier tab\'s logins at once and shows the new tab\'s', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const panel = make();
    await panel.start();
    let release!: () => void;
    answer = (request) => new Promise((resolve) => {
      release = () => resolve({ view: request.type === 'view' && request.tabId === 9
        ? ready('other.example', [candidate('r2', 'Other')]) : { kind: 'locked' } });
    });
    const shown = panel.show(9);
    // while the new view is on its way, nothing of the earlier tab can be clicked
    expect(screen.queryByText('Example')).toBeNull();
    expect(screen.queryByRole('button', { name: /Fill/ })).toBeNull();
    release();
    await shown;
    expect(screen.getByText('Other')).toBeTruthy();
    expect(requests.at(-1)).toEqual({ type: 'view', tabId: 9 });
  });

  it('an answer for a tab it no longer shows is dropped (tab switch races)', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const panel = make();
    await panel.start();
    const pending: ((response: Response) => void)[] = [];
    answer = () => new Promise((resolve) => {
      pending.push(resolve);
    });
    const toFirst = panel.show(8);
    const toSecond = panel.show(9);
    // the second tab's view answers first, the first tab's late: the late one must not replace it
    pending[1]!({ view: ready('second.example', [candidate('r3', 'Second')]) });
    await toSecond;
    pending[0]!({ view: ready('first.example', [candidate('r2', 'First')]) });
    await toFirst;
    expect(screen.getByText('Second')).toBeTruthy();
    expect(screen.queryByText('First')).toBeNull();
  });

  it('a page that starts loading clears the view without asking (show(null))', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const panel = make();
    await panel.start();
    await panel.show(null);
    expect(screen.queryByText('Example')).toBeNull();
    expect(requests).toHaveLength(1);
  });

  it('stays open after a fill and says so; the toolbar popup closes', async () => {
    answer = async (request) => (request.type === 'view' ? { view: ready('example.com', [candidate('r1', 'Example')]) }
      : { outcome: { kind: 'done', what: 'filled' } });
    await make().start();
    fireEvent.click(screen.getByRole('button', { name: /^Fill/ }));
    await screen.findByText('Login filled.');
    expect(close).not.toHaveBeenCalled();
    expect(requests.at(-1)).toEqual({ type: 'fill', instance: A, ref: 'r1', confirmed: false });
  });

  it('a fill\'s answer that arrives after a tab switch shows nothing for the new tab', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const panel = make();
    await panel.start();
    let release!: () => void;
    answer = async (request) => {
      if (request.type === 'fill') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { outcome: { kind: 'failed', code: 'PAGE_CHANGED' } };
      }
      return { view: ready('other.example', [candidate('r2', 'Other')]) };
    };
    fireEvent.click(screen.getByRole('button', { name: /^Fill/ }));
    await panel.show(9);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText('Other')).toBeTruthy();
    expect(screen.queryByText(/page changed/i)).toBeNull();
  });

  it('offers a login frame of another site in a new tab; the new tab then shown gets no word of it', async () => {
    const shop: View = { ...ready('shop.example', []), frameRefused: { reason: 'other-site', origin: 'https://login.idp.example',
      openable: true } } as View;
    answer = async () => ({ view: shop });
    const panel = make();
    await panel.start();
    let release!: () => void;
    answer = async (request) => {
      if (request.type === 'open-frame-tab') {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { outcome: { kind: 'done', what: 'tab-opened' } };
      }
      return { view: ready('login.idp.example', [candidate('r2', 'IdP')]) };
    };
    fireEvent.click(screen.getByRole('button', { name: 'Open login.idp.example in a new tab' }));
    expect(requests.at(-1)).toEqual({ type: 'open-frame-tab' });
    await panel.show(9); // the browser activates the new tab: the panel follows it
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText('IdP')).toBeTruthy();
    expect(screen.queryByText(/previous page/)).toBeNull();
  });

  it('asks first where the background says so: only the click asks for the page, and keeps asking for it', async () => {
    answer = async (request) => ({ view: request.type === 'view' && request.show === 'https://example.com'
      ? ready('example.com', [candidate('r1', 'Example')]) : { kind: 'ask', page: page('example.com') } });
    const panel = make();
    await panel.start();
    expect(screen.getByText(/It looks up logins for example\.com only when you ask/)).toBeTruthy();
    expect(screen.queryByText('Example')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show logins for example.com' }));
    await screen.findByText('Example');
    // a reload of the same page (after a lock, Check again …) does not ask again
    await panel.reload();
    expect(requests).toEqual([{ type: 'view', tabId: 3 }, { type: 'view', tabId: 3, show: 'https://example.com' },
      { type: 'view', tabId: 3, show: 'https://example.com' }]);
    // another tab or page: back to the button
    await panel.show(9);
    expect(requests.at(-1)).toEqual({ type: 'view', tabId: 9 });
    expect(screen.getByRole('button', { name: 'Show logins for example.com' })).toBeTruthy();
    await panel.show(null);
    await panel.show(9);
    expect(requests.at(-1)).toEqual({ type: 'view', tabId: 9 });
  });

  it('a page the background let through is not asked for again on a reload', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const panel = make();
    await panel.start();
    await panel.reload();
    expect(requests).toEqual([{ type: 'view', tabId: 3 }, { type: 'view', tabId: 3, show: 'https://example.com' }]);
  });

  it('a show for a page that changed meanwhile gets ask for the new page: the button again, for that host', async () => {
    answer = async () => ({ view: { kind: 'ask', page: page('example.com') } });
    const panel = make();
    await panel.start();
    // the tab went to other.example between the button and the click: the background answers ask for it
    answer = async () => ({ view: { kind: 'ask', page: page('other.example') } });
    fireEvent.click(screen.getByRole('button', { name: 'Show logins for example.com' }));
    await screen.findByRole('button', { name: 'Show logins for other.example' });
    expect(requests.at(-1)).toEqual({ type: 'view', tabId: 3, show: 'https://example.com' });
    // the approval of example.com is not carried over
    await panel.reload();
    expect(requests.at(-1)).toEqual({ type: 'view', tabId: 3 });
  });

  it('the toolbar popup never sends show', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const popup = make({ panel: false });
    await popup.start();
    await popup.reload();
    expect(requests).toEqual([{ type: 'view', tabId: 3 }, { type: 'view', tabId: 3 }]);
  });

  for (const [name, outcome, text] of [
    ['a fill', { kind: 'done', what: 'filled' }, 'Done on the previous page.'],
    ['a save', { kind: 'done', what: 'created' }, 'Done on the previous page.'],
    ['a copy', { kind: 'copied', what: 'password' }, 'Copied on the previous page — cleared in 20 s.'],
  ] as const) {
    it(`${name} that finishes after a tab switch: a short notice, nothing of the earlier page`, async () => {
      answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
      const panel = make();
      await panel.start();
      let release!: () => void;
      answer = async (request) => {
        if (request.type === 'fill') {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { outcome, view: ready('example.com', [candidate('r1', 'Example')]) };
        }
        return { view: ready('other.example', [candidate('r2', 'Other')]) };
      };
      fireEvent.click(screen.getByRole('button', { name: /^Fill/ }));
      await panel.show(9);
      release();
      await screen.findByText(text);
      expect(screen.getByText('Other')).toBeTruthy();
      expect(screen.queryByText('Example')).toBeNull();
      expect(close).not.toHaveBeenCalled();
    });
  }

  it('a late notice waits for the next view while the panel shows none', async () => {
    answer = async () => ({ view: ready('example.com', [candidate('r1', 'Example')]) });
    const panel = make();
    await panel.start();
    let release!: () => void;
    answer = async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { outcome: { kind: 'done', what: 'filled' } };
    };
    fireEvent.click(screen.getByRole('button', { name: /^Fill/ }));
    await panel.show(null); // the page is loading
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Done on the previous page.')).toBeNull();
    answer = async () => ({ view: ready('example.com', [candidate('r3', 'Again')]) });
    await panel.reload();
    expect(screen.getByText('Done on the previous page.')).toBeTruthy();
  });

  it('after a tab switch the action guard waits again before Fill takes clicks', async () => {
    let now = 0;
    const timers: { at: number; fn: () => void }[] = [];
    answer = async (request) => ({ view: request.type === 'view' && request.tabId === 9
      ? ready('other.example', [candidate('r2', 'Other')]) : ready('example.com', [candidate('r1', 'Example')]) });
    document.body.innerHTML = '<main id="app"></main>';
    const panel = new Popup({ root: document.getElementById('app')!, tabId: 3, close, openSettings: () => undefined,
      guard: { delayMs: 600, now: () => now, focused: () => true,
        later: (fn, ms) => {
          timers.push({ at: now + ms, fn });
        },
        watchFocus: () => undefined, watchInput: () => undefined },
      send: async (request) => {
        requests.push(request);
        return answer(request);
      },
      panel: true });
    const advance = (ms: number) => {
      now += ms;
      for (const timer of timers.splice(0).filter((x) => x.at <= now)) {
        timer.fn();
      }
    };
    await panel.start();
    const fill = () => screen.getByRole('button', { name: /^Fill/ });
    expect(fill().getAttribute('aria-disabled')).toBe('true');
    advance(600);
    expect(fill().getAttribute('aria-disabled')).toBe('false');
    await panel.show(9);
    expect(screen.getByText('Other')).toBeTruthy();
    expect(fill().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(fill());
    expect(requests.filter((r) => r.type === 'fill')).toEqual([]);
    advance(600);
    expect(fill().getAttribute('aria-disabled')).toBe('false');
  });

  it('only the toolbar popup offers Open in side panel', async () => {
    answer = async () => ({ view: { kind: 'locked' } });
    const openPanel = vi.fn();
    await make({ panel: false, openPanel }).start();
    fireEvent.click(screen.getByRole('button', { name: 'Open in side panel' }));
    expect(openPanel).toHaveBeenCalledTimes(1);
    await make({ openPanel }).start();
    expect(screen.queryByRole('button', { name: 'Open in side panel' })).toBeNull();
    await make({ panel: false }).start();
    expect(screen.queryByRole('button', { name: 'Open in side panel' })).toBeNull();
  });
});

function tabEvents() {
  let activated: (info: { tabId: number; windowId: number }) => void = () => undefined;
  let updated: (tabId: number, change: { status?: string }) => void = () => undefined;
  let replaced: (added: number, removed: number) => void = () => undefined;
  const events: TabEvents = {
    onActivated: { addListener: (fn) => {
      activated = fn;
    } },
    onUpdated: { addListener: (fn) => {
      updated = fn;
    } },
    onReplaced: { addListener: (fn) => {
      replaced = fn;
    } },
  };
  return { events, activated: (tabId: number, windowId: number) => activated({ tabId, windowId }),
    updated: (tabId: number, status?: string) => updated(tabId, status === undefined ? {} : { status }),
    replaced: (added: number, removed: number) => replaced(added, removed) };
}

describe('following the active tab of the panel\'s window', () => {
  it('shows the tab that becomes active in its own window, never one of another window', () => {
    const t = tabEvents();
    const show = vi.fn();
    watchActiveTab(t.events, 1, 3, show);
    t.activated(4, 2);
    expect(show).not.toHaveBeenCalled();
    t.activated(5, 1);
    expect(show).toHaveBeenLastCalledWith(5);
  });

  it('clears when the shown tab starts loading, shows it again when it has loaded; other tabs do nothing', () => {
    const t = tabEvents();
    const show = vi.fn();
    watchActiveTab(t.events, 1, 3, show);
    t.updated(4, 'loading');
    t.updated(4, 'complete');
    t.updated(3); // a title or icon change
    expect(show).not.toHaveBeenCalled();
    t.updated(3, 'loading');
    expect(show).toHaveBeenLastCalledWith(null);
    t.updated(3, 'complete');
    expect(show).toHaveBeenLastCalledWith(3);
    // after a switch, the earlier tab's loads no longer count
    t.activated(5, 1);
    show.mockClear();
    t.updated(3, 'complete');
    expect(show).not.toHaveBeenCalled();
  });

  it('follows a prerendered page swapped in as a new tab', () => {
    const t = tabEvents();
    const show = vi.fn();
    watchActiveTab(t.events, 1, 3, show);
    t.replaced(11, 10);
    expect(show).not.toHaveBeenCalled();
    t.replaced(12, 3);
    expect(show).toHaveBeenLastCalledWith(12);
  });
});

describe('opening the side panel from the popup', () => {
  it('chrome: the hand-off first, then sidePanel.open for the popup\'s window at once, then the popup closes',
    async () => {
      const order: string[] = [];
      const open = vi.fn(async () => {
        order.push('open');
      });
      const closed = vi.fn();
      const opener = panelOpener('chrome', { sidePanel: { open } }, 4, () => order.push('handoff'), closed);
      opener!();
      expect(open).toHaveBeenCalledWith({ windowId: 4 });
      expect(order).toEqual(['handoff', 'open']);
      await Promise.resolve();
      expect(closed).toHaveBeenCalled();
    });

  it('firefox: sidebarAction.open, called at once', () => {
    const open = vi.fn(async () => undefined);
    panelOpener('firefox', { sidebarAction: { open } }, undefined, () => undefined, () => undefined)!();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('nothing to offer without the API (or without the popup\'s window in Chrome)', () => {
    const none = () => undefined;
    expect(panelOpener('chrome', {}, 4, none, none)).toBeUndefined();
    expect(panelOpener('chrome', { sidePanel: { open: async () => undefined } }, undefined, none, none))
      .toBeUndefined();
    expect(panelOpener('firefox', {}, 4, none, none)).toBeUndefined();
  });

  it('the popup stays open if the browser refuses', async () => {
    const closed = vi.fn();
    panelOpener('chrome', { sidePanel: { open: async () => {
      throw new Error('no user gesture');
    } } }, 4, () => undefined, closed)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(closed).not.toHaveBeenCalled();
  });
});

describe('the panel\'s token', () => {
  it('is 16 random bytes in base64url, as the background accepts', () => {
    const token = panelToken(crypto);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(panelToken(crypto)).not.toBe(token);
  });
});
