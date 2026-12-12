/**
 * The extension's settings: one typed, versioned object in `storage.local` (never `storage.sync`, so settings stay
 * with this browser profile like the pairing). It holds switches and the appearance only, never a secret, a
 * candidate or a URL. Whatever is read is validated: an unknown version, a value of the wrong type or an unknown
 * choice falls back to the default, and unknown keys are dropped.
 *
 * `storage.local` is reachable by the extension's content scripts, and while the inline menu is on one runs in
 * every http(s) page: a compromised page renderer could read or change these settings. So no setting may weaken a
 * security check. None does: the switches can only turn a feature off (the fills, cards, identities, the inline
 * menu) or on where the feature still needs the user's click in the extension's own UI and, for the inline menu, a
 * permission the browser grants only on the user's own click; the theme changes colours. Secrets and the pairing are
 * not here
 * (bridge/pairing-store.ts).
 */

export type Theme = 'auto' | 'dark' | 'light';

export interface Settings {
  readonly version: 2;
  /** *Fill* writes username and password into the page. Off: the background refuses (FILL_LOGINS_OFF). */
  readonly fillLogins: boolean;
  /** *Fill code* writes the one-time code into the page. Off: the background refuses (FILL_CODES_OFF). */
  readonly fillCodes: boolean;
  /**
   * The small Hatchlock button next to login fields (concept 7.4). Off by default: it needs the optional permission
   * to access websites, which the options page asks for when the user turns it on. It takes effect only while that
   * permission is granted (`inlineMenuActive`).
   */
  readonly inlineMenu: boolean;
  /**
   * After *Fill* of a login with a one-time code, the background asks the app to copy that code (the app clears the
   * clipboard after 20 s). Off by default. Needs `fillCodes`; a `site` match only with the fill's confirmation.
   */
  readonly copyCodeAfterFill: boolean;
  /**
   * Offer payment cards on https pages with a payment form (concept 5.7). On by default: a card is still filled only
   * on the user's click, only into fields marked for it, and a card protected in Hatchlock (new cards are) needs the
   * master passphrase in the app. Off: the background asks the app for no card and refuses a fill (CARDS_OFF).
   */
  readonly cards: boolean;
  /**
   * Offer identities on pages with an address or contact form. On by default. Off: the background asks the app for no
   * identity and refuses a fill (IDENTITIES_OFF).
   */
  readonly identities: boolean;
  /** `auto` follows the system's `prefers-color-scheme`. */
  readonly theme: Theme;
}

export const SETTINGS_VERSION = 2;

/** The key in `storage.local`. */
export const SETTINGS_KEY = 'settings';

/**
 * The key in `storage.local` where the background writes whether the inline menu is in effect (on and permitted),
 * after every change of either. The menu's content scripts in open pages remove their button when it turns false.
 */
export const INLINE_ACTIVE_KEY = 'inlineMenuActive';

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  version: 2,
  fillLogins: true,
  fillCodes: true,
  inlineMenu: false,
  copyCodeAfterFill: false,
  cards: true,
  identities: true,
  theme: 'auto',
});

export type Switch = Exclude<keyof Settings, 'version' | 'theme'>;

export const SWITCHES: readonly Switch[] = ['fillLogins', 'fillCodes', 'inlineMenu', 'copyCodeAfterFill', 'cards',
  'identities'];

export const THEMES: readonly Theme[] = ['auto', 'dark', 'light'];

function isTheme(value: unknown): value is Theme {
  return typeof value === 'string' && (THEMES as readonly string[]).includes(value);
}

/** The settings in a stored value; the defaults for anything missing, malformed or of another version. */
export function parseSettings(value: unknown): Settings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_SETTINGS;
  }
  // own properties only: nothing inherited counts
  const own = (name: string): unknown => (Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name]
    : undefined);
  const version = own('version');
  if (version !== SETTINGS_VERSION && version !== 1) {
    return DEFAULT_SETTINGS;
  }
  const bool = (name: Switch): boolean => {
    const b = own(name);
    return typeof b === 'boolean' ? b : DEFAULT_SETTINGS[name];
  };
  const theme = own('theme');
  return {
    version: 2,
    fillLogins: bool('fillLogins'),
    fillCodes: bool('fillCodes'),
    // version 1 stored the old default (on) for a menu that did not exist yet: never the user's consent to it
    inlineMenu: version === 1 ? false : bool('inlineMenu'),
    copyCodeAfterFill: bool('copyCodeAfterFill'),
    cards: bool('cards'),
    identities: bool('identities'),
    theme: isTheme(theme) ? theme : DEFAULT_SETTINGS.theme,
  };
}

/** The origins the inline menu needs (the manifest's `optional_host_permissions`). */
export const INLINE_MENU_ORIGINS: readonly string[] = Object.freeze(['http://*/*', 'https://*/*']);

/** The part of `permissions` the inline menu uses. */
export interface PermissionsApi {
  contains(permissions: { origins: string[] }): Promise<boolean>;
  request(permissions: { origins: string[] }): Promise<boolean>;
  remove(permissions: { origins: string[] }): Promise<boolean>;
}

/** Whether the inline menu is in effect: turned on and its permission granted. False if asking fails. */
export async function inlineMenuActive(settings: Settings, permissions: Pick<PermissionsApi, 'contains'>):
  Promise<boolean> {
  if (!settings.inlineMenu) {
    return false;
  }
  try {
    return await permissions.contains({ origins: [...INLINE_MENU_ORIGINS] });
  } catch {
    return false;
  }
}

/** The part of `storage.local` the settings use. */
export interface SettingsArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

/** Reads the settings; the defaults if reading fails. */
export async function loadSettings(area: SettingsArea): Promise<Settings> {
  try {
    const items = await area.get(SETTINGS_KEY);
    return parseSettings(items[SETTINGS_KEY]);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** Writes the settings, validated again, so only the known keys and values are ever stored. */
export async function saveSettings(area: SettingsArea, settings: Settings): Promise<Settings> {
  const clean = parseSettings(settings);
  await area.set({ [SETTINGS_KEY]: clean });
  return clean;
}

/** Applies the appearance to a document: `data-theme` on the root element, absent for `auto`. */
export function applyTheme(doc: Document, theme: Theme): void {
  if (theme === 'auto') {
    doc.documentElement.removeAttribute('data-theme');
  } else {
    doc.documentElement.setAttribute('data-theme', theme);
  }
}
