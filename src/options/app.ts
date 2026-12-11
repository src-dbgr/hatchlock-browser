/**
 * The options page: the switches, the appearance, the keyboard shortcut and *Disconnect this browser*. It stores
 * only the settings object (shared/settings.ts) and never sees a secret, a candidate or a page. The inline menu's
 * switch also asks for (and gives back) the optional permission to access websites. The only request it
 * sends to the background is `disconnect` (background/wiring.ts accepts nothing else from it). Every text is set
 * with textContent.
 */

import type { Request, Response } from '../shared/messages';
import { INLINE_MENU_ORIGINS, applyTheme, loadSettings, saveSettings, type PermissionsApi, type Settings,
  type SettingsArea, type Switch, type Theme } from '../shared/settings';

export interface Command {
  readonly name?: string | undefined;
  readonly shortcut?: string | undefined;
}

export interface OptionsPageOptions {
  readonly root: HTMLElement;
  readonly doc: Document;
  readonly area: SettingsArea;
  /** `permissions`: the inline menu's optional access to websites. */
  readonly permissions: PermissionsApi;
  readonly send: (request: Request) => Promise<Response>;
  /** `commands.getAll`. */
  readonly commands: () => Promise<readonly Command[]>;
  readonly target: 'chrome' | 'firefox';
  /**
   * Opens the browser's shortcut settings, where the browser lets an extension do that (Firefox:
   * `commands.openShortcutSettings`); null where it does not, and the page only explains the way.
   */
  readonly openShortcuts: (() => Promise<void>) | null;
}

/** The command that opens the popup (manifest: `_execute_action`). */
const OPEN_COMMAND = '_execute_action';

interface SwitchText {
  readonly name: Switch;
  readonly label: string;
  readonly hint: string;
}

const NOW: readonly SwitchText[] = [
  { name: 'fillLogins', label: 'Fill logins',
    hint: 'Fill writes the username and password of a login into the page when you click it in the popup.' },
  { name: 'fillCodes', label: 'Fill one-time codes',
    hint: 'Fill code writes the current one-time code into the page\'s code field. Copy code is not affected.' },
];

const INLINE: SwitchText = { name: 'inlineMenu', label: 'Menu inside the page',
  hint: 'A small Hatchlock button next to the login field you click into. The button never fills: it opens '
    + 'Hatchlock (the popup, or a small Hatchlock window), where you choose the login. Turning it on asks the '
    + 'browser for permission to access the websites you visit (http and https), because the button has to be '
    + 'added to their pages; Hatchlock reads nothing else there. Turning it off gives that permission back. It '
    + 'appears in pages you open or reload after turning it on.' };

const LATER: readonly SwitchText[] = [
  { name: 'copyCodeAfterFill', label: 'Copy the one-time code after filling a login',
    hint: 'Hatchlock copies the login\'s code to the clipboard after the fill.' },
  { name: 'cards', label: 'Cards', hint: 'Offer payment cards for card forms.' },
  { name: 'identities', label: 'Identities', hint: 'Offer names and addresses for address forms.' },
];

const THEME_TEXT: readonly { readonly theme: Theme; readonly label: string }[] = [
  { theme: 'auto', label: 'Automatic (follows the system)' },
  { theme: 'dark', label: 'Dark' },
  { theme: 'light', label: 'Light' },
];

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, text?: string, className?: string):
  HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (text !== undefined) {
    node.textContent = text;
  }
  if (className !== undefined) {
    node.className = className;
  }
  return node;
}

export class OptionsPage {
  private settings: Settings | null = null;
  /** Whether the inline menu's permission is granted (asked at start and after every change). */
  private granted = false;
  /** Why the inline menu is off although it was asked for: the browser refused, or the permission was removed. */
  private inlineProblem: 'denied' | null = null;
  private status = '';
  private shortcut: string | null | undefined = undefined;
  private shortcutProblem = false;
  private confirmingDisconnect = false;
  private disconnectText = '';
  private busy = false;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly options: OptionsPageOptions) {
  }

  async start(): Promise<void> {
    this.settings = await loadSettings(this.options.area);
    this.granted = await this.hasPermission();
    applyTheme(this.options.doc, this.settings.theme);
    try {
      const command = (await this.options.commands()).find((c) => c.name === OPEN_COMMAND);
      this.shortcut = command?.shortcut === undefined || command.shortcut === '' ? null : command.shortcut;
    } catch {
      this.shortcut = undefined;
    }
    this.render();
  }

  private async hasPermission(): Promise<boolean> {
    try {
      return await this.options.permissions.contains({ origins: [...INLINE_MENU_ORIGINS] });
    } catch {
      return false;
    }
  }

  /** The permission changed outside this page (the browser's extension settings): shows the real state. */
  async permissionsChanged(): Promise<void> {
    this.granted = await this.hasPermission();
    this.render();
  }

  /**
   * The inline menu's switch. Turning it on asks for the permission to access websites: the request must be made
   * in the click's own task (the browsers require a user action), so it is made before anything is awaited. Only if
   * the browser grants it is the setting saved; the background then registers the content script. Turning it off
   * saves the setting and gives the permission back.
   */
  private toggleInline(on: boolean): void {
    if (on) {
      let asked: Promise<boolean>;
      try {
        asked = this.options.permissions.request({ origins: [...INLINE_MENU_ORIGINS] });
      } catch {
        asked = Promise.resolve(false);
      }
      void asked.catch(() => false).then(async (granted) => {
        this.granted = granted || await this.hasPermission();
        this.inlineProblem = this.granted ? null : 'denied';
        if (this.granted) {
          await this.change({ inlineMenu: true });
        } else {
          this.status = '';
          this.render();
        }
      });
    } else {
      this.inlineProblem = null;
      void this.change({ inlineMenu: false }).then(async () => {
        try {
          await this.options.permissions.remove({ origins: [...INLINE_MENU_ORIGINS] });
        } catch {
          // the setting is off and the background unregisters the script; the permission stays until removed
        }
        await this.permissionsChanged();
      });
    }
  }

  /** Saves a change, one at a time, each on top of the last; on failure the page shows what is stored. */
  private change(patch: Partial<Omit<Settings, 'version'>>): Promise<void> {
    this.saving = this.saving.then(() => this.save(patch));
    return this.saving;
  }

  private async save(patch: Partial<Omit<Settings, 'version'>>): Promise<void> {
    try {
      this.settings = await saveSettings(this.options.area, { ...(this.settings ?? await loadSettings(this.options.area)),
        ...patch });
      this.status = 'Saved.';
    } catch {
      this.settings = await loadSettings(this.options.area);
      this.status = 'The settings could not be saved.';
    }
    applyTheme(this.options.doc, this.settings.theme);
    this.render();
  }

  // ------------------------------------------------------------------ rendering

  render(): void {
    const { root, doc } = this.options;
    const settings = this.settings;
    root.replaceChildren();
    root.append(el(doc, 'h1', 'Hatchlock settings'));
    if (settings === null) {
      root.append(el(doc, 'p', 'Loading…', 'muted'));
      return;
    }
    const status = el(doc, 'p', this.status, 'status');
    status.setAttribute('role', 'status');
    root.append(status);

    root.append(this.switches(settings, 'Filling', NOW));
    root.append(this.inline(settings));
    const later = this.switches(settings, 'Coming later', LATER);
    later.insertBefore(el(doc, 'p', 'These features are not in this version yet. Your choice is saved now and '
      + 'applies when they arrive.', 'muted'), later.children[1] ?? null);
    root.append(later, this.appearance(settings), this.shortcutSection(), this.connection());
  }

  private switches(settings: Settings, title: string, list: readonly SwitchText[]): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'fieldset');
    section.append(el(doc, 'legend', title));
    for (const s of list) {
      const id = `switch-${s.name}`;
      const row = el(doc, 'div', undefined, 'option');
      const input = el(doc, 'input');
      input.type = 'checkbox';
      input.id = id;
      input.name = s.name;
      input.checked = settings[s.name];
      const label = el(doc, 'label', s.label);
      label.htmlFor = id;
      const hint = el(doc, 'span', s.hint, 'hint');
      hint.id = `${id}-hint`;
      input.setAttribute('aria-describedby', hint.id);
      input.addEventListener('change', () => {
        if (s.name === 'inlineMenu') {
          this.toggleInline(input.checked);
        } else {
          void this.change({ [s.name]: input.checked });
        }
      });
      row.append(input, label, hint);
      section.append(row);
    }
    return section;
  }

  private inline(settings: Settings): HTMLElement {
    const doc = this.options.doc;
    const section = this.switches(settings, 'Inside the page', [INLINE]);
    const input = section.querySelector<HTMLInputElement>('input[type=checkbox]');
    if (input !== null) {
      // in effect only with the permission; the switch shows what is in effect
      input.checked = settings.inlineMenu && this.granted;
    }
    let text: string | null = null;
    if (this.inlineProblem === 'denied') {
      text = 'The browser did not grant the permission to access websites, so the menu inside the page stays off.';
    } else if (settings.inlineMenu && !this.granted) {
      text = 'The menu inside the page is off: Hatchlock no longer has the permission to access websites (it was '
        + 'removed in the browser\'s extension settings). Turn the menu on to grant it again.';
    }
    if (text !== null) {
      const p = el(doc, 'p', text, 'notice');
      p.id = 'inline-problem';
      p.setAttribute('role', 'status');
      section.append(p);
      input?.setAttribute('aria-describedby', `${input.getAttribute('aria-describedby') ?? ''} inline-problem`.trim());
    }
    section.append(el(doc, 'p', 'From the login field, Alt+Down moves to the button and Escape hides it. The '
      + 'keyboard shortcut below opens Hatchlock without it.', 'muted'));
    return section;
  }

  private appearance(settings: Settings): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'fieldset');
    section.append(el(doc, 'legend', 'Appearance'));
    for (const t of THEME_TEXT) {
      const id = `theme-${t.theme}`;
      const row = el(doc, 'div', undefined, 'option');
      const input = el(doc, 'input');
      input.type = 'radio';
      input.name = 'theme';
      input.id = id;
      input.value = t.theme;
      input.checked = settings.theme === t.theme;
      input.addEventListener('change', () => {
        if (input.checked) {
          void this.change({ theme: t.theme });
        }
      });
      const label = el(doc, 'label', t.label);
      label.htmlFor = id;
      row.append(input, label);
      section.append(row);
    }
    section.append(el(doc, 'p', 'Applies to the popup and to this page.', 'muted'));
    return section;
  }

  private shortcutSection(): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'section');
    section.setAttribute('aria-labelledby', 'shortcut-title');
    const title = el(doc, 'h2', 'Keyboard shortcut');
    title.id = 'shortcut-title';
    section.append(title);
    const current = el(doc, 'p');
    if (this.shortcut === undefined) {
      current.textContent = 'The browser did not report the shortcut.';
    } else if (this.shortcut === null) {
      current.textContent = 'Open Hatchlock: no shortcut set.';
    } else {
      current.append('Open Hatchlock: ', el(doc, 'kbd', this.shortcut, 'shortcut'));
    }
    section.append(current);
    section.append(el(doc, 'p', 'The shortcut only opens the popup; it never fills anything.', 'muted'));
    section.append(el(doc, 'p', this.options.target === 'firefox'
      ? 'To change it: open Add-ons and themes (about:addons), click the gear button, then Manage Extension '
        + 'Shortcuts.'
      : 'To change it: open chrome://extensions/shortcuts (in Edge edge://extensions/shortcuts) in the address '
        + 'bar and set the shortcut for Hatchlock.'));
    const open = this.options.openShortcuts;
    if (open !== null) {
      const b = el(doc, 'button', 'Change shortcut');
      b.type = 'button';
      b.addEventListener('click', () => {
        open().then(() => {
          this.shortcutProblem = false;
        }, () => {
          this.shortcutProblem = true;
          this.render();
        });
      });
      const actions = el(doc, 'div', undefined, 'actions');
      actions.append(b);
      section.append(actions);
    }
    if (this.shortcutProblem) {
      section.append(el(doc, 'p', 'The browser did not open its shortcut settings. Follow the steps above.',
        'muted'));
    }
    return section;
  }

  private connection(): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'section');
    section.setAttribute('aria-labelledby', 'connection-title');
    const title = el(doc, 'h2', 'Connection');
    title.id = 'connection-title';
    section.append(title);
    section.append(el(doc, 'p', 'Disconnecting deletes this browser\'s key and tells Hatchlock to remove the '
      + 'pairing. You will need a new code to connect again.', 'muted'));
    const actions = el(doc, 'div', undefined, 'actions');
    if (this.confirmingDisconnect) {
      section.append(el(doc, 'p', 'Disconnect this browser from Hatchlock?'));
      const yes = el(doc, 'button', 'Disconnect', 'danger');
      yes.type = 'button';
      yes.addEventListener('click', () => {
        this.confirmingDisconnect = false;
        void this.disconnect();
      });
      const no = el(doc, 'button', 'Cancel');
      no.type = 'button';
      no.addEventListener('click', () => {
        this.confirmingDisconnect = false;
        this.render();
      });
      actions.append(yes, no);
    } else {
      const b = el(doc, 'button', 'Disconnect this browser', 'danger');
      b.type = 'button';
      b.addEventListener('click', () => {
        this.confirmingDisconnect = true;
        this.disconnectText = '';
        this.render();
      });
      actions.append(b);
    }
    section.append(actions);
    if (this.disconnectText !== '') {
      const p = el(doc, 'p', this.disconnectText, 'notice');
      p.setAttribute('role', 'status');
      section.append(p);
    }
    return section;
  }

  private async disconnect(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      const outcome = (await this.options.send({ type: 'disconnect' })).outcome;
      if (outcome?.kind === 'done') {
        this.disconnectText = 'This browser is disconnected from Hatchlock.';
      } else if (outcome?.kind === 'disconnected-locally') {
        this.disconnectText = 'This browser forgot its connection. If it was connected, Hatchlock could not be '
          + 'told: remove the pairing there (Settings, Browser extension).';
      } else {
        this.disconnectText = 'Disconnecting failed. Try again from the popup.';
      }
    } catch {
      this.disconnectText = 'The extension could not reach its background. Reload this page and try again.';
    } finally {
      this.busy = false;
    }
    this.render();
  }
}
