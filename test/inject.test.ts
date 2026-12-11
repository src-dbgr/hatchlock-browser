// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://example.com/login"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillPage, probeOrigin, type FillResult } from '../src/page/inject';

const ORIGIN = 'https://example.com';

/** A minimal layout for jsdom, which has none: a rectangle per element, the last laid out on top. */
const rects = new Map<Element, { left: number; top: number; width: number; height: number }>();
let stack: Element[] = [];

function layout(el: Element, left: number, top: number, width = 200, height = 30): void {
  rects.set(el, { left, top, width, height });
  stack.push(el);
}

function byId<T extends HTMLElement = HTMLInputElement>(id: string): T {
  return document.getElementById(id) as T;
}

/** Lays out every input of the page one below the other. */
function layoutInputs(): void {
  let top = 10;
  // through the prototype: a test page may clobber document.querySelectorAll
  for (const input of Array.from(Document.prototype.querySelectorAll.call(document, 'input'))) {
    layout(input, 10, top);
    top += 40;
  }
}

beforeEach(() => {
  rects.clear();
  stack = [];
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
  document.documentElement.removeAttribute('style');
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const r = rects.get(this) ?? { left: 0, top: 0, width: 0, height: 0 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r };
  });
  (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint = function (x: number, y: number) {
    return stack.filter((el) => {
      const r = rects.get(el);
      return r !== undefined && el.isConnected && x >= r.left && x <= r.left + r.width && y >= r.top
        && y <= r.top + r.height;
    }).reverse();
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint;
});

const LOGIN = `<form id="login"><input id="user" type="email" autocomplete="username">
  <input id="pass" type="password" autocomplete="current-password"><button>Sign in</button></form>`;

function events(...ids: string[]): string[] {
  const log: string[] = [];
  for (const id of ids) {
    const el = byId(id);
    el.addEventListener('input', () => log.push(`${id}:input:${el.value}`));
    el.addEventListener('change', () => log.push(`${id}:change`));
  }
  return log;
}

async function fill(write = true, user = 'ann@example.com', pass = 'secret'): Promise<FillResult> {
  return fillPage(ORIGIN, 'login', write, user, pass);
}

describe('probe', () => {
  it('reports self.origin', () => {
    expect(probeOrigin()).toBe(ORIGIN);
  });
});

describe('fill: finding the form', () => {
  it('fills username and password of the single visible login form, then fires the events, never submits', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    const submitted = vi.fn((e: Event) => e.preventDefault());
    byId('login').addEventListener('submit', submitted);
    const log = events('user', 'pass');
    expect(await fill()).toEqual({ ok: true, username: true, password: true, code: false });
    expect(byId('user').value).toBe('ann@example.com');
    expect(byId('pass').value).toBe('secret');
    // events only after both writes: the first handler already sees both values written
    expect(log).toEqual(['user:input:ann@example.com', 'user:change', 'pass:input:secret', 'pass:change']);
    expect(submitted).not.toHaveBeenCalled();
  });

  it('only checks (and writes nothing) when write is false', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    expect(await fill(false)).toEqual({ ok: true, username: true, password: true, code: false });
    expect(byId('user').value).toBe('');
    expect(byId('pass').value).toBe('');
  });

  it('uses the focused field\'s form when there are several', async () => {
    document.body.innerHTML = LOGIN + `<form id="other"><input id="u2" type="text"><input id="p2" type="password">
      </form>`;
    layoutInputs();
    expect(await fill()).toEqual({ ok: false, reason: 'NO_FORM' });
    byId('u2').focus();
    expect(await fill()).toMatchObject({ ok: true });
    expect(byId('u2').value).toBe('ann@example.com');
    expect(byId('p2').value).toBe('secret');
    expect(byId('pass').value).toBe('');
  });

  it('refuses a form with two password fields (sign-up) unless one is focused', async () => {
    document.body.innerHTML = `<form><input id="user" type="text"><input id="p1" type="password">
      <input id="p2" type="password"></form>`;
    layoutInputs();
    expect(await fill()).toEqual({ ok: false, reason: 'NO_FORM' });
  });

  it('fills fields outside any form', async () => {
    document.body.innerHTML = '<div><input id="user" type="text"><input id="pass" type="password"></div>';
    layoutInputs();
    expect(await fill()).toMatchObject({ ok: true, username: true, password: true });
  });

  it('fills only the username on the first step of a two-step login, when it is focused', async () => {
    document.body.innerHTML = '<form><input id="user" type="email"></form>';
    layoutInputs();
    expect(await fill()).toEqual({ ok: false, reason: 'NO_FORM' });
    byId('user').focus();
    expect(await fill()).toEqual({ ok: true, username: true, password: false, code: false });
    expect(byId('user').value).toBe('ann@example.com');
  });

  it('ignores DOM clobbering of form.elements and document.forms', async () => {
    document.body.innerHTML = `<form id="login"><input name="elements" id="user" type="text">
      <input id="pass" type="password" name="forms"></form><img name="querySelectorAll"><div id="forms"></div>`;
    layoutInputs();
    expect(await fill()).toMatchObject({ ok: true, username: true, password: true });
    expect(byId('pass').value).toBe('secret');
  });

  it('is self-contained (the browser serialises the function)', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    const copy = new Function(`return (${fillPage.toString()})`)() as typeof fillPage;
    expect(await copy(ORIGIN, 'login', true, 'a', 'b')).toMatchObject({ ok: true });
    const probe = new Function(`return (${probeOrigin.toString()})`)() as typeof probeOrigin;
    expect(probe()).toBe(ORIGIN);
  });
});

describe('fill: guards (concept 7.3), all checked before any write', () => {
  it('refuses another origin (a navigation or a swapped document)', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    expect(await fillPage('https://evil.example', 'login', true, 'a', 'b')).toEqual({ ok: false,
      reason: 'PAGE_CHANGED' });
    expect(await fillPage('null', 'login', true, 'a', 'b')).toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect(byId('pass').value).toBe('');
  });

  const hidden: [string, () => void][] = [
    ['a password field with opacity 0', () => {
      byId('pass').style.opacity = '0';
    }],
    ['an ancestor with opacity below 1 (body)', () => {
      document.body.style.opacity = '0.99';
    }],
    ['opacity on html', () => {
      document.documentElement.style.opacity = '0';
    }],
    ['visibility hidden', () => {
      byId('pass').style.visibility = 'hidden';
    }],
    ['display none on the form', () => {
      byId('login').style.display = 'none';
    }],
    ['a field outside the viewport', () => {
      layout(byId('pass'), 10, 2000);
    }],
    ['a field partly off-screen to the left', () => {
      layout(byId('pass'), -50, 50);
    }],
    ['a field smaller than 8x8', () => {
      layout(byId('pass'), 10, 50, 7, 30);
    }],
    ['an overlay on the field', () => {
      const cover = document.createElement('div');
      document.body.append(cover);
      layout(cover, 0, 0, 1024, 768);
    }],
    ['a disabled field', () => {
      byId('pass').disabled = true;
    }],
    ['a read-only field', () => {
      byId('pass').readOnly = true;
    }],
  ];

  for (const [name, change] of hidden) {
    it(`refuses ${name} and writes nothing`, async () => {
      document.body.innerHTML = LOGIN;
      layoutInputs();
      change();
      // not focused: such a field never makes a login form
      expect(await fill()).toEqual({ ok: false, reason: 'NO_FORM' });
      // focused (where it can take the focus): the field is chosen, and the checks refuse it
      byId('pass').focus();
      const focused = document.activeElement === byId('pass');
      expect(await fill()).toEqual({ ok: false, reason: focused ? 'FORM_HIDDEN' : 'NO_FORM' });
      expect(byId('user').value).toBe('');
      expect(byId('pass').value).toBe('');
    });
  }

  it('with a hidden password field, fills only the focused username (the password is never asked for)', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    byId('pass').style.opacity = '0';
    byId('user').focus();
    expect(await fill(false)).toEqual({ ok: true, username: true, password: false, code: false });
    expect(await fill(true, 'ann', '')).toMatchObject({ ok: true, password: false });
    expect(byId('user').value).toBe('ann');
    expect(byId('pass').value).toBe('');
  });

  it('skips a hidden or read-only username field and fills the password only', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    byId('user').readOnly = true;
    expect(await fill()).toEqual({ ok: true, username: false, password: true, code: false });
    expect(byId('user').value).toBe('');
  });

  it('does not fill a hidden login form even if it is the only one', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    byId('login').style.opacity = '0';
    expect(await fill()).toEqual({ ok: false, reason: 'NO_FORM' });
  });

  it('refuses to run where elementsFromPoint is missing (fails closed)', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    delete (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint;
    expect(await fill()).toEqual({ ok: false, reason: 'FORM_HIDDEN' });
  });

  it('a page handler cannot hide the second field between the checks and the writes', async () => {
    document.body.innerHTML = LOGIN;
    layoutInputs();
    // a page that hides the password field as soon as the username changes gets both values written, because
    // the events come after all writes: nothing is written into a field after it changed
    byId('user').addEventListener('input', () => {
      byId('pass').style.opacity = '0';
    });
    expect(await fill()).toMatchObject({ ok: true });
    expect(byId('pass').value).toBe('secret');
  });
});

describe('one-time codes', () => {
  it('fills the single field marked one-time-code', async () => {
    document.body.innerHTML = '<form><input id="code" type="text" autocomplete="one-time-code"></form>';
    layoutInputs();
    expect(await fillPage(ORIGIN, 'code', true, '123456', '')).toEqual({ ok: true, username: false, password: false,
      code: true });
    expect(byId('code').value).toBe('123456');
  });

  it('refuses a page without such a field, or with several, and hidden ones', async () => {
    document.body.innerHTML = '<form><input id="code" type="text"></form>';
    layoutInputs();
    expect(await fillPage(ORIGIN, 'code', true, '123456', '')).toEqual({ ok: false, reason: 'NO_CODE_FIELD' });
    document.body.innerHTML = '<input autocomplete="one-time-code"><input autocomplete="one-time-code">';
    rects.clear();
    stack = [];
    layoutInputs();
    expect(await fillPage(ORIGIN, 'code', true, '123456', '')).toEqual({ ok: false, reason: 'NO_CODE_FIELD' });
    document.body.innerHTML = '<input id="code" autocomplete="one-time-code" style="opacity:0">';
    rects.clear();
    stack = [];
    layoutInputs();
    byId('code').focus();
    expect(await fillPage(ORIGIN, 'code', true, '123456', '')).toEqual({ ok: false, reason: 'FORM_HIDDEN' });
    expect(byId('code').value).toBe('');
  });

  it('never takes the code field for a username or password', async () => {
    document.body.innerHTML = `<form><input id="user" type="text"><input id="pass" type="password">
      <input id="code" autocomplete="one-time-code"></form>`;
    layoutInputs();
    expect(await fill()).toMatchObject({ ok: true });
    expect(byId('code').value).toBe('');
  });
});
