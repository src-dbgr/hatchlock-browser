import { describe, expect, it, vi } from 'vitest';
import { targetTab } from '../src/popup/target';

describe('the popup\'s tab', () => {
  it('the toolbar popup: the active tab of its window', async () => {
    const active = vi.fn(async () => 12);
    expect(await targetTab('', active)).toBe(12);
    expect(await targetTab('', async () => undefined)).toBe(-1);
  });

  it('the extension window of the inline menu: the tab named in its URL, never the active tab', async () => {
    const active = vi.fn(async () => 12);
    expect(await targetTab('?tab=7&t=AAAAAAAAAAAAAAAAAAAAAA', active)).toBe(7);
    expect(active).not.toHaveBeenCalled();
  });

  for (const search of ['?tab=', '?tab=-1', '?tab=1.5', '?tab=7x', '?tab=1e3', '?tab=9999999999999999']) {
    it(`a malformed tab id (${search}) names no tab`, async () => {
      expect(await targetTab(search, async () => 12)).toBe(-1);
    });
  }
});
