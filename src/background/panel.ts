/**
 * The side panel's first step for a page (popup/panel.ts): whether its view may be built at once, or the panel asks
 * first (*Show logins for <host>*).
 *
 * The panel stays open while the user switches tabs and navigates. Where the browser lets the extension read a page
 * only through a user action on it (`activeTab`), the view is built at once: that action was the user's request.
 * But while the inline menu's optional host permissions (`http://*\/*`, `https://*\/*`) are granted, every page can
 * be read, and building the view would probe each page the user visits and send each origin to the app. So then the
 * panel first shows the button, and only its click (a request with `show`) probes the page and asks the app. The
 * exception is the page the toolbar popup showed when the user chose *Open in side panel* there (a hand-off: the
 * same tab and origin, used once, within 30 seconds).
 *
 * Every approval is bound to an origin: the one the gate saw, or the one `show` names. The controller builds the
 * view (and later ones after Start or the pairing) only while the tab still shows exactly that origin; for any other
 * it answers `ask` before probing, so a tab that navigated between the decision and the probe gets nothing.
 */

import type { PageInfo, Request, Response, View } from '../shared/messages';
import { pageOf } from '../shared/origin';
import type { TabsApi } from './controller';
import { PANEL_UI, TOOLBAR_POPUP } from './wiring';

/** How long the popup's hand-off waits for the panel's first view. */
export const HANDOFF_MS = 30_000;

export interface PanelGateApis {
  readonly tabs: TabsApi;
  /** Whether the extension holds a host permission for this origin (not counting `activeTab`). */
  hostAccess(origin: string): Promise<boolean>;
  now(): number;
}

/** The part of a Controller the routing uses. */
export interface PanelController {
  handle(request: Request, expected?: string | null): Promise<Response>;
  shown(): { readonly tabId: number; readonly origin: string } | null;
  forgetView(): void;
}

export class PanelGate {
  private handoff: { readonly tabId: number; readonly origin: string; readonly until: number } | null = null;

  constructor(private readonly apis: PanelGateApis) {
  }

  /** The popup's *Open in side panel*: the page it shows may be shown by the panel once without asking. */
  offer(page: { readonly tabId: number; readonly origin: string } | null): void {
    this.handoff = page === null ? null : { ...page, until: this.apis.now() + HANDOFF_MS };
  }

  /**
   * For a panel's view of this tab: the `ask` view, or the origin the view may be built for (null when the page
   * cannot be read at all: the controller then answers `no-grant` or `unsupported` without probing it, and asks for
   * a page that has become readable meanwhile).
   */
  async decide(tabId: number): Promise<{ readonly ask: View } | { readonly origin: string | null }> {
    let page: PageInfo | null;
    try {
      const tab = await this.apis.tabs.get(tabId);
      page = tab.active ? pageOf(tab.url) : null;
    } catch {
      return { origin: null };
    }
    if (page === null) {
      return { origin: null };
    }
    const handoff = this.handoff;
    if (handoff !== null && handoff.tabId === tabId && handoff.origin === page.origin
      && this.apis.now() <= handoff.until) {
      this.handoff = null;
      return { origin: page.origin };
    }
    let hosts: boolean;
    try {
      hosts = await this.apis.hostAccess(page.origin);
    } catch {
      hosts = true; // unknown: ask first
    }
    return hosts ? { ask: { kind: 'ask', page } } : { origin: page.origin };
  }
}

/**
 * One request of a UI to its controller, with the panel's steps: the hand-off only from the toolbar popup; a
 * panel's view without `show` goes through the gate first (and an `ask` makes the panel's controller forget its
 * last view, so no click acts on a page the panel no longer shows); every panel view is bound to its approved
 * origin.
 */
export async function route(request: Request, ui: string, controller: PanelController, gate: PanelGate):
  Promise<Response> {
  if (request.type === 'panel-handoff') {
    if (ui === TOOLBAR_POPUP) {
      gate.offer(controller.shown());
    }
    return {};
  }
  if (ui.startsWith(PANEL_UI) && request.type === 'view') {
    if (request.show !== undefined) {
      return controller.handle(request, request.show);
    }
    const decided = await gate.decide(request.tabId);
    if ('ask' in decided) {
      controller.forgetView();
      return { view: decided.ask };
    }
    return controller.handle(request, decided.origin);
  }
  return controller.handle(request);
}
