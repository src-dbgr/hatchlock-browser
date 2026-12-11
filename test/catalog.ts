// The extension's message catalogs read from disk, with the substitution rules of the browsers' i18n.getMessage, so
// the tests render the UI as the browser would, in English or in German.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GetMessage } from '../src/shared/i18n';

export interface Message {
  readonly message: string;
  readonly description?: string;
  readonly placeholders?: Record<string, { readonly content: string; readonly example?: string }>;
}

export type Locale = 'en' | 'de';
export const LOCALES: readonly Locale[] = ['en', 'de'];

export function catalog(locale: Locale): Record<string, Message> {
  // the tests run from the repository's root (a jsdom test's import.meta.url is not a file URL)
  return JSON.parse(readFileSync(join(process.cwd(), 'static', '_locales', locale, 'messages.json'), 'utf8')) as
    Record<string, Message>;
}

/** getMessage over a catalog: names are case-insensitive; `$NAME$` takes its placeholder's content, then `$1`… */
export function getMessage(locale: Locale): GetMessage {
  const byName = new Map(Object.entries(catalog(locale)).map(([k, v]) => [k.toLowerCase(), v]));
  return (key, substitutions = []) => {
    const m = byName.get(key.toLowerCase());
    if (m === undefined) {
      return '';
    }
    const placeholders = new Map(Object.entries(m.placeholders ?? {}).map(([k, v]) => [k.toLowerCase(), v.content]));
    const withContent = m.message.replace(/\$([a-zA-Z0-9_@]+)\$/g, (all, name: string) =>
      placeholders.get(name.toLowerCase()) ?? all);
    return withContent.replace(/\$(\$|[1-9])/g, (_, c: string) => (c === '$' ? '$' : substitutions[Number(c) - 1] ?? ''));
  };
}
