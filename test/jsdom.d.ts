// The part of jsdom's API that the frame tests use (jsdom ships no types; vitest's jsdom environment needs none).
declare module 'jsdom' {
  export interface Interceptor {
    readonly __interceptor: unique symbol;
  }
  export function requestInterceptor(intercept: (request: Request) => Response | undefined
    | Promise<Response | undefined>): Interceptor;
  export class JSDOM {
    constructor(html: string, options?: {
      url?: string;
      runScripts?: 'outside-only' | 'dangerously';
      resources?: { interceptors?: Interceptor[] };
    });
    readonly window: Window & typeof globalThis;
  }
}
