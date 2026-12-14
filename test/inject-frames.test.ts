// @vitest-environment node
// The probe and the fill inside real (jsdom) frames (concept 6.6): a page of shop.example embeds a login of
// login.idp.example, a frame of its own origin, an <iframe sandbox>, an about:srcdoc/about:blank document and a data:
// document. The functions are serialised and run in the frame's own window, as the browser runs them.
import { JSDOM, requestInterceptor } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { fillPage, probeFrame, topHasSandboxedFrames, type FrameProbe } from '../src/page/inject';

const LOGIN = '<form><input id="user" type="email" autocomplete="username">'
  + '<input id="pass" type="password" autocomplete="current-password"></form>';

const PAGES: Readonly<Record<string, string>> = {
  'https://login.idp.example/embed': LOGIN,
  'https://shop.example/frame': LOGIN,
  'https://shop.example/sandboxed': LOGIN,
  'https://evil.example/fake': LOGIN,
  // a page of another origin that puts the login of login.idp.example into a sandbox keeping its origin
  'https://evil.example/wrapper': '<iframe sandbox="allow-same-origin allow-forms" '
    + 'src="https://login.idp.example/embed"></iframe>',
};

let dom: JSDOM | null = null;

afterEach(() => {
  dom?.window.close();
  dom = null;
});

/** A page of shop.example with these frames, loaded. */
async function page(frames: string): Promise<JSDOM> {
  dom = new JSDOM(`<form><input id="q" type="search"></form>${frames}`, {
    url: 'https://shop.example/checkout',
    runScripts: 'outside-only',
    resources: { interceptors: [requestInterceptor((request) => {
      const body = PAGES[request.url];
      return body === undefined ? new Response('', { status: 404 })
        : new Response(body, { headers: { 'Content-Type': 'text/html' } });
    })] },
  });
  const d = dom;
  await new Promise<void>((resolve) => {
    if (d.window.document.readyState === 'complete') {
      resolve();
    } else {
      d.window.addEventListener('load', () => resolve());
    }
  });
  return d;
}

type Win = Window & typeof globalThis & { eval(code: string): unknown };

function frameWindow(d: JSDOM, index: number): Win {
  return (d.window.document.querySelectorAll('iframe')[index] as HTMLIFrameElement).contentWindow as Win;
}

/** jsdom has no layout: every input a rectangle, one below the other, the topmost at its point. */
function layout(w: Win): void {
  const rects = new Map<Element, { left: number; top: number; width: number; height: number }>();
  let y = 10;
  for (const input of Array.from(w.document.querySelectorAll('input'))) {
    rects.set(input, { left: 10, top: y, width: 200, height: 30 });
    y += 40;
  }
  w.Element.prototype.getBoundingClientRect = function (this: Element) {
    const r = rects.get(this) ?? { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r };
  };
  (w.Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint = function (x: number, yy: number) {
    return [...rects].filter(([, r]) => x >= r.left && x <= r.left + r.width && yy >= r.top && yy <= r.top + r.height)
      .map(([el]) => el);
  };
}

function probeIn(w: Win): FrameProbe {
  return (w.eval(`(${probeFrame.toString()})`) as typeof probeFrame)();
}

/**
 * As in a browser, a frame whose parent has another origin sees no frame element (jsdom shows it anyway), and the
 * frame gets IntersectionObserver v2 (jsdom has none) that reports every target visible.
 */
function asInBrowser(w: Win, { frameElement = true, v2 = false } = {}): void {
  if (!frameElement) {
    Object.defineProperty(w, 'frameElement', { get: () => null, configurable: true });
  }
  if (v2) {
    class Entry {
      isVisible = true;
    }
    class Observer {
      constructor(private readonly callback: (entries: { target: Element; isVisible: boolean }[]) => void) {}
      observe(target: Element): void {
        queueMicrotask(() => this.callback([{ target, isVisible: true }]));
      }
      disconnect(): void {
        // nothing to stop
      }
    }
    Object.defineProperty(Entry.prototype, 'isVisible', { value: true });
    Object.assign(w, { IntersectionObserver: Observer, IntersectionObserverEntry: Entry });
  }
}

async function fillIn(w: Win, origin: string, frame: false | 'same' | 'cross', write = true) {
  layout(w);
  const fill = w.eval(`(${fillPage.toString()})`) as typeof fillPage;
  return fill(origin, 'login', write, 'ann@idp.example', 'secret', {}, [], frame);
}

function value(w: Win, id: string): string {
  return (w.document.getElementById(id) as HTMLInputElement).value;
}

describe('a login frame of another origin', () => {
  it('the probe reports the frame\'s own origin, and that it may be filled', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    const w = frameWindow(d, 0);
    expect(probeIn(w)).toEqual({ origin: 'https://login.idp.example', top: false, own: true, focused: false,
      login: true, child: true, v2: false });
    (w.document.getElementById('user') as HTMLInputElement).focus();
    expect(probeIn(w).focused).toBe(true);
  });

  it('the top document\'s probe says it is the top', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    expect(probeIn(d.window)).toMatchObject({ origin: 'https://shop.example', top: true, own: true,
      login: false });
  });

  it('fills the frame for its own origin where IntersectionObserver v2 sees what covers it', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    const w = frameWindow(d, 0);
    asInBrowser(w, { frameElement: false, v2: true });
    expect(await fillIn(w, 'https://login.idp.example', 'cross')).toEqual({ ok: true, username: true, password: true,
      code: false });
    expect(value(w, 'user')).toBe('ann@idp.example');
    expect(value(w, 'pass')).toBe('secret');
  });

  it('never with the top page\'s origin, and never as if it were the top document', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    const w = frameWindow(d, 0);
    expect(await fillIn(w, 'https://shop.example', 'cross')).toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect(await fillIn(w, 'https://login.idp.example', false)).toEqual({ ok: false, reason: 'NOT_TOP' });
    expect(value(w, 'pass')).toBe('');
  });

  it('never without IntersectionObserver v2 (Firefox): the embedding page could cover the frame unseen', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    const w = frameWindow(d, 0);
    asInBrowser(w, { frameElement: false });
    expect(probeIn(w).v2).toBe(false);
    expect(await fillIn(w, 'https://login.idp.example', 'cross')).toEqual({ ok: false, reason: 'FRAME_REFUSED' });
    expect(value(w, 'pass')).toBe('');
  });

  it('never inside an <iframe sandbox="allow-same-origin"> of a parent of another origin', async () => {
    // shop.example > evil.example > sandboxed login.idp.example: the login frame cannot see its sandbox
    const d = await page('<iframe src="https://evil.example/wrapper"></iframe>');
    const wrapper = frameWindow(d, 0);
    await new Promise<void>((resolve) => {
      const inner = wrapper.document.querySelector('iframe')!;
      if (inner.contentDocument?.readyState === 'complete' && inner.contentDocument.URL !== 'about:blank') {
        resolve();
      } else {
        inner.addEventListener('load', () => resolve());
      }
    });
    const w = (wrapper.document.querySelector('iframe')!).contentWindow as Win;
    asInBrowser(w, { frameElement: false, v2: true });
    expect(w.document.URL).toBe('https://login.idp.example/embed');
    expect(probeIn(w)).toMatchObject({ origin: 'https://login.idp.example', own: true, child: false });
    expect(await fillIn(w, 'https://login.idp.example', 'cross')).toEqual({ ok: false, reason: 'FRAME_REFUSED' });
    expect(value(w, 'pass')).toBe('');
  });

  it('the top document is never filled as a frame', async () => {
    const d = await page('');
    d.window.document.body.insertAdjacentHTML('beforeend', LOGIN);
    expect(await fillIn(d.window, 'https://shop.example', 'same')).toEqual({ ok: false,
      reason: 'NOT_TOP' });
  });

  it('a frame that navigated to another origin before the fill gets nothing', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    const iframe = d.window.document.querySelector('iframe')!;
    await new Promise<void>((resolve) => {
      iframe.addEventListener('load', () => resolve());
      iframe.src = 'https://evil.example/fake';
    });
    const w = frameWindow(d, 0);
    expect(w.document.URL).toBe('https://evil.example/fake');
    expect(await fillIn(w, 'https://login.idp.example', 'cross')).toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect(value(w, 'pass')).toBe('');
  });
});

describe('the top document\'s sandboxed frames', () => {
  const ask = (d: { window: Win }): boolean => (d.window.eval(`(${topHasSandboxedFrames.toString()})`) as
    typeof topHasSandboxedFrames)();

  it('none: a frame of another origin may be filled', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    expect(ask(d as unknown as { window: Win })).toBe(false);
  });

  it('an <iframe sandbox> anywhere in the top document, even one keeping its origin', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>'
      + '<iframe sandbox="allow-same-origin allow-scripts allow-forms" src="https://login.idp.example/embed"></iframe>');
    expect(ask(d as unknown as { window: Win })).toBe(true);
  });

  it('one in an open shadow root', async () => {
    const d = await page('<div id="host"></div>');
    const root = d.window.document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<iframe sandbox="allow-same-origin" src="https://login.idp.example/embed"></iframe>';
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ask(d as unknown as { window: Win })).toBe(true);
  });

  it('one the search cannot reach (a closed shadow root without the browser\'s API) counts as sandboxed', async () => {
    const d = await page('<div id="host"></div>');
    const root = d.window.document.getElementById('host')!.attachShadow({ mode: 'closed' });
    root.innerHTML = '<iframe src="https://login.idp.example/embed"></iframe>';
    // a browser counts the frame among the document's child browsing contexts (jsdom does not: modelled here)
    Object.defineProperty(d.window, 'length', { get: () => 1, configurable: true });
    expect(ask(d as unknown as { window: Win })).toBe(true);
    Object.defineProperty(d.window, 'length', { get: () => 0, configurable: true });
    expect(ask(d as unknown as { window: Win })).toBe(false);
  });

  it('asked in a frame, it never says no', async () => {
    const d = await page('<iframe src="https://login.idp.example/embed"></iframe>');
    expect(ask({ window: frameWindow(d, 0) })).toBe(true);
  });
});

describe('a login frame of the top page\'s origin', () => {
  it('is its own document and is filled', async () => {
    const d = await page('<iframe src="https://shop.example/frame"></iframe>');
    const w = frameWindow(d, 0);
    expect(probeIn(w)).toMatchObject({ origin: 'https://shop.example', top: false, own: true, login: true });
    expect(await fillIn(w, 'https://shop.example', 'same')).toMatchObject({ ok: true });
    expect(value(w, 'pass')).toBe('secret');
  });
});

describe('frames that are never filled', () => {
  it('an <iframe sandbox> of a parent of the same origin (its frame element shows it)', async () => {
    const d = await page('<iframe sandbox="allow-same-origin allow-forms" src="https://shop.example/sandboxed">'
      + '</iframe>');
    const w = frameWindow(d, 0);
    expect(probeIn(w)).toMatchObject({ top: false, own: false, login: true });
    expect(await fillIn(w, 'https://shop.example', 'same')).toEqual({ ok: false, reason: 'FRAME_REFUSED' });
    expect(value(w, 'pass')).toBe('');
  });

  it('a frame whose sandbox attribute is added after the lookup (checked again at the fill)', async () => {
    const d = await page('<iframe src="https://shop.example/frame"></iframe>');
    const w = frameWindow(d, 0);
    expect(probeIn(w).own).toBe(true);
    d.window.document.querySelector('iframe')!.setAttribute('sandbox', '');
    expect(await fillIn(w, 'https://shop.example', 'same')).toEqual({ ok: false, reason: 'FRAME_REFUSED' });
    expect(value(w, 'pass')).toBe('');
  });

  it('an about:srcdoc or about:blank document, whose content the embedding page wrote', async () => {
    const d = await page('<iframe srcdoc="<p>x</p>"></iframe>');
    const w = frameWindow(d, 0);
    w.document.body.innerHTML = LOGIN;
    expect(w.origin).toBe('https://shop.example'); // it inherits the embedding page's origin
    expect(probeIn(w)).toMatchObject({ origin: 'https://shop.example', top: false, own: false, login: true });
    expect(await fillIn(w, 'https://shop.example', 'same')).toEqual({ ok: false, reason: 'FRAME_REFUSED' });
    expect(value(w, 'pass')).toBe('');
  });

  it('a data: document (an opaque origin, "null")', async () => {
    const d = await page(`<iframe src="data:text/html,${encodeURIComponent(LOGIN)}"></iframe>`);
    const w = frameWindow(d, 0);
    expect(probeIn(w)).toMatchObject({ origin: 'null', own: false });
    expect(await fillIn(w, 'null', 'cross')).toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect(await fillIn(w, 'https://shop.example', 'same')).toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect(value(w, 'pass')).toBe('');
  });
});
