/**
 * The options page: the switches, the appearance, the keyboard shortcut and *Disconnect this browser*. It stores
 * only the settings object (shared/settings.ts) and never sees a secret, a candidate or a page. The inline menu's
 * switch also asks for (and gives back) the optional permission to access websites. The only request it
 * sends to the background is `disconnect` (background/wiring.ts accepts nothing else from it). Every text is set
 * with textContent.
 */

import { t, type MessageKey } from '../shared/i18n';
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
  readonly label: MessageKey;
  readonly hint: MessageKey;
}

const NOW: readonly SwitchText[] = [
  { name: 'fillLogins', label: 'switch_fillLogins', hint: 'switch_fillLoginsHint' },
  { name: 'fillCodes', label: 'switch_fillCodes', hint: 'switch_fillCodesHint' },
  { name: 'copyCodeAfterFill', label: 'switch_copyCodeAfterFill', hint: 'switch_copyCodeAfterFillHint' },
];

const INLINE: SwitchText = { name: 'inlineMenu', label: 'switch_inlineMenu', hint: 'switch_inlineMenuHint' };

const LATER: readonly SwitchText[] = [
  { name: 'cards', label: 'switch_cards', hint: 'switch_cardsHint' },
  { name: 'identities', label: 'switch_identities', hint: 'switch_identitiesHint' },
];

const THEME_TEXT: readonly { readonly theme: Theme; readonly label: MessageKey }[] = [
  { theme: 'auto', label: 'theme_auto' },
  { theme: 'dark', label: 'theme_dark' },
  { theme: 'light', label: 'theme_light' },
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
  /** The id of the element to focus after the next render (a confirmation that opened or closed). */
  private pendingFocus: string | null = null;
  private readonly content: HTMLElement;
  /** A persistent live region: what a change did (saved, refused, disconnected) is announced from here. */
  private readonly live: HTMLElement;

  constructor(private readonly options: OptionsPageOptions) {
    const { root, doc } = options;
    this.content = el(doc, 'div');
    this.live = el(doc, 'div', undefined, 'sr-only');
    this.live.setAttribute('role', 'status');
    root.replaceChildren(this.content, this.live);
  }

  /** Announces `text` to screen readers (it is also shown on the page). */
  private announce(text: string): void {
    if (text !== '') {
      this.live.textContent = text;
    }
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
          this.announce(t('inline_denied'));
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
      this.status = t('options_saved');
    } catch {
      this.settings = await loadSettings(this.options.area);
      this.status = t('options_saveFailed');
    }
    applyTheme(this.options.doc, this.settings.theme);
    this.render();
    this.announce(this.status);
  }

  // ------------------------------------------------------------------ rendering

  /**
   * Renders the page again. The keyboard focus stays on the control that had it (found again by its id), or moves
   * where a confirmation asks for it; it is never dropped to the document.
   */
  render(): void {
    const { doc } = this.options;
    const root = this.content;
    const active = doc.activeElement;
    const previous = active !== null && root.contains(active) && active.id !== '' ? active.id : null;
    this.renderContent(root);
    const wanted = this.pendingFocus ?? previous;
    this.pendingFocus = null;
    if (wanted !== null) {
      doc.getElementById(wanted)?.focus();
    }
  }

  private renderContent(root: HTMLElement): void {
    const doc = this.options.doc;
    const settings = this.settings;
    root.replaceChildren();
    root.append(el(doc, 'h1', t('options_title')));
    if (settings === null) {
      root.append(el(doc, 'p', t('options_loading'), 'muted'));
      return;
    }
    // shown here; announced through the live region (announce)
    root.append(el(doc, 'p', this.status, 'status'));

    root.append(this.switches(settings, t('options_filling'), NOW));
    root.append(this.inline(settings));
    const later = this.switches(settings, t('options_later'), LATER);
    later.insertBefore(el(doc, 'p', t('options_laterNote'), 'muted'), later.children[1] ?? null);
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
      const label = el(doc, 'label', t(s.label));
      label.htmlFor = id;
      const hint = el(doc, 'span', t(s.hint), 'hint');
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
    const section = this.switches(settings, t('options_inside'), [INLINE]);
    const input = section.querySelector<HTMLInputElement>('input[type=checkbox]');
    if (input !== null) {
      // in effect only with the permission; the switch shows what is in effect
      input.checked = settings.inlineMenu && this.granted;
    }
    let text: string | null = null;
    if (this.inlineProblem === 'denied') {
      text = t('inline_denied');
    } else if (settings.inlineMenu && !this.granted) {
      text = t('inline_removed');
    }
    if (text !== null) {
      const p = el(doc, 'p', text, 'notice');
      p.id = 'inline-problem';
      section.append(p);
      input?.setAttribute('aria-describedby', `${input.getAttribute('aria-describedby') ?? ''} inline-problem`.trim());
    }
    section.append(el(doc, 'p', t('inline_keys'), 'muted'));
    return section;
  }

  private appearance(settings: Settings): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'fieldset');
    section.append(el(doc, 'legend', t('appearance_title')));
    for (const option of THEME_TEXT) {
      const id = `theme-${option.theme}`;
      const row = el(doc, 'div', undefined, 'option');
      const input = el(doc, 'input');
      input.type = 'radio';
      input.name = 'theme';
      input.id = id;
      input.value = option.theme;
      input.checked = settings.theme === option.theme;
      input.addEventListener('change', () => {
        if (input.checked) {
          void this.change({ theme: option.theme });
        }
      });
      const label = el(doc, 'label', t(option.label));
      label.htmlFor = id;
      row.append(input, label);
      section.append(row);
    }
    section.append(el(doc, 'p', t('appearance_note'), 'muted'));
    return section;
  }

  private shortcutSection(): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'section');
    section.setAttribute('aria-labelledby', 'shortcut-title');
    const title = el(doc, 'h2', t('shortcut_title'));
    title.id = 'shortcut-title';
    section.append(title);
    const current = el(doc, 'p');
    if (this.shortcut === undefined) {
      current.textContent = t('shortcut_unknown');
    } else if (this.shortcut === null) {
      current.textContent = t('shortcut_none');
    } else {
      current.append(`${t('shortcut_label')} `, el(doc, 'kbd', this.shortcut, 'shortcut'));
    }
    section.append(current);
    section.append(el(doc, 'p', t('shortcut_onlyOpens'), 'muted'));
    section.append(el(doc, 'p', this.options.target === 'firefox' ? t('shortcut_howFirefox') : t('shortcut_howChrome')));
    const open = this.options.openShortcuts;
    if (open !== null) {
      const b = el(doc, 'button', t('shortcut_change'));
      b.id = 'shortcut-change';
      b.type = 'button';
      b.addEventListener('click', () => {
        open().then(() => {
          this.shortcutProblem = false;
        }, () => {
          this.shortcutProblem = true;
          this.render();
          this.announce(t('shortcut_failed'));
        });
      });
      const actions = el(doc, 'div', undefined, 'actions');
      actions.append(b);
      section.append(actions);
    }
    if (this.shortcutProblem) {
      section.append(el(doc, 'p', t('shortcut_failed'), 'muted'));
    }
    return section;
  }

  private connection(): HTMLElement {
    const doc = this.options.doc;
    const section = el(doc, 'section');
    section.setAttribute('aria-labelledby', 'connection-title');
    const title = el(doc, 'h2', t('connection_title'));
    title.id = 'connection-title';
    section.append(title);
    section.append(el(doc, 'p', t('connection_explain'), 'muted'));
    const actions = el(doc, 'div', undefined, 'actions');
    if (this.confirmingDisconnect) {
      const question = el(doc, 'p', t('connection_confirm'));
      question.id = 'disconnect-question';
      section.append(question);
      const yes = el(doc, 'button', t('action_disconnect'), 'danger');
      yes.id = 'disconnect-yes';
      yes.setAttribute('aria-describedby', question.id);
      yes.type = 'button';
      yes.addEventListener('click', () => {
        this.confirmingDisconnect = false;
        void this.disconnect();
      });
      const no = el(doc, 'button', t('common_cancel'));
      no.id = 'disconnect-cancel';
      no.type = 'button';
      no.addEventListener('click', () => {
        this.confirmingDisconnect = false;
        this.pendingFocus = 'disconnect';
        this.render();
      });
      actions.append(yes, no);
    } else {
      const b = el(doc, 'button', t('action_disconnectBrowser'), 'danger');
      b.id = 'disconnect';
      b.type = 'button';
      b.addEventListener('click', () => {
        this.confirmingDisconnect = true;
        this.disconnectText = '';
        this.pendingFocus = 'disconnect-yes';
        this.render();
      });
      actions.append(b);
    }
    section.append(actions);
    if (this.disconnectText !== '') {
      section.append(el(doc, 'p', this.disconnectText, 'notice'));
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
        this.disconnectText = t('notice_disconnected');
      } else if (outcome?.kind === 'disconnected-locally') {
        this.disconnectText = t('options_disconnectedLocally');
      } else {
        this.disconnectText = t('options_disconnectFailed');
      }
    } catch {
      this.disconnectText = t('options_noBackground');
    } finally {
      this.busy = false;
    }
    // the confirmation's buttons are gone: the focus goes back to the button that starts it
    this.pendingFocus = 'disconnect';
    this.render();
    this.announce(this.disconnectText);
  }
}
