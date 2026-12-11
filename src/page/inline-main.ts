/**
 * The inline menu's content script (registered by the background only while the menu is on and the permission to
 * access websites is granted; top frame only). It sends one kind of message, `inline-open`, and receives nothing
 * but the answer to it. It reads no storage: it stops when the settings change to off, as `storage.onChanged`
 * reports it.
 */

import { extensionApi } from '../shared/env';
import type { InlineOpenRequest } from '../shared/messages';
import { SETTINGS_KEY, parseSettings } from '../shared/settings';
import { InlineMenu } from './inline';

function main(): void {
  let api: typeof chrome;
  try {
    api = extensionApi();
  } catch {
    return;
  }
  const menu: InlineMenu = new InlineMenu({
    win: window,
    doc: document,
    now: () => performance.now(),
    send: async (anchor) => {
      if (api.runtime.id === undefined) {
        menu.stop(); // the extension was updated, reloaded or removed: this script is an orphan
        return null;
      }
      const request: InlineOpenRequest = { type: 'inline-open', anchor };
      return api.runtime.sendMessage<InlineOpenRequest, unknown>(request);
    },
  });
  if (!menu.start()) {
    return;
  }
  api.storage.onChanged.addListener((changes, area) => {
    const change = changes[SETTINGS_KEY];
    if (area === 'local' && change !== undefined && !parseSettings(change.newValue).inlineMenu) {
      menu.stop();
    }
  });
}

main();
