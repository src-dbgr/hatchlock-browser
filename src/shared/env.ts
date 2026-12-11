/** The build target, set by the build (scripts/build.mjs) and by the tests (vitest.config.ts). */
declare const __TARGET__: 'chrome' | 'firefox';

export const TARGET: 'chrome' | 'firefox' = __TARGET__;

/** The host name of the relay's native messaging manifest (registered by the app, concept 10.2). */
export const NATIVE_HOST = 'app.hatchlock.bridge';

/**
 * The extension API: `browser` in Firefox (promises), `chrome` in Chromium browsers (promises in MV3). Both are
 * used through the shape of `chrome`.
 */
export function extensionApi(): typeof chrome {
  const g = globalThis as { browser?: typeof chrome; chrome?: typeof chrome };
  const api = TARGET === 'firefox' ? (g.browser ?? g.chrome) : g.chrome;
  if (api === undefined) {
    throw new Error('no extension API');
  }
  return api;
}
