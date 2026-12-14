export const GECKO_ID: string;
export const PERMISSIONS: readonly string[];
export const CHROME_PERMISSIONS: readonly string[];
export const OPTIONAL_HOST_PERMISSIONS: readonly string[];
export function devKey(root: URL): string;
export function manifest(target: 'chrome' | 'firefox', options: { version: string; key?: string | undefined }):
  Record<string, unknown>;
