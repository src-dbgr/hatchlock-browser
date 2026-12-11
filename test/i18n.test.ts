// The message catalogs (static/_locales): the same keys and placeholders in every language, nothing empty, every key
// the code and the manifest use exists and every key is used, Swiss German spelling and the formal "Sie".
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { manifest } from '../scripts/manifest.mjs';
import { t, useMessages } from '../src/shared/i18n';
import { LOCALES, catalog, getMessage } from './catalog';

const en = catalog('en');
const de = catalog('de');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const code = sources(join(process.cwd(), 'src')).map((path) => readFileSync(path, 'utf8')).join('\n');

/** The message names the code uses: arguments of t(…), and the keys kept in tables (CODE_TEXT, the switches). */
function usedInCode(): Set<string> {
  const used = new Set<string>();
  for (const m of code.matchAll(/\bt\(\s*'([^']+)'/g)) {
    used.add(m[1]!);
  }
  // a quoted name with the prefix of a catalog group (err_, switch_, theme_, …) is a key kept in a table
  const prefixes = new Set(Object.keys(en).filter((k) => k.includes('_')).map((k) => k.split('_')[0]!));
  for (const m of code.matchAll(/'([a-z]+)_([A-Za-z]+)'/g)) {
    if (prefixes.has(m[1]!)) {
      used.add(`${m[1]!}_${m[2]!}`);
    }
  }
  return used;
}

function usedInManifests(): Set<string> {
  const used = new Set<string>();
  for (const target of ['chrome', 'firefox'] as const) {
    for (const m of JSON.stringify(manifest(target, { version: '1.0.0' })).matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)) {
      used.add(m[1]!);
    }
  }
  return used;
}

/** The placeholder names a message's text uses ($NAME$), lower case, sorted. */
function names(text: string): string[] {
  return [...new Set([...text.matchAll(/\$([A-Za-z0-9_]+)\$/g)].map((m) => m[1]!.toLowerCase()))].sort();
}

describe('message catalogs', () => {
  it('German has exactly the keys of English', () => {
    expect(Object.keys(de).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(en).length).toBeGreaterThan(100);
  });

  it('names are valid and unique ignoring case (the browsers look them up case-insensitively)', () => {
    for (const key of Object.keys(en)) {
      expect(key).toMatch(/^[A-Za-z0-9_]+$/);
    }
    expect(new Set(Object.keys(en).map((k) => k.toLowerCase())).size).toBe(Object.keys(en).length);
  });

  for (const locale of LOCALES) {
    it(`${locale}: no empty message; placeholders declared, used and numbered in alphabetical order`, () => {
      for (const [key, m] of Object.entries(catalog(locale))) {
        expect(m.message.trim(), key).not.toBe('');
        expect(m.message, key).toBe(m.message.trim());
        const declared = Object.keys(m.placeholders ?? {}).sort();
        expect(declared.map((n) => n.toLowerCase()), key).toEqual(declared);
        expect(names(m.message), key).toEqual(declared);
        declared.forEach((name, i) => {
          expect(m.placeholders![name]!.content, `${key}.${name}`).toBe(`$${i + 1}`);
        });
        // a dollar sign is a placeholder ($NAME$) or written as $$
        expect(m.message.replace(/\$[A-Za-z0-9_]+\$/g, '').replace(/\$\$/g, ''), key).not.toContain('$');
      }
    });
  }

  it('every message has the same placeholders in English and German', () => {
    for (const key of Object.keys(en)) {
      expect(Object.keys(de[key]!.placeholders ?? {}).sort(), key)
        .toEqual(Object.keys(en[key]!.placeholders ?? {}).sort());
    }
  });

  it('every key the code and the manifests use exists, and every key is used', () => {
    const used = new Set([...usedInCode(), ...usedInManifests()]);
    expect(used.size).toBeGreaterThan(100);
    for (const key of used) {
      expect(en, key).toHaveProperty(key);
    }
    for (const key of Object.keys(en)) {
      expect(used.has(key), `unused: ${key}`).toBe(true);
    }
  });

  it('the manifests take name, description and the command from the catalog; their lengths fit the stores', () => {
    for (const target of ['chrome', 'firefox'] as const) {
      const m = manifest(target, { version: '1.0.0' });
      expect(m.default_locale).toBe('en');
      expect(m.name).toBe('__MSG_extName__');
      expect(m.description).toBe('__MSG_extDescription__');
    }
    for (const locale of LOCALES) {
      const c = catalog(locale);
      expect(c.extName!.message.length).toBeLessThanOrEqual(75);
      expect(c.extDescription!.message.length).toBeLessThanOrEqual(132);
      expect(c.locale!.message).toBe(locale);
    }
  });

  it('German: Swiss spelling (no "ß"), the formal "Sie", the app\'s terms', () => {
    const all = Object.values(de).map((m) => m.message).join('\n');
    expect(all).not.toContain('ß');
    expect(all).not.toMatch(/\b(du|dich|dir|dein\w*)\b/i);
    expect(all).not.toMatch(/Passphrase|Vault|Pairing/);
    expect(de.view_lockedDetail!.message).toContain('Master-Passwort');
    expect(de.ready_lockedOther!.message).toContain('Tresore');
  });

  it('t fills the placeholders by name, in any order, in both languages', () => {
    useMessages(getMessage('en'));
    expect(t('confirm_fill', { to: 'b.example', from: 'a.example' })).toBe('Fill the login of a.example into b.example?');
    expect(t('lookalike_detail', { site: 'github.com', page: 'g1thub.com' })).toContain(
      'You saved a login for github.com; this page is g1thub.com.');
    useMessages(getMessage('de'));
    expect(t('confirm_fill', { to: 'b.example', from: 'a.example' })).toBe(
      'Das Login von a.example in b.example ausfüllen?');
    expect(t('attemptsLeftOther', { count: 2 })).toBe('Noch 2 Versuche.');
    expect(t('lookalike_detail', { site: 'github.com', page: 'g1thub.com' })).toBe('Sie haben ein Login für '
      + 'github.com gespeichert; diese Seite ist g1thub.com. Hatchlock füllt hier nichts aus. Wenn Sie zu github.com '
      + 'möchten, geben Sie die Adresse selbst ein.');
  });
});
