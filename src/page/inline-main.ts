/**
 * The inline menu's content script (registered by the background only while the menu is on and the permission to
 * access websites is granted; top frame only). It sends one kind of message, `inline-open`, and receives nothing
 * but the answer to it. It reads no storage: it stops, taking its button away, when `storage.onChanged` reports the
 * menu turned off or no longer in effect (the background writes that after the permission was removed, too).
 */

import { extensionApi } from '../shared/env';
import type { InlineOpenRequest } from '../shared/messages';
import { INLINE_ACTIVE_KEY, SETTINGS_KEY, parseSettings } from '../shared/settings';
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
    send: async () => {
      if (api.runtime.id === undefined) {
        menu.stop(); // the extension was updated, reloaded or removed: this script is an orphan
        return null;
      }
      const request: InlineOpenRequest = { type: 'inline-open' };
      return api.runtime.sendMessage<InlineOpenRequest, unknown>(request);
    },
  });
  if (!menu.start()) {
    return;
  }
  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') {
      return;
    }
    const settings = changes[SETTINGS_KEY];
    const active = changes[INLINE_ACTIVE_KEY];
    if ((settings !== undefined && !parseSettings(settings.newValue).inlineMenu)
      || (active !== undefined && active.newValue !== true)) {
      menu.stop();
    }
  });
}

main();
