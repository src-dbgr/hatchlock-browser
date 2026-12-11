// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://example.com/login"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loginFieldOf } from '../src/page/fields';
import { fillPage } from '../src/page/inject';
import { BUTTON_SIZE, InlineMenu, MIN_DISPLAY_MS, SHADOW_SCAN_LIMIT, type InlineEnv } from '../src/page/inline';
import { useMessages } from '../src/shared/i18n';
import { getMessage } from './catalog';

// ------------------------------------------------------------------ what jsdom lacks: layout, popover, hit testing

/** A rectangle per page element; the button's comes from where the menu put it. */
const rects = new Map<Element, { left: number; top: number; width: number; height: number }>();
/** Elements in paint order (the last on top); open popovers are painted above all of them, in the order opened. */
let stack: Element[] = [];
const open: Element[] = [];
let menu: InlineMenu | null = null;
let roots: ShadowRoot[] = [];

function layout(el: Element, left: number, top: number, width = 200, height = 30): void {
  rects.set(el, { left, top, width, height });
  if (!stack.includes(el)) stack.push(el);
}

function rectOf(el: Element): { left: number; top: number; width: number; height: number } {
  if (open.includes(el) && el.getAttribute('popover') === 'manual' && menu?.placement !== null
    && !rects.has(el)) {
    return menu!.placement;
  }
  return rects.get(el) ?? { left: 0, top: 0, width: 0, height: 0 };
}

const nativeQsa = Document.prototype.querySelectorAll;
const nativeFragmentQsa = DocumentFragment.prototype.querySelectorAll;
const nativeMatches = Element.prototype.matches;

beforeEach(() => {
  rects.clear();
  stack = [];
  open.length = 0;
  roots = [];
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
  document.documentElement.removeAttribute('style');
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const r = rectOf(this);
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r };
  });
  (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint = function (x: number, y: number) {
    return [...stack, ...open].filter((el) => {
      const r = rectOf(el);
      return el.isConnected && getComputedStyle(el).pointerEvents !== 'none' && x >= r.left && x <= r.left + r.width
        && y >= r.top && y <= r.top + r.height;
    }).reverse();
  };
  // the popover API, with its events: beforetoggle synchronously, toggle in a later task
  const toggle = (el: HTMLElement, newState: 'open' | 'closed'): void => {
    const before = new Event('beforetoggle');
    Object.assign(before, { newState });
    el.dispatchEvent(before);
    if (newState === 'open') open.push(el);
    else open.splice(open.indexOf(el), 1);
    setTimeout(() => {
      const after = new Event('toggle');
      Object.assign(after, { newState });
      el.dispatchEvent(after);
    }, 0);
  };
  Object.assign(HTMLElement.prototype, {
    showPopover(this: HTMLElement) {
      if (!this.hasAttribute('popover') || !this.isConnected) throw new Error('InvalidStateError');
      if (!open.includes(this)) toggle(this, 'open');
    },
    hidePopover(this: HTMLElement) {
      if (open.includes(this)) toggle(this, 'closed');
    },
  });
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    return selector === ':popover-open' ? open.includes(this) : nativeMatches.call(this, selector);
  });
  vi.spyOn(Document.prototype, 'querySelectorAll').mockImplementation(function (this: Document, selector: string) {
    if (selector === ':popover-open') {
      return open.filter((el) => el.isConnected && el.getRootNode() === this) as unknown as NodeListOf<Element>;
    }
    return nativeQsa.call(this, selector);
  });
  vi.spyOn(DocumentFragment.prototype, 'querySelectorAll').mockImplementation(function (this: DocumentFragment,
    selector: string) {
    if (selector === ':popover-open') {
      return open.filter((el) => el.isConnected && el.getRootNode() === this) as unknown as NodeListOf<Element>;
    }
    return nativeFragmentQsa.call(this, selector);
  });
  // jsdom's user-agent style hides every [popover]; browsers only those not open (:popover-open)
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
    const style = computed(el, pseudo);
    if (pseudo === undefined || pseudo === null) {
      if (open.includes(el) && style.display === 'none' && el.getAttribute('style') === null) {
        return new Proxy(style, { get: (t, k) => {
          if (k === 'display') return 'block';
          const value = Reflect.get(t, k) as unknown;
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value;
        } });
      }
    }
    return style;
  });
  // a page script cannot reach a closed shadow root; the test reaches ours to press its button
  const attach = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init: ShadowRootInit) {
    const root = attach.call(this, init);
    roots.push(root);
    return root;
  });
});

afterEach(() => {
  menu?.stop();
  menu = null;
  vi.restoreAllMocks();
  delete (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint;
  delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
  delete (HTMLElement.prototype as { hidePopover?: unknown }).hidePopover;
});

// ------------------------------------------------------------------ helpers

const LOGIN = `<form id="login"><input id="user" type="email" autocomplete="username">
  <input id="pass" type="password" autocomplete="current-password"><button>Sign in</button></form>`;

function byId<T extends HTMLElement = HTMLInputElement>(id: string): T {
  return document.getElementById(id) as T;
}

function layoutInputs(): void {
  let top = 10;
  for (const input of Array.from(document.querySelectorAll('input'))) {
    layout(input, 10, top, 240, 30);
    top += 40;
  }
}

let clock = 0;
let sent: number[] = [];
const trusted = new WeakSet<Event>();

function start(over: Partial<InlineEnv> = {}): InlineMenu {
  clock = 1000;
  sent = [];
  menu = new InlineMenu({ win: window, doc: document, now: () => clock,
    send: async () => {
      sent.push(clock);
      return { opened: 'popup' };
    },
    isTrusted: (e) => trusted.has(e), ...over });
  expect(menu.start()).toBe(true);
  return menu;
}

function host(): HTMLElement | null {
  const last = document.documentElement.lastElementChild;
  return last instanceof HTMLElement && last.hasAttribute('popover') ? last : null;
}

function button(): HTMLButtonElement {
  const root = roots[roots.length - 1];
  const b = root?.querySelector('button');
  if (b === null || b === undefined) throw new Error('no button');
  return b;
}

/** A click as the browser makes it for a real user (trusted). */
function click(target: Element = button()): void {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
  trusted.add(event);
  target.dispatchEvent(event);
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 1));
}

function focusPassword(): HTMLInputElement {
  document.body.innerHTML = LOGIN;
  layoutInputs();
  start();
  const pass = byId('pass');
  pass.focus();
  return pass;
}

// ------------------------------------------------------------------ which fields

describe('fields', () => {
  it('shows the button in the top layer, in a closed shadow root, inside the right edge of the field', () => {
    const pass = focusPassword();
    const h = host();
    expect(h).not.toBeNull();
    expect(h!.parentNode).toBe(document.documentElement); // not in body: no layout shift, outside the page's tree
    expect(h!.getAttribute('popover')).toBe('manual');
    expect(open).toContain(h);
    expect(h!.shadowRoot).toBeNull(); // closed
    expect(roots[0]!.mode).toBe('closed');
    const r = pass.getBoundingClientRect();
    expect(menu!.placement).toEqual({ left: r.right - BUTTON_SIZE - 4, top: Math.round(r.top + (r.height - BUTTON_SIZE) / 2),
      width: BUTTON_SIZE, height: BUTTON_SIZE });
    expect(document.body.innerHTML).toBe(LOGIN);
  });

  it('is accessible: a button with a label, the icon hidden from assistive technology', () => {
    focusPassword();
    const b = button();
    expect(b.type).toBe('button');
    expect(b.getAttribute('aria-label')).toBe('Hatchlock: choose a login to fill');
    expect(b.getAttribute('lang')).toBe('en');
    expect(b.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    // target size (WCAG 2.5.8): at least 24x24 CSS pixels
    expect(BUTTON_SIZE).toBeGreaterThanOrEqual(24);
  });

  it('names the button in the browser\'s language, marked as such inside a page of another language', () => {
    useMessages(getMessage('de'));
    focusPassword();
    const b = button();
    expect(b.getAttribute('aria-label')).toBe('Hatchlock: Login zum Ausfüllen wählen');
    expect(b.getAttribute('lang')).toBe('de');
  });

  it('styles come from the shadow root, with !important rules, and no style attribute on the host', () => {
    focusPassword();
    const h = host()!;
    expect(h.hasAttribute('style')).toBe(false);
    const css = roots[0]!.adoptedStyleSheets.length > 0
      ? roots[0]!.adoptedStyleSheets.flatMap((s) => Array.from(s.cssRules).map((r) => r.cssText)).join('\n')
      : Array.from(roots[0]!.querySelectorAll('style')).map((s) => s.textContent).join('\n');
    expect(css).toMatch(/opacity: 1 !important/);
    expect(css).toMatch(/position: fixed !important/);
  });

  const offered: [string, string, string][] = [
    ['the password field of a login form', LOGIN, 'pass'],
    ['the username field before the password', LOGIN, 'user'],
    ['a text field before a password field', '<form><input id="u" type="text"><input type="password"></form>', 'u'],
    ['a field that names a login, without a password field', '<form><input id="u" type="text" name="login"></form>',
      'u'],
  ];
  for (const [name, html, id] of offered) {
    it(`offers ${name}`, () => {
      document.body.innerHTML = html;
      layoutInputs();
      start();
      byId(id).focus();
      expect(host()).not.toBeNull();
    });
  }

  const notOffered: [string, string, string][] = [
    ['a search field', '<input id="q" type="search"><input id="s" type="text" name="q">', 's'],
    ['a sign-up form (new-password)', `<form><input id="u" type="email" autocomplete="username">
      <input id="p" type="password" autocomplete="new-password"></form>`, 'p'],
    ['the username of a sign-up form', `<form><input id="u" type="email" autocomplete="username">
      <input id="p" type="password" autocomplete="new-password"></form>`, 'u'],
    ['a one-time-code field', '<input id="c" type="text" autocomplete="one-time-code">', 'c'],
    ['a disabled field', '<form><input id="u" type="text"><input id="p" type="password" disabled></form>', 'p'],
    ['a read-only field', '<form><input id="u" type="text"><input id="p" type="password" readonly></form>', 'p'],
    ['a checkbox', '<form><input id="c" type="checkbox"><input type="password"></form>', 'c'],
  ];
  for (const [name, html, id] of notOffered) {
    it(`does not offer ${name}`, () => {
      document.body.innerHTML = html;
      layoutInputs();
      start();
      byId(id).focus();
      expect(host()).toBeNull();
    });
  }

  const hidden: [string, () => void][] = [
    ['a field with opacity 0', () => {
      byId('pass').style.opacity = '0';
    }],
    ['a field in a transparent form', () => {
      byId('login', ).style.opacity = '0.01';
    }],
    ['a field with visibility hidden', () => {
      byId('pass').style.visibility = 'hidden';
    }],
    ['a field outside the viewport', () => {
      layout(byId('pass'), 10, 5000);
    }],
    ['a tiny field', () => {
      layout(byId('pass'), 10, 50, 4, 4);
    }],
    ['a covered field', () => {
      const cover = document.createElement('div');
      document.body.append(cover);
      layout(cover, 0, 0, 1000, 1000);
    }],
  ];
  for (const [name, hide] of hidden) {
    it(`does not offer ${name}`, () => {
      document.body.innerHTML = LOGIN;
      layoutInputs();
      hide();
      start();
      byId('pass').focus();
      expect(host()).toBeNull();
    });
  }

  it('goes away when the field loses the focus or the page is hidden, and Escape dismisses it', () => {
    focusPassword();
    byId('pass').blur();
    expect(host()).toBeNull();
    byId('pass').focus();
    expect(host()).not.toBeNull();
    byId('pass').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(host()).toBeNull();
    // back when the field is focused again
    byId('user').focus();
    expect(host()).not.toBeNull();
  });

  it('keyboard: Alt+Down moves the focus to the button, Escape there hides it and returns to the field', () => {
    // jsdom does not focus an element it computes as hidden, and it knows no :popover-open: every [popover] is
    // hidden for it (its user-agent style, and our :host(:not(:popover-open)) rule)
    const ua = document.createElement('style');
    ua.textContent = '[popover] { display: block; }';
    document.head.append(ua);
    const pass = focusPassword();
    roots[0]!.adoptedStyleSheets = [];
    for (const s of Array.from(roots[0]!.querySelectorAll('style'))) s.remove();
    pass.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }));
    expect(document.activeElement).toBe(host());
    expect(host()).not.toBeNull(); // the button stays while it has the focus
    button().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    expect(host()).toBeNull();
    expect(document.activeElement).toBe(pass);
    ua.remove();
  });

  it('stop() takes the button away and listens no more', () => {
    focusPassword();
    menu!.stop();
    expect(host()).toBeNull();
    byId('user').focus();
    expect(host()).toBeNull();
  });
});

describe('agrees with the fill script on which fields belong to a login', () => {
  const fixtures: [string, string][] = [
    [LOGIN, 'user'], [LOGIN, 'pass'],
    ['<form><input id="u" type="text" name="login"></form>', 'u'],
    ['<form><input id="s" type="text" name="q"></form>', 's'],
    ['<form><input id="u" type="email"><input id="p" type="password" autocomplete="new-password"></form>', 'p'],
    ['<form><input id="c" type="text" autocomplete="one-time-code"></form>', 'c'],
    ['<form><input id="u" type="text"><input id="p" type="password"></form>', 'u'],
  ];
  for (const [html, id] of fixtures) {
    it(`${id} in ${html.slice(0, 40)}…`, async () => {
      document.body.innerHTML = html;
      layoutInputs();
      byId(id).focus();
      const result = await fillPage('https://example.com', 'login', false, '', '');
      expect(loginFieldOf(byId(id), document) !== null).toBe(result.ok);
    });
  }
});

describe('where it never runs', () => {
  function proxied(over: Record<string, unknown>): Window & typeof globalThis {
    return new Proxy(window, { get: (target, key) => (key in over ? over[key as string]
      : Reflect.get(target, key) as unknown) });
  }

  for (const [name, over] of [['a frame', { top: {} }], ['a sandboxed document (opaque origin)', { origin: 'null' }],
    ['a page that is not http(s)', { location: { protocol: 'file:' } }],
    ['a browser without the popover API', { HTMLElement: function () { /* no showPopover */ } }]] as const) {
    it(name, () => {
      const m = new InlineMenu({ win: proxied(over), doc: document, now: () => 0, send: async () => null });
      expect(m.start()).toBe(false);
    });
  }
});

// ------------------------------------------------------------------ the click and the clickjacking defences

describe('the click', () => {
  it('a trusted click on the button, after the minimum display time, asks to open Hatchlock, and nothing else', async () => {
    const pass = focusPassword();
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
    // the button goes, the field keeps the focus for the fill
    expect(host()).toBeNull();
    expect(document.activeElement).toBe(pass);
    expect(pass.value).toBe('');
  });

  it('pressing the button keeps the focus in the field', () => {
    const pass = focusPassword();
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true });
    button().dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(pass);
  });

  it('an untrusted click (made by the page) is ignored', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS * 4;
    button().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    host()?.click();
    expect(sent).toEqual([]);
  });

  it('jsdom\'s own events are untrusted: without the test\'s override, no click counts', () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    start({ isTrusted: undefined });
    byId('pass').focus();
    clock += MIN_DISPLAY_MS * 4;
    button().click();
    expect(sent).toEqual([]);
  });

  it('a click too early (click timing) is ignored; a later one counts', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS - 1;
    click();
    expect(sent).toEqual([]);
    clock += 1;
    click();
    expect(sent).toHaveLength(1);
  });

  it('at most one request a second', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    click();
    byId('user').focus();
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
    byId('pass').focus();
    clock += 1000;
    click();
    expect(sent).toHaveLength(2);
  });

  it('a page made transparent (opacity 0 on html) during the display: no request', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    document.documentElement.style.opacity = '0';
    click();
    expect(sent).toEqual([]);
  });

  it('a filter on html: no request', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    document.documentElement.style.filter = 'opacity(0)';
    click();
    expect(sent).toEqual([]);
  });

  it('a change of the button\'s host by the page (style) takes it away until the field is focused again', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    const b = button();
    host()!.style.opacity = '0';
    await settle();
    expect(host()).toBeNull();
    click(b);
    expect(sent).toEqual([]);
    // the layout or a scroll does not bring it back; focusing the field again does
    window.dispatchEvent(new Event('scroll'));
    expect(host()).toBeNull();
    byId('user').focus();
    expect(host()).not.toBeNull();
  });

  it('a style change of the host just before the click is seen at the click (pending mutations first)', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    const b = button();
    host()!.setAttribute('style', 'opacity: 0 !important');
    click(b);
    expect(sent).toEqual([]);
  });

  it('a style change on body during the display restarts the display time', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    document.body.setAttribute('class', 'x');
    await settle();
    click();
    expect(sent).toEqual([]);
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
  });

  it('the page hiding the button (hidePopover) or removing it takes it away', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    const b = button();
    host()!.hidePopover();
    click(b);
    expect(sent).toEqual([]);
    expect(host()).toBeNull();
    byId('user').focus();
    const b2 = button();
    host()!.remove();
    clock += MIN_DISPLAY_MS;
    click(b2);
    expect(sent).toEqual([]);
  });

  /** An element of the page in the top layer over the button, shown and settled (its toggle events past). */
  async function overlay(pointerEvents: boolean, root: ParentNode = document.body): Promise<HTMLElement> {
    const p = menu!.placement!;
    const o = Document.prototype.createElement.call(document, 'div');
    if (!pointerEvents) o.style.pointerEvents = 'none';
    o.setAttribute('popover', 'manual');
    root.append(o);
    rects.set(o, { left: p.left - 4, top: p.top - 4, width: 30, height: 30 });
    o.showPopover();
    await settle();
    // the display time restarted with the toggle: let it pass, so only the cover check can refuse
    clock += MIN_DISPLAY_MS * 2;
    return o;
  }

  it('covered by a top-layer overlay at its centre: no request; once it is gone, the click counts', async () => {
    focusPassword();
    const o = await overlay(true);
    click();
    expect(sent).toEqual([]);
    o.hidePopover();
    await settle();
    byId('pass').blur();
    byId('pass').focus();
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
  });

  it('covered by a top-layer overlay that takes no pointer events (invisible to hit testing): no request', async () => {
    focusPassword();
    await overlay(false);
    click();
    expect(sent).toEqual([]);
  });

  it('covered by a top-layer overlay inside a closed shadow root (no IntersectionObserver v2): no request',
    async () => {
      focusPassword();
      const ours = button();
      const shadowHost = document.createElement('div');
      document.body.append(shadowHost);
      const closed = shadowHost.attachShadow({ mode: 'closed' });
      // the extension API that reaches closed roots (Chrome chrome.dom; Firefox has openOrClosedShadowRoot)
      (globalThis as { chrome?: unknown }).chrome = { dom: { openOrClosedShadowRoot: (e: HTMLElement) =>
        (e === shadowHost ? closed : null) } };
      try {
        await overlay(false, closed);
        expect(host()).not.toBeNull(); // still shown: only the search at the click looks into shadow trees
        click(ours);
        expect(sent).toEqual([]);
      } finally {
        delete (globalThis as { chrome?: unknown }).chrome;
      }
    });

  /** A login page with a page element holding a closed shadow root that the extension API reaches. */
  function shadowPage(over: Partial<InlineEnv> = {}): ShadowRoot {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    const shadowHost = document.createElement('div');
    document.body.append(shadowHost);
    const closed = shadowHost.attachShadow({ mode: 'closed' });
    (globalThis as { chrome?: unknown }).chrome = { dom: { openOrClosedShadowRoot: (e: HTMLElement) =>
      (e === shadowHost ? closed : null) } };
    start(over);
    byId('pass').focus();
    return closed;
  }

  it('a popover toggling inside a closed shadow root restarts the display time (its own listeners)', async () => {
    try {
      const closed = shadowPage();
      const ours = button();
      clock += MIN_DISPLAY_MS;
      const far = document.createElement('div');
      far.setAttribute('popover', 'manual');
      closed.append(far);
      rects.set(far, { left: 700, top: 700, width: 10, height: 10 });
      far.showPopover();
      far.hidePopover();
      await settle(); // the toggle events, which do not reach the document's listeners
      click(ours);
      expect(sent).toEqual([]);
      clock += MIN_DISPLAY_MS;
      click(ours);
      expect(sent).toHaveLength(1);
    } finally {
      delete (globalThis as { chrome?: unknown }).chrome;
    }
  });

  it('while shown, the shadow trees are searched again periodically: a cover there takes the button away', () => {
    let tick: (() => void) | null = null;
    let stopped = 0;
    try {
      const closed = shadowPage({ every: (fn) => {
        tick = fn;
        return () => {
          stopped++;
        };
      } });
      expect(host()).not.toBeNull();
      expect(tick).not.toBeNull();
      tick!(); // nothing over it yet
      expect(host()).not.toBeNull();
      const p = menu!.placement!;
      const cover = document.createElement('div');
      cover.setAttribute('popover', 'manual');
      cover.style.pointerEvents = 'none';
      closed.append(cover);
      rects.set(cover, { left: p.left, top: p.top, width: 30, height: 30 });
      cover.showPopover(); // its toggle event is not dispatched yet
      tick!();
      expect(host()).toBeNull();
      expect(stopped).toBe(1);
    } finally {
      delete (globalThis as { chrome?: unknown }).chrome;
    }
  });

  it('a page with more elements than the shadow-tree search looks at counts as covered (fails closed)', async () => {
    document.body.innerHTML = LOGIN + '<div>' + '<i></i>'.repeat(SHADOW_SCAN_LIMIT) + '</div>';
    layoutInputs();
    start();
    byId('pass').focus();
    expect(host()).toBeNull();
  });

  it('DOM clobbering of the document\'s methods changes nothing: the cover check still sees the overlay', async () => {
    focusPassword();
    // named elements replace the document's own properties (also as an isolated world sees them)
    document.body.insertAdjacentHTML('beforeend', '<img name="querySelectorAll"><img name="elementsFromPoint">'
      + '<form name="documentElement"></form><img name="activeElement"><img name="createElement">');
    expect(typeof (document as unknown as Record<string, unknown>).querySelectorAll).not.toBe('function');
    await overlay(false);
    click();
    expect(sent).toEqual([]);
  });

  it('a form whose controls clobber its own properties does not hide the field\'s ancestors from the checks', () => {
    document.body.innerHTML = `<form id="login" style="opacity: 0.5"><input name="parentElement">
      <input name="getRootNode"><input id="user" type="email" autocomplete="username">
      <input id="pass" type="password"></form>`;
    layoutInputs();
    start();
    byId('pass').focus();
    expect(host()).toBeNull(); // the form's opacity is seen through the clobbered names
  });

  it('a query that throws counts as covered', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    vi.spyOn(Document.prototype, 'querySelectorAll').mockImplementation(() => {
      throw new Error('boom');
    });
    click();
    expect(sent).toEqual([]);
  });

  it('the page window losing the focus hides the button; getting it back restarts the time', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    window.dispatchEvent(new Event('blur'));
    expect(host()).toBeNull();
    window.dispatchEvent(new Event('focus'));
    expect(host()).not.toBeNull();
    click();
    expect(sent).toEqual([]);
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
  });

  it('a popover elsewhere opening restarts the display time', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    const other = document.createElement('div');
    other.setAttribute('popover', 'manual');
    document.body.append(other);
    rects.set(other, { left: 600, top: 600, width: 10, height: 10 });
    other.showPopover();
    other.hidePopover();
    await settle();
    click();
    expect(sent).toEqual([]);
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
  });

  it('the field moved under the cursor (no event): the click is refused and the button moves with the field', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    const before = menu!.placement!;
    layout(byId('pass'), 300, 300, 240, 30);
    click();
    expect(sent).toEqual([]);
    expect(menu!.placement).not.toEqual(before);
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
  });

  it('a scroll that moves the field restarts the display time', () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    layout(byId('pass'), 10, 20, 240, 30);
    window.dispatchEvent(new Event('scroll'));
    click();
    expect(sent).toEqual([]);
    clock += MIN_DISPLAY_MS;
    click();
    expect(sent).toHaveLength(1);
  });

  it('the field made invisible during the display: the button goes', async () => {
    focusPassword();
    clock += MIN_DISPLAY_MS;
    const b = button();
    byId('login').style.opacity = '0';
    await settle();
    expect(host()).toBeNull();
    click(b);
    expect(sent).toEqual([]);
  });
});
