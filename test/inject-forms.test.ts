// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://shop.example/checkout"}
// Cards and identities in the page (concept 5.7, 7.3): which fields of a payment or address form take which part,
// the field checks, selects and split expiry dates, and that nothing goes where it was not marked to go.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillPage, type FillResult } from '../src/page/inject';

const ORIGIN = 'https://shop.example';

const rects = new Map<Element, { left: number; top: number; width: number; height: number }>();
let stack: Element[] = [];

function layout(el: Element, left: number, top: number, width = 200, height = 30): void {
  rects.set(el, { left, top, width, height });
  stack.push(el);
}

/** Lays out every field of the page one below the other (inputs, selects, textareas). */
function layoutFields(): void {
  let top = 10;
  for (const field of Array.from(Document.prototype.querySelectorAll.call(document, 'input, select, textarea'))) {
    layout(field, 10, top);
    top += 40;
  }
}

function value(id: string): string {
  return (document.getElementById(id) as HTMLInputElement).value;
}

beforeEach(() => {
  rects.clear();
  stack = [];
  document.body.innerHTML = '';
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

const CARD_VALUES = { 'cc-name': 'Ann Example', 'cc-number': '4111111111111111', 'cc-exp': '2029-03',
  'cc-exp-month': '03', 'cc-exp-year': '2029', 'cc-csc': '123', 'cc-type': 'Visa' };

const PAYMENT = `<form id="pay">
  <input id="name" autocomplete="cc-name">
  <input id="number" autocomplete="cc-number" inputmode="numeric">
  <input id="exp" autocomplete="cc-exp" placeholder="MM / YY">
  <input id="csc" autocomplete="cc-csc" type="password">
  <input id="note" name="comment">
</form>`;

/** The check pass, then (with `write`) the write pass with the check's targets, as the background does. */
async function checkThenWrite(origin: string, mode: 'card' | 'identity', write: boolean,
  values: Record<string, string>, fill: typeof fillPage = fillPage): Promise<FillResult> {
  const check = await fill(origin, mode, false, '', '', values);
  if (!write || !check.ok) {
    return check;
  }
  return fill(origin, mode, true, '', '', values, check.targets ?? []);
}

async function card(write: boolean, values: Record<string, string> = CARD_VALUES): Promise<FillResult> {
  return checkThenWrite(ORIGIN, 'card', write, values);
}

describe('forms: what the page has', () => {
  it('tells a payment form and an address form apart, and writes nothing', async () => {
    document.body.innerHTML = `${PAYMENT}<form><input id="given" autocomplete="given-name">
      <input id="zip" autocomplete="postal-code"></form>`;
    layoutFields();
    expect(await fillPage(ORIGIN, 'forms', false, '', '')).toEqual({ ok: true, username: false, password: false,
      code: false, forms: { card: true, identity: true, cardParts: ['cc-name', 'cc-number', 'cc-exp', 'cc-csc'],
        identityParts: ['given-name', 'postal-code'] } });
    expect(await fillPage(ORIGIN, 'forms', true, '', '')).toEqual({ ok: false, reason: 'NO_FORM' });
    expect(value('name')).toBe('');
  });

  it('a login with an e-mail field is no address form', async () => {
    document.body.innerHTML = `<form><input type="email" autocomplete="email"><input type="password"></form>`;
    layoutFields();
    expect(await fillPage(ORIGIN, 'forms', false, '', '')).toMatchObject({ forms: { card: false, identity: false } });
  });

  it('hidden fields do not count', async () => {
    document.body.innerHTML = `<form style="display:none"><input autocomplete="cc-number"></form>`;
    layoutFields();
    expect(await fillPage(ORIGIN, 'forms', false, '', '')).toMatchObject({ forms: { card: false, identity: false } });
  });
});

describe('cards', () => {
  it('asks only for the parts its checked fields need, then fills each into its own field', async () => {
    document.body.innerHTML = PAYMENT;
    layoutFields();
    expect(await card(false)).toEqual({ ok: true, username: false, password: false, code: false,
      parts: ['cc-name', 'cc-number', 'cc-exp', 'cc-csc'],
      targets: ['cc-name@0', 'cc-number@1', 'cc-exp@2', 'cc-csc@3'] });
    const log: string[] = [];
    for (const id of ['name', 'number', 'exp', 'csc']) {
      document.getElementById(id)!.addEventListener('input', () => log.push(id));
    }
    expect(await card(true)).toMatchObject({ ok: true });
    expect([value('name'), value('number'), value('exp'), value('csc')])
      .toEqual(['Ann Example', '4111111111111111', '03/29', '123']);
    expect(value('note'), 'an unmarked field gets nothing').toBe('');
    expect(log).toEqual(['name', 'number', 'exp', 'csc']);
  });

  it('never puts the number or the code into a field not marked for it', async () => {
    document.body.innerHTML = `<form><input id="number" name="cardnumber"><input id="cvc" name="cvc">
      <input id="exp" autocomplete="cc-exp"></form>`;
    layoutFields();
    expect(await card(false)).toMatchObject({ parts: ['cc-exp'] });
    await card(true);
    expect(value('number')).toBe('');
    expect(value('cvc')).toBe('');
    expect(value('exp')).toBe('03/29');
  });

  it('never the code into a field of another token, even one that hides what is typed', async () => {
    document.body.innerHTML = `<form><input id="number" autocomplete="cc-number">
      <input id="pin" type="password" autocomplete="current-password"></form>`;
    layoutFields();
    await card(true);
    expect(value('pin')).toBe('');
    expect(value('number')).toBe('4111111111111111');
  });

  it('fills split expiry fields: selects by number, a two-digit year input', async () => {
    document.body.innerHTML = `<form>
      <input id="number" autocomplete="cc-number">
      <select id="month" autocomplete="cc-exp-month"><option value="">Month</option><option value="1">1</option>
        <option value="2">2</option><option value="3">3 - March</option><option value="4">4</option></select>
      <input id="year" autocomplete="cc-exp-year" maxlength="2">
    </form>`;
    layoutFields();
    // "3 - March" is not a number; the option's value is
    expect(await card(true)).toMatchObject({ parts: ['cc-number', 'cc-exp-month', 'cc-exp-year'] });
    expect(value('month')).toBe('3');
    expect(value('year')).toBe('29');
  });

  it('fills a year select with four or two digits, and a long expiry input', async () => {
    document.body.innerHTML = `<form>
      <select id="year" autocomplete="cc-exp-year"><option>2028</option><option>2029</option></select>
      <select id="year2" autocomplete="section-b cc-exp-year"><option value="28">28</option><option value="29">29</option></select>
      <input id="exp" autocomplete="section-c cc-exp" placeholder="MM/YYYY">
    </form>`;
    layoutFields();
    document.getElementById('year')!.focus();
    await card(true);
    expect(value('year')).toBe('2029');
    expect(value('year2'), 'another section: not filled').toBe('28');
    document.getElementById('year2')!.focus();
    await card(true);
    expect(value('year2')).toBe('29');
    document.getElementById('exp')!.focus();
    await card(true);
    expect(value('exp')).toBe('03/2029');
  });

  it('leaves a select without a matching option alone, and never truncates a value', async () => {
    document.body.innerHTML = `<form>
      <select id="type" autocomplete="cc-type"><option value="mc">Mastercard</option><option value="amex">Amex</option></select>
      <input id="number" autocomplete="cc-number" maxlength="12">
    </form>`;
    layoutFields();
    expect(await card(true)).toMatchObject({ ok: true });
    expect(value('type'), 'unchanged').toBe('mc');
    expect(value('number'), 'a number longer than the field: not written').toBe('');
  });

  it('skips a hidden number field and fills only the visible ones', async () => {
    document.body.innerHTML = `<form><input id="number" autocomplete="cc-number">
      <input id="ghost" autocomplete="cc-number" style="opacity:0"><input id="csc" autocomplete="cc-csc"></form>`;
    layoutFields();
    expect(await card(false)).toMatchObject({ parts: ['cc-number', 'cc-csc'] });
    await card(true);
    expect(value('ghost')).toBe('');
    expect(value('number')).toBe('4111111111111111');
  });

  it('a field covered by another element is not filled', async () => {
    document.body.innerHTML = `<form><input id="number" autocomplete="cc-number"></form><div id="cover"></div>`;
    layoutFields();
    layout(document.getElementById('cover')!, 0, 0, 400, 400);
    expect(await card(false)).toEqual({ ok: false, reason: 'NO_FORM_FIELDS' });
  });

  it('asks to click into the form when there are two payment forms', async () => {
    document.body.innerHTML = `<form><input id="a" autocomplete="cc-number"></form>
      <form><input id="b" autocomplete="cc-number"></form>`;
    layoutFields();
    expect(await card(false)).toEqual({ ok: false, reason: 'NO_FORM' });
    document.getElementById('b')!.focus();
    await card(true);
    expect([value('a'), value('b')]).toEqual(['', '4111111111111111']);
  });

  it('refuses another origin', async () => {
    document.body.innerHTML = PAYMENT;
    layoutFields();
    expect(await fillPage('https://other.example', 'card', true, '', '', CARD_VALUES, ['cc-number@1']))
      .toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect(value('number')).toBe('');
  });

  it('writes nothing if a field fails its check again right before the writes', async () => {
    document.body.innerHTML = PAYMENT;
    layoutFields();
    const number = document.getElementById('number')!;
    const check = await card(false);
    let calls = 0;
    const real = Document.prototype.elementsFromPoint;
    (Document.prototype as { elementsFromPoint: unknown }).elementsFromPoint = function (this: Document, x: number,
      y: number) {
      calls += 1;
      // the first pass (4 fields, 9 points each) sees the form, the second (right before the writes) a cover over
      // the number
      const hit = real.call(this, x, y);
      return calls > 4 * 9 && hit[0] === number ? [document.body, ...hit] : hit;
    };
    expect(await fillPage(ORIGIN, 'card', true, '', '', CARD_VALUES, check.ok ? check.targets : []))
      .toEqual({ ok: false, reason: 'FORM_HIDDEN' });
    expect([value('name'), value('number'), value('csc')]).toEqual(['', '', '']);
  });

  it('writes only into exactly the targets of the check pass (concept 7.3)', async () => {
    document.body.innerHTML = PAYMENT;
    layoutFields();
    const check = await card(false);
    expect(await fillPage(ORIGIN, 'card', true, '', '', CARD_VALUES)).toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    // the page adds a field between the passes: the targets differ, nothing is written
    const extra = document.createElement('input');
    extra.setAttribute('autocomplete', 'cc-csc');
    document.getElementById('pay')!.append(extra);
    layout(extra, 10, 400);
    expect(await fillPage(ORIGIN, 'card', true, '', '', CARD_VALUES, check.ok ? check.targets : []))
      .toEqual({ ok: false, reason: 'PAGE_CHANGED' });
    expect([value('name'), value('number'), value('csc')]).toEqual(['', '', '']);
  });

  it('does not take tiny, low or invisible-text fields (disguised ones)', async () => {
    document.body.innerHTML = `<form><input id="number" autocomplete="cc-number">
      <input id="csc" autocomplete="cc-csc"><input id="name" autocomplete="cc-name" style="color: transparent">
      <input id="exp" autocomplete="cc-exp" style="color: rgb(255, 255, 255); background-color: rgb(255, 255, 255)">
    </form>`;
    layout(document.getElementById('number')!, 10, 10, 200, 40);
    layout(document.getElementById('csc')!, 10, 60, 200, 12); // too low, and less than half the tallest
    layout(document.getElementById('name')!, 10, 110, 200, 40);
    layout(document.getElementById('exp')!, 10, 160, 200, 40);
    expect(await card(false)).toMatchObject({ parts: ['cc-number'] });
    layout(document.getElementById('csc')!, 10, 60, 200, 18); // 16 high, but less than half of 40
    expect(await card(false)).toMatchObject({ parts: ['cc-number'] });
  });

  it('looks at nothing on a page with more fields than it searches', async () => {
    document.body.innerHTML = `<form>${'<input autocomplete="cc-number">'.repeat(301)}</form>`;
    layoutFields();
    expect(await fillPage(ORIGIN, 'forms', false, '', '')).toMatchObject({ forms: { card: false, identity: false } });
    expect(await card(false)).toEqual({ ok: false, reason: 'NO_FORM_FIELDS' });
  });

  it('writes only the parts given (an entry without a code leaves the code field alone)', async () => {
    document.body.innerHTML = PAYMENT;
    layoutFields();
    await card(true, { 'cc-number': '4111111111111111' });
    expect([value('name'), value('number'), value('csc')]).toEqual(['', '4111111111111111', '']);
  });
});

describe('identities', () => {
  const IDENTITY = { 'given-name': 'Ann Marie', 'family-name': 'Example', email: 'ann@example.org',
    tel: '+41 44 000 00 00', 'street-address': 'Hauptstrasse 1\nPostfach 12', 'address-line1': 'Hauptstrasse 1',
    'postal-code': '8001', 'address-level2': 'Zürich', 'country-name': 'Schweiz', bday: '1990-07-04',
    'bday-month': '07' };

  async function identity(write: boolean): Promise<FillResult> {
    return checkThenWrite(ORIGIN, 'identity', write, IDENTITY);
  }

  it('fills fields by their tokens, splits as the page asks, never a password field', async () => {
    document.body.innerHTML = `<form>
      <input id="given" autocomplete="shipping given-name"><input id="family" autocomplete="shipping family-name">
      <textarea id="street" autocomplete="shipping street-address"></textarea>
      <input id="zip" autocomplete="shipping postal-code"><input id="city" autocomplete="shipping address-level2">
      <select id="country" autocomplete="shipping country"><option value="DE">Deutschland</option>
        <option value="CH">Schweiz</option></select>
      <input id="mail" type="email" autocomplete="email"><input id="pw" type="password" autocomplete="email">
      <input id="birth" type="date" autocomplete="bday">
    </form>`;
    layoutFields();
    document.getElementById('given')!.focus();
    expect(await identity(false)).toMatchObject({ ok: true, parts: ['given-name', 'family-name', 'street-address',
      'postal-code', 'address-level2', 'country-name'] });
    await identity(true);
    expect([value('given'), value('family'), value('street'), value('zip'), value('city'), value('country')])
      .toEqual(['Ann Marie', 'Example', 'Hauptstrasse 1\nPostfach 12', '8001', 'Zürich', 'CH']);
    expect(value('mail'), 'another group (not shipping): not filled with the shipping address').toBe('');
    expect(value('pw')).toBe('');
  });

  it('fills a contact form without tokens by plain names, a street input on one line', async () => {
    document.body.innerHTML = `<form>
      <input id="first" name="firstname"><input id="last" name="last_name"><input id="mail" name="email">
      <input id="street" autocomplete="street-address"><input id="search" name="q">
      <input id="pw" name="email" type="password">
    </form>`;
    layoutFields();
    expect(await identity(false)).toMatchObject({ parts: ['given-name', 'family-name', 'email', 'street-address'] });
    await identity(true);
    expect([value('first'), value('last'), value('mail'), value('street'), value('search'), value('pw')])
      .toEqual(['Ann Marie', 'Example', 'ann@example.org', 'Hauptstrasse 1, Postfach 12', '', '']);
  });

  it('a birth date only into a date field or split selects', async () => {
    document.body.innerHTML = `<form><input id="name" autocomplete="given-name">
      <input id="text" autocomplete="bday" type="text"><select id="month" autocomplete="bday-month">
      <option value="06">June</option><option value="07">July</option></select></form>`;
    layoutFields();
    expect(await identity(false)).toMatchObject({ parts: ['given-name', 'bday-month'] });
    await identity(true);
    expect(value('text')).toBe('');
    expect(value('month')).toBe('07');
  });

  it('never fills a card field from an identity, nor an identity field from a card', async () => {
    document.body.innerHTML = `<form><input id="name" autocomplete="cc-name"><input id="given" autocomplete="given-name">
      <input id="zip" autocomplete="postal-code"><input id="number" autocomplete="cc-number"></form>`;
    layoutFields();
    await identity(true);
    expect([value('name'), value('number'), value('given'), value('zip')]).toEqual(['', '', 'Ann Marie', '8001']);
    document.body.innerHTML = `<form><input id="name" autocomplete="cc-name"><input id="given" autocomplete="given-name">
      <input id="zip" autocomplete="postal-code"></form>`;
    layoutFields();
    await card(true, { ...CARD_VALUES, 'given-name': 'X', 'postal-code': '1' });
    expect([value('name'), value('given'), value('zip')]).toEqual(['Ann Example', '', '']);
  });

  it('is self-contained (the browser serialises the function)', async () => {
    document.body.innerHTML = PAYMENT;
    layoutFields();
    const copy = new Function(`return (${fillPage.toString()})`)() as typeof fillPage;
    expect(await checkThenWrite(ORIGIN, 'card', true, CARD_VALUES, copy)).toMatchObject({ ok: true });
    expect(value('number')).toBe('4111111111111111');
  });
});
