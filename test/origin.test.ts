import { describe, expect, it } from 'vitest';
import { decodePunycode, displayHost } from '../src/shared/idn';
import { parseRequest } from '../src/shared/messages';
import { browserName, callerOf, pageOf } from '../src/shared/origin';

describe('the page origin', () => {
  it('takes scheme, ASCII host and port from the tab URL, nothing else', () => {
    expect(pageOf('https://Example.COM/login?x=1#y')).toEqual({ origin: 'https://example.com', scheme: 'https',
      host: 'example.com', port: 443 });
    expect(pageOf('http://example.com:8080/')).toEqual({ origin: 'http://example.com:8080', scheme: 'http',
      host: 'example.com', port: 8080 });
    expect(pageOf('https://bücher.example/')).toMatchObject({ host: 'xn--bcher-kva.example' });
    expect(pageOf('https://user:pw@example.com/')).toMatchObject({ origin: 'https://example.com' });
    expect(pageOf('https://[::1]:8443/')).toMatchObject({ host: '[::1]', port: 8443 });
  });

  it('has no origin for other schemes and opaque URLs', () => {
    for (const url of ['file:///etc/passwd', 'data:text/html,x', 'blob:https://example.com/1', 'about:blank',
      'chrome://settings', 'chrome-extension://abc/popup.html', 'moz-extension://x/', 'javascript:alert(1)', 'not a url',
      undefined]) {
      expect(pageOf(url), String(url)).toBeNull();
    }
  });
});

describe('caller and browser', () => {
  it('builds the canonical caller', () => {
    expect(callerOf('abcdefghijklmnopabcdefghijklmnop', 'chrome')).toBe('chromium:abcdefghijklmnopabcdefghijklmnop');
    expect(callerOf('{886c2afe-c3e4-4e42-aef0-1959e5d81be4}', 'firefox'))
      .toBe('gecko:{886c2afe-c3e4-4e42-aef0-1959e5d81be4}');
  });

  it('names the browser from the list the app accepts', () => {
    expect(browserName('firefox', [], false)).toBe('Firefox');
    expect(browserName('chrome', ['Chromium', 'Google Chrome', 'Not.A/Brand'], false)).toBe('Chrome');
    expect(browserName('chrome', ['Chromium', 'Microsoft Edge'], false)).toBe('Edge');
    expect(browserName('chrome', ['Chromium'], true)).toBe('Brave');
    expect(browserName('chrome', ['Chromium', 'Opera'], false)).toBe('Opera');
    expect(browserName('chrome', [], false)).toBe('Chromium');
  });
});

describe('hosts for display', () => {
  it('decodes punycode (RFC 3492 samples) and shows it next to the A-label', () => {
    expect(decodePunycode('bcher-kva')).toBe('bücher');
    expect(decodePunycode('mnchen-3ya')).toBe('münchen');
    expect(decodePunycode('ihqwcrb4cv8a8dqg056pqjye')).toBe('他们为什么不说中文');
    expect(decodePunycode('pypal-4ve')).toBe('pаypal');
    expect(decodePunycode('!!')).toBeNull();
    expect(displayHost('example.com')).toBe('example.com');
    expect(displayHost('xn--pypal-4ve.com')).toBe('pаypal.com (xn--pypal-4ve.com)');
  });
});

describe('popup requests', () => {
  it('accepts only the known shapes', () => {
    expect(parseRequest({ type: 'view', tabId: 3 })).toEqual({ type: 'view', tabId: 3 });
    expect(parseRequest({ type: 'pair-confirm', code: '123456' })).toEqual({ type: 'pair-confirm', code: '123456' });
    expect(parseRequest({ type: 'pair-confirm', code: '12345a' })).toBeNull();
    expect(parseRequest({ type: 'fill', instance: 'a', ref: 'b' })).toBeNull();
    expect(parseRequest({ type: 'fill', instance: 'a', ref: 'b', confirmed: true, extra: 1 }))
      .toEqual({ type: 'fill', instance: 'a', ref: 'b', confirmed: true });
    expect(parseRequest({ type: 'secret' })).toBeNull();
    expect(parseRequest('view')).toBeNull();
    expect(parseRequest(null)).toBeNull();
  });
});
