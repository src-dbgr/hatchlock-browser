// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://shop.example/checkout"}
// A card never goes into an http page (concept 5.7): the page script refuses it before it looks at a field.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fillPage } from '../src/page/inject';

const ORIGIN = 'http://shop.example';

beforeEach(() => {
  document.body.innerHTML = `<form><input id="number" autocomplete="cc-number"><input id="given" autocomplete="given-name">
    <input id="zip" autocomplete="postal-code"></form>`;
  const fields = Array.from(document.querySelectorAll('input'));
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const i = fields.indexOf(this as HTMLInputElement);
    const r = i < 0 ? { left: 0, top: 0, width: 0, height: 0 } : { left: 10, top: 10 + 40 * i, width: 200, height: 30 };
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => r };
  });
  (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint = function (_x: number, y: number) {
    const hit = fields.find((_, i) => y >= 10 + 40 * i && y <= 40 + 40 * i);
    return hit === undefined ? [] : [hit];
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (Document.prototype as { elementsFromPoint?: unknown }).elementsFromPoint;
});

describe('an http page', () => {
  it('has no payment form for the popup, but may have an address form', async () => {
    expect(await fillPage(ORIGIN, 'forms', false, '', '')).toMatchObject({ forms: { card: false, identity: true } });
  });

  it('refuses a card, and fills an identity', async () => {
    expect(await fillPage(ORIGIN, 'card', true, '', '', { 'cc-number': '4111111111111111' }))
      .toEqual({ ok: false, reason: 'NOT_SECURE' });
    expect((document.getElementById('number') as HTMLInputElement).value).toBe('');
    const values = { 'given-name': 'Ann', 'postal-code': '8001' };
    const check = await fillPage(ORIGIN, 'identity', false, '', '', values);
    expect(check).toMatchObject({ ok: true, parts: ['given-name', 'postal-code'] });
    expect(await fillPage(ORIGIN, 'identity', true, '', '', values, check.ok ? check.targets : []))
      .toMatchObject({ ok: true });
    expect((document.getElementById('zip') as HTMLInputElement).value).toBe('8001');
  });
});
