/**
 * The texts of the popup, the options page and the inline menu, through the browser's own i18n
 * (`_locales/<lang>/messages.json`, `i18n.getMessage`): the browser picks the catalog of its UI language and falls
 * back to English (`default_locale`). English is the source catalog; its keys and placeholders type `t`.
 *
 * Placeholders are named (`$HOST$` in the text, `placeholders.host` in the catalog). `t` takes them as an object;
 * each catalog numbers a message's placeholders in the alphabetical order of their names (`$1`, `$2`, …), which the
 * tests check, so the values are passed to `getMessage` in that order. Plurals are two keys (`…One`, `…Other`):
 * the browser's i18n has no plural rules. Every text is set with textContent, never as markup.
 */

import type en from '../../static/_locales/en/messages.json';
import { extensionApi } from './env';

type Catalog = typeof en;

export type MessageKey = keyof Catalog;

type PlaceholderNames<K extends MessageKey> = Catalog[K] extends { placeholders: infer P } ? Extract<keyof P, string>
  : never;

/** No argument for a message without placeholders; exactly its placeholders otherwise. */
export type MessageArgs<K extends MessageKey> = [PlaceholderNames<K>] extends [never] ? []
  : [values: Record<PlaceholderNames<K>, string | number>];

/** `i18n.getMessage`: the text of a key with its substitutions (`$1`, `$2`, …); '' for an unknown key. */
export type GetMessage = (key: string, substitutions?: string[]) => string;

let source: GetMessage | null = null;

/** Replaces the browser's catalog (tests: a catalog read from disk); null goes back to the browser's. */
export function useMessages(get: GetMessage | null): void {
  source = get;
}

function current(): GetMessage {
  if (source === null) {
    const api = extensionApi();
    source = (key, substitutions) => api.i18n.getMessage(key, substitutions);
  }
  return source;
}

/** The text of `key` in the browser's language, with its placeholders filled in. */
export function t<K extends MessageKey>(key: K, ...args: MessageArgs<K>): string {
  const values = args[0] as Record<string, string | number> | undefined;
  const substitutions = values === undefined ? undefined
    : Object.keys(values).sort().map((name) => String(values[name]));
  const text = current()(key, substitutions);
  return text === '' ? key : text;
}

/** The language of the texts in use (the catalog's own `locale`), for the `lang` attribute. */
export function uiLanguage(): string {
  return t('locale');
}
