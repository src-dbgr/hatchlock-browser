import type { Request, Response } from '../shared/messages';
import { TARGET, extensionApi } from '../shared/env';
import { t, uiLanguage } from '../shared/i18n';
import { OptionsPage } from './app';

/** Firefox (137 and later) opens its shortcut settings for the extension; Chromium has no such call. */
interface ShortcutCommands {
  openShortcutSettings?: () => Promise<void>;
}

function main(): void {
  const api = extensionApi();
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
  document.documentElement.lang = uiLanguage();
  document.title = t('options_title');
  const commands = api.commands as typeof api.commands & ShortcutCommands;
  let openShortcuts: (() => Promise<void>) | null;
  if (TARGET === 'firefox') {
    const open = commands.openShortcutSettings;
    openShortcuts = typeof open === 'function' ? () => open.call(commands) : null;
  } else {
    // Chromium lets an extension open its own extensions page in a new tab; if it refuses, the page explains the way
    openShortcuts = async () => {
      await api.tabs.create({ url: 'chrome://extensions/shortcuts' });
    };
  }
  const page = new OptionsPage({
    root,
    doc: document,
    area: api.storage.local,
    permissions: api.permissions,
    send: (request: Request) => api.runtime.sendMessage<Request, Response>(request),
    commands: () => api.commands.getAll(),
    target: TARGET,
    openShortcuts,
  });
  void page.start();
  const changed = (): void => {
    void page.permissionsChanged();
  };
  api.permissions.onAdded.addListener(changed);
  api.permissions.onRemoved.addListener(changed);
}

main();
