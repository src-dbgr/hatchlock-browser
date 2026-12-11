/**
 * The tab the popup works for. The toolbar popup works for the active tab of its window. The extension window that
 * the inline menu opens (background/inline.ts) names its tab in its URL, `popup.html?tab=<id>&t=<token>`; the
 * background admits that window's requests only with exactly the URL it opened it with, and its `view` only for
 * that tab, so a wrong or forged id here gets nothing.
 */
export async function targetTab(search: string, activeTab: () => Promise<number | undefined>): Promise<number> {
  const params = new URLSearchParams(search);
  const named = params.get('tab');
  if (named !== null) {
    return /^\d{1,15}$/.test(named) ? Number(named) : -1;
  }
  return (await activeTab()) ?? -1;
}
