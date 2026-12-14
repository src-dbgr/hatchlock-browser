/**
 * The background's answers to the popup (concept 7.1, 7.2). It holds the bridge, decides, and is the only part of
 * the extension that ever sees a secret: a secret is requested only for a click in the popup, written into the
 * page by the fill script, and dropped (its bytes wiped, its string references cleared) right after.
 */

import type { Bridge, Connection } from '../bridge/bridge';
import { BridgeFailure, HOST_EXITED, NO_HOST, PROTOCOL } from '../bridge/relay';
import type { FillMode, FillResult, FrameProbe } from '../page/inject';
import {
  MAX_USERNAME, type CandidateView, type CodeAfterFill, type CodeOffer, type CopyWhat, type GenerateOptions,
  needsSecondClick, type ItemKind, type ItemView, type Outcome, type PageInfo, type PageProblem, type ProposalView, type Request,
  type Response, type VaultView, type View,
} from '../shared/messages';
import { pageOf, type BrowserName } from '../shared/origin';
import { DEFAULT_SETTINGS, type Settings } from '../shared/settings';
import { RecentFills } from './recent';

/** The refusals of the settings' switches (options page): nothing is asked of the app or the page. */
export const FILL_LOGINS_OFF = 'FILL_LOGINS_OFF';
export const FILL_CODES_OFF = 'FILL_CODES_OFF';
/** The switches *Cards* and *Identities* (options page) refused a fill of one. */
export const CARDS_OFF = 'CARDS_OFF';
export const IDENTITIES_OFF = 'IDENTITIES_OFF';

/** The codes of a card's or an identity's fill whose login wording would mislead, as the popup names them. */
const ITEM_CODES: Readonly<Record<string, string>> = {
  NOT_SECURE: 'CARD_NOT_SECURE',
  LOOKALIKE: 'ITEM_LOOKALIKE',
  NO_FORM: 'FORM_CHOOSE',
  REPROMPT: 'ITEM_REPROMPT',
};
/** No picker for a page that imitates a saved site (the app's bare LOOKALIKE to `pick`, or the view's warning). */
export const PICK_LOOKALIKE = 'PICK_LOOKALIKE';
/** The fill would go into a frame that may not be filled (another origin than the top page, sandboxed …). */
export const FRAME_REFUSED = 'FRAME_REFUSED';

/** Why the page's login frame is not offered (concept 6.6). */
export type FrameRefusal = { readonly reason: 'sandboxed' }
  | { readonly reason: 'other-site'; readonly origin: string; readonly openable?: true };

export interface TabInfo {
  readonly active: boolean;
  readonly url?: string | undefined;
}

export interface TabsApi {
  get(tabId: number): Promise<TabInfo>;
  /** Opens a tab (`tabs.create`, which needs no permission); without it no frame is offered for a tab of its own. */
  create?(properties: { readonly url: string; readonly openerTabId: number; readonly active: boolean }):
    Promise<unknown>;
}

/**
 * Where the fill goes: the probed document (Chrome: its documentId), else the probed frame of the tab (Firefox: its
 * frame id, 0 for the top). Both come from the browser's answer to the injection, never from a page.
 */
export interface InjectTarget {
  readonly tabId: number;
  readonly documentId?: string | undefined;
  readonly frameId: number;
}

/** One document of the tab as the frame probe described it, and where it is (concept 6.6). */
export interface ProbedFrame extends FrameProbe {
  readonly target: InjectTarget;
}

export interface Injector {
  /** Injects the probe into the tab's top frame; null if the page does not allow it (browser pages, the store). */
  probe(tabId: number): Promise<{ readonly origin: string; readonly target: InjectTarget } | null>;
  /**
   * Probes every frame of the tab the extension may reach (the top one included); without it, or if it fails, only
   * the top document is filled.
   */
  frames?(tabId: number): Promise<readonly ProbedFrame[]>;
  fill(target: InjectTarget, expectedOrigin: string, mode: FillMode, write: boolean, first: string,
    second: string, values?: Readonly<Record<string, string>>, expected?: readonly string[]): Promise<FillResult | null>;
}

interface Current {
  readonly tabId: number;
  /** The document logins are looked up for and filled into: the top one, or the frame `chooseFrame` chose. */
  readonly page: PageInfo;
  readonly target: InjectTarget;
  /** The tab's top-level page (its URL's origin, checked by the probe): a click acts only while it is still there. */
  readonly top: PageInfo;
  readonly candidates: ReadonlyMap<string, CandidateView>;
  /** The cards and identities offered for the page's form (concept 5.7). */
  readonly items: ReadonlyMap<string, ItemView>;
  /** The parts the popup named for each kind: a fill gives no other. */
  readonly formParts: { readonly card: readonly string[]; readonly identity: readonly string[] };
  /** A vault said that the page imitates a saved site (strong): nothing is offered there, not even a picker. */
  readonly imitation: boolean;
  /** The address of the login frame of another site (`frameTabUrl`) the popup offers to open in a tab of its own. */
  readonly frameTab: string | null;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

/**
 * The app releases at most one secret a second (API.md "Budgets"): the copy of the code after a fill waits this long
 * after the fill's password, so that it is not refused as RATE_LIMITED.
 */
export const SECRET_SPACING_MS = 1100;

/** The login was saved in Hatchlock, but its new password could not be filled into the page. */
export const GENERATED_NOT_FILLED = 'GENERATED_NOT_FILLED';

/** The proposal the popup shows: only its own token, for this instance and this page, can be confirmed. */
interface Proposal {
  readonly instance: string;
  readonly token: string;
  readonly kind: 'save' | 'generate';
  readonly origin: string;
  readonly username: string;
}

function codeOf(e: unknown): string {
  return e instanceof BridgeFailure ? e.code : PROTOCOL;
}

function key(instance: string, ref: string): string {
  return `${instance}/${ref}`;
}

/**
 * Whether a frame may be filled at all (concept 6.6): not the top document, a direct child of it (deeper down, a
 * sandbox of an intermediate frame is invisible), its own document (an http or https address of exactly the origin
 * the browser enforces, no `<iframe sandbox>` it can see), and an origin the lookups can name. The view also needs
 * it to have the top page's origin (`loginFrame`).
 * A sandboxed document with an opaque origin reports `"null"` and is never one.
 */
export function frameFillable(frame: ProbedFrame): boolean {
  return frame.target.frameId !== 0 && !frame.top && frame.child && frame.own && frame.origin !== 'null'
    && pageOf(frame.origin)?.origin === frame.origin;
}

/**
 * The address a login frame of another site may be opened at in a tab of its own, or null: only an http or https
 * address of exactly the frame's origin as the browser enforces it (`self.origin`, never an opaque one), without
 * credentials, query and fragment (which may carry tokens or state); only its origin and path are kept. Never for
 * about:, data:, blob:, javascript: or any other address. The probe ran in the frame's isolated world and already
 * stripped it; this checks it again, since a compromised renderer could report anything.
 */
export function frameTabUrl(address: string | null, origin: string): string | null {
  if (address === null || origin === 'null' || pageOf(origin)?.origin !== origin) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin || url.username !== ''
    || url.password !== '') {
    return null;
  }
  return url.origin + url.pathname;
}

/**
 * The frame whose login the view offers, if not the top document's (concept 6.6). The top document comes first: with
 * a focused field or a password field of its own it is always the one (a frame that takes the focus cannot take the
 * popup over). Otherwise the one frame with a focused field, else the one frame with a password field; several,
 * and the top stays. A chosen frame that may not be filled (sandboxed, an opaque origin, a document without an
 * address of its own) is never replaced by another: nothing is filled there, and `refused` says so. Which frame is
 * chosen only decides what is offered; the logins are always those of the chosen document's own origin.
 *
 * @param top the top document the top probe checked against the tab's URL
 * @param topOrigin that document's origin (the tab URL's, as the top probe confirmed)
 */
export function chooseFrame(top: InjectTarget, topOrigin: string, frames: readonly ProbedFrame[]): {
  frame: ProbedFrame | null; refused: boolean; } {
  const none = { frame: null, refused: false };
  // the top document as the frame probe saw it: the one the top probe checked (Chrome: the same document; Firefox,
  // without document ids: frame 0 with the same origin)
  const topFrame = frames.find((f) => f.target.frameId === 0 && f.target.tabId === top.tabId && f.top
    && f.origin === topOrigin && (top.documentId === undefined || f.target.documentId === top.documentId));
  if (topFrame === undefined || topFrame.focused || topFrame.login) {
    return none;
  }
  const subs = frames.filter((f) => f.target.frameId !== 0 && f.target.tabId === top.tabId);
  const only = (wanted: (f: ProbedFrame) => boolean) => {
    const hits = subs.filter(wanted);
    return hits.length === 1 ? hits[0]! : null;
  };
  const chosen = only((f) => f.focused) ?? (subs.some((f) => f.focused) ? null : only((f) => f.login));
  if (chosen === null) {
    return none;
  }
  return frameFillable(chosen) ? { frame: chosen, refused: false } : { frame: null, refused: true };
}

export class Controller {
  private current: Current | null = null;
  private lastTabId: number | null = null;
  /**
   * The side panel: the origin the last view was approved for (the gate's or the user's), or null if the page could
   * not be read then; undefined for the other UIs. A later view of the tab (also after Start or the pairing) is
   * built only while the tab still shows exactly that origin, else it is `ask` (background/panel.ts).
   */
  private lastExpected: string | null | undefined = undefined;
  private proposal: Proposal | null = null;

  /**
   * @param settings reads the current settings; called for every fill, so a switch changed on the options page
   *   applies to the next click
   * @param recent the logins just filled, per tab, shared by every UI's controller (offered for their code)
   * @param sleep waits (the spacing of secrets before the copy of the code after a fill)
   */
  constructor(private readonly bridge: Bridge, private readonly tabs: TabsApi, private readonly injector: Injector,
    private readonly browser: BrowserName,
    private readonly settings: () => Promise<Settings> = () => Promise.resolve(DEFAULT_SETTINGS),
    private readonly recent: RecentFills = new RecentFills(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => {
      setTimeout(resolve, ms);
    })) {
  }

  /**
   * @param expected the side panel's approved origin for a `view` (background/panel.ts `route`): the view is built
   *   only for exactly that origin, null: only for a page that cannot be read (nothing is probed then)
   */
  async handle(request: Request, expected?: string | null): Promise<Response> {
    switch (request.type) {
      case 'view':
        this.lastTabId = request.tabId;
        this.lastExpected = expected;
        return { view: await this.view(request.tabId, expected) };
      case 'panel-handoff':
        return {}; // the background's routing records it (background/panel.ts); nothing for the controller
      case 'start':
        return this.withView(this.act(async () => {
          await this.bridge.start();
          return 'started';
        }));
      case 'open-app': {
        const outcome = await this.act(() => this.bridge.openApp());
        return outcome === null ? {} : { outcome };
      }
      case 'pair-begin':
        return this.withView(this.act(async () => {
          await this.bridge.pairBegin(await this.bridge.status(), this.browser, this.browser);
          return null;
        }));
      case 'pair-confirm':
        return this.withView(this.act(async () => {
          await this.bridge.pairConfirm(request.code);
          return null;
        }));
      case 'pair-cancel':
        this.bridge.cancelPairing();
        return this.withView(Promise.resolve(null));
      case 'fill':
        return { outcome: await this.fill(request.instance, request.ref, request.confirmed) };
      case 'fill-code':
        return { outcome: await this.fillCode(request.instance, request.ref) };
      case 'copy':
        return { outcome: await this.copy(request.instance, request.ref, request.what, request.confirmed) };
      case 'disconnect': {
        this.current = null;
        this.recent.clear();
        const told = await this.bridge.disconnect();
        return { outcome: told ? { kind: 'done', what: 'disconnected' } : { kind: 'disconnected-locally' } };
      }
      case 'forget':
        this.current = null;
        this.recent.clear();
        await this.bridge.forget();
        return { outcome: { kind: 'done', what: 'forgotten' } };
      case 'save':
        return { outcome: await this.save(request.instance) };
      case 'generate-prepare':
        return { outcome: await this.generatePrepare() };
      case 'generate':
        return { outcome: await this.generate(request.instance, request.username, request.options) };
      case 'write-confirm':
        return { outcome: await this.confirmWrite(request.instance, request.token) };
      case 'write-cancel':
        return { outcome: await this.cancelWrite(request.instance, request.token) };
      case 'pick':
        return { outcome: await this.pick(request.instance) };
      case 'open-health':
        return { outcome: await this.openHealth(request.instance, request.ref) };
      case 'fill-item':
        return { outcome: await this.fillItem(request.instance, request.ref, request.confirmed) };
      case 'open-frame-tab':
        return { outcome: await this.openFrameTab() };
    }
  }

  /** The page of the last view (its tab and top-level origin), if it showed one: for the popup's panel hand-off. */
  shown(): { readonly tabId: number; readonly origin: string } | null {
    return this.current === null ? null : { tabId: this.current.tabId, origin: this.current.top.origin };
  }

  /** Forgets the last view (the side panel shows another page without asking for it): no click acts on it. */
  forgetView(): void {
    this.current = null;
    this.lastTabId = null;
    this.lastExpected = undefined;
    this.proposal = null;
  }

  private async act(action: () => Promise<'started' | 'opened' | null>): Promise<Outcome | null> {
    try {
      const what = await action();
      return what === null ? null : { kind: 'done', what };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e), ...(e instanceof BridgeFailure && e.attemptsLeft !== undefined
        ? { attemptsLeft: e.attemptsLeft } : {}) };
    }
  }

  private async withView(outcome: Promise<Outcome | null>): Promise<Response> {
    const done = await outcome;
    const view = this.lastTabId === null ? undefined : await this.view(this.lastTabId, this.lastExpected);
    return { ...(done === null ? {} : { outcome: done }), ...(view === undefined ? {} : { view }) };
  }

  // ------------------------------------------------------------------ the popup's view

  /**
   * The view of one tab. A session can end without the extension knowing it (the app removed the pairing, locked or
   * restarted): the lookup then fails with the app's clear answer and the session is closed. Then the view is built
   * once more, so the popup shows what changed (revoked, locked …) instead of the failed lookup.
   */
  async view(tabId: number, expected?: string | null, retried = false): Promise<View> {
    this.current = null;
    this.proposal = null;
    let status;
    try {
      status = await this.bridge.status();
    } catch (e) {
      const code = codeOf(e);
      if (code === NO_HOST) {
        return { kind: 'no-host' };
      }
      return code === HOST_EXITED ? { kind: 'host-failed' } : { kind: 'error', code };
    }
    // a fill is remembered only while its vault stays unlocked (a lock ends the session at once)
    const unlocked = status.state === 'RUNNING' ? status.instances.filter((i) => i.state === 'UNLOCKED')
      .map((i) => i.instance) : [];
    this.recent.retain((fill) => unlocked.includes(fill.instance));
    if (status.state === 'NOT_RUNNING' || status.instances.length === 0) {
      return { kind: 'not-running' };
    }
    const pending = this.bridge.pendingPairing;
    if (pending !== null) {
      return { kind: 'pairing', expires: pending.expires, attemptsLeft: pending.attemptsLeft };
    }
    if (!status.instances.some((i) => i.state === 'UNLOCKED')) {
      return { kind: 'locked' };
    }
    if (!(await this.bridge.paired())) {
      return { kind: 'unpaired' };
    }
    const connections = await this.bridge.connectAll(status);
    const open = connections.filter((c): c is Connection & { session: NonNullable<Connection['session']> } =>
      c.session !== null);
    if (open.length === 0) {
      return this.noSession(connections);
    }
    const locked = status.instances.filter((i) => i.state !== 'UNLOCKED').length
      + connections.filter((c) => c.failure === 'LOCKED').length;
    const noAccess = connections.filter((c) => c.failure === 'NO_ACCESS').length;

    const probed = await this.probe(tabId, expected);
    if ('ask' in probed) {
      return { kind: 'ask', page: probed.ask }; // another page than the one approved: nothing probed, nothing asked
    }
    if (probed.problem !== null) {
      return { kind: 'ready', page: probed.page, pageProblem: probed.problem, vaults: [], locked, noAccess,
        lookupProblem: null };
    }
    const top = probed.page;
    const login = await this.loginFrame(tabId, probed.target, top);
    const page = login.frame === null ? top : pageOf(login.frame.origin)!;
    const target = login.frame === null ? probed.target : login.frame.target;
    let lookupProblem: string | null = null;
    const vaults: VaultView[] = [];
    for (const { session } of open) {
      try {
        vaults.push(await this.bridge.candidates(session, page));
      } catch (e) {
        lookupProblem ??= codeOf(e);
      }
    }
    const imitation = vaults.some((v) => v.lookalike?.kind === 'strong');
    let formParts: { card: readonly string[]; identity: readonly string[] } = { card: [], identity: [] };
    // cards and identities only for the top document, and only while it is the one the view offers
    if (!imitation && login.frame === null) {
      const added = await this.addItems(open.map((o) => o.session), page, probed.target, vaults);
      lookupProblem = added.problem ?? lookupProblem;
      formParts = added.parts;
    }
    if (!retried && open.some(({ session }) => !session.alive)) {
      return this.view(tabId, expected, true);
    }
    const candidates = new Map<string, CandidateView>();
    const items = new Map<string, ItemView>();
    for (const vault of vaults) {
      for (const candidate of vault.candidates) {
        candidates.set(key(candidate.instance, candidate.ref), candidate);
      }
      for (const item of [...vault.cards ?? [], ...vault.identities ?? []]) {
        items.set(key(item.instance, item.ref), item);
      }
    }
    this.current = { tabId, page, target, top, candidates, items, formParts, imitation, frameTab: login.frameTab };
    const codeOffer = await this.codeOffer(this.current);
    const anyItems = items.size > 0;
    return { kind: 'ready', page, pageProblem: null, vaults, locked, noAccess, lookupProblem,
      ...(codeOffer === null ? {} : { codeOffer }), ...(anyItems ? { formParts } : {}),
      ...(login.refused === null ? {} : { frameRefused: login.refused }) };
  }

  /**
   * The frame the view offers (`chooseFrame`), or none: the top document (also when the frames cannot be probed).
   * Only a frame of the top page's own origin: a frame of another site may sit in a sandbox that keeps its origin
   * (the attribute removed after loading, or inherited from the top page's CSP), which nothing can see; its login is
   * named, never offered.
   */
  private async loginFrame(tabId: number, top: InjectTarget, topPage: PageInfo): Promise<{
    frame: ProbedFrame | null; refused: FrameRefusal | null; frameTab: string | null; }> {
    const none = { frame: null, refused: null, frameTab: null };
    if (this.injector.frames === undefined) {
      return none;
    }
    let frames: readonly ProbedFrame[];
    try {
      frames = await this.injector.frames(tabId);
    } catch {
      return none;
    }
    const chosen = chooseFrame(top, topPage.origin, frames);
    if (chosen.frame === null) {
      return { ...none, refused: chosen.refused ? { reason: 'sandboxed' } : null };
    }
    if (chosen.frame.origin !== topPage.origin) {
      // named, never filled; it may be opened in a tab of its own (on the user's click), where it is the top page
      const frameTab = this.tabs.create === undefined ? null
        : frameTabUrl(chosen.frame.address, chosen.frame.origin);
      const origin = chosen.frame.origin; // checked by chooseFrame (frameFillable): an http or https origin
      return { frame: null, frameTab, refused: frameTab === null ? { reason: 'other-site', origin }
        : { reason: 'other-site', origin, openable: true } };
    }
    return { ...none, frame: chosen.frame };
  }

  /**
   * *Open <host> in a new tab*: the login frame of another site the last view named, at the address the view kept
   * (`frameTabUrl`; the popup sends none), next to its tab, only while that tab still shows the same top page.
   */
  private async openFrameTab(): Promise<Outcome> {
    const current = this.current;
    const tabs = this.tabs;
    if (current === null || current.frameTab === null || tabs.create === undefined) {
      return { kind: 'failed', code: 'NOT_FOUND' };
    }
    let tab: TabInfo;
    try {
      tab = await this.tabs.get(current.tabId);
    } catch {
      return { kind: 'failed', code: 'PAGE_CHANGED' };
    }
    if (!tab.active || pageOf(tab.url)?.origin !== current.top.origin) {
      return { kind: 'failed', code: 'PAGE_CHANGED' };
    }
    try {
      await tabs.create({ url: current.frameTab, openerTabId: current.tabId, active: true });
    } catch {
      return { kind: 'failed', code: 'TAB_NOT_OPENED' };
    }
    return { kind: 'done', what: 'tab-opened' };
  }

  /** Never a frame of another origin than the top page, whatever led here (concept 6.6). */
  private static sameSite(current: Current): void {
    if (current.target.frameId !== 0 && current.page.origin !== current.top.origin) {
      throw new BridgeFailure(FRAME_REFUSED);
    }
  }

  /**
   * The login just filled on this tab, offered for its code: the same origin, within its time and session, found
   * again (exactly once) among this lookup's candidates with a code, *Fill one-time codes* on, and the page has a
   * one-time-code field (the check of *Fill code*, which writes nothing). Otherwise nothing is offered.
   */
  private async codeOffer(current: Current): Promise<CodeOffer | null> {
    const fill = this.recent.get(current.tabId, current.page.origin, (instance) => this.bridge.session(instance));
    if (fill === null || current.imitation) {
      return null;
    }
    const candidate = RecentFills.find(fill, current.candidates.values());
    if (candidate === null || !candidate.hasTotp || !(await this.settings()).fillCodes) {
      return null;
    }
    try {
      await this.check(current, 'code');
    } catch {
      return null;
    }
    return { instance: candidate.instance, ref: candidate.ref };
  }

  /**
   * The cards and identities for the page's payment or address form (concept 5.7): only if the page has such a form
   * (the `forms` check writes nothing), only the kinds whose switch is on, a card only on an https page, never on a
   * page that imitates a saved site. Each vault's list goes into its view. Returns a lookup's failure, if any.
   */
  private async addItems(sessions: readonly NonNullable<Connection['session']>[], page: PageInfo, target: InjectTarget,
    vaults: VaultView[]): Promise<{ problem: string | null; parts: { card: readonly string[];
      identity: readonly string[] } }> {
    const none = { problem: null, parts: { card: [], identity: [] } };
    const settings = await this.settings();
    if (!settings.cards && !settings.identities) {
      return none;
    }
    let forms: Extract<FillResult, { ok: true }>['forms'];
    try {
      const result = await this.injector.fill(target, page.origin, 'forms', false, '', '');
      forms = result?.ok === true ? result.forms : undefined;
    } catch {
      forms = undefined;
    }
    const kinds: ItemKind[] = [];
    if (forms?.card === true && settings.cards && page.scheme === 'https') {
      kinds.push('card');
    }
    if (forms?.identity === true && settings.identities) {
      kinds.push('identity');
    }
    if (forms === undefined || kinds.length === 0) {
      return none;
    }
    let problem: string | null = null;
    for (const session of sessions) {
      const index = vaults.findIndex((v) => v.instance === session.instance);
      if (index < 0 || !session.alive) {
        continue;
      }
      try {
        const items = await this.bridge.items(session, page, kinds);
        vaults[index] = { ...vaults[index]!, cards: items.cards, identities: items.identities,
          ...(items.truncated ? { itemsTruncated: true } : {}) };
      } catch (e) {
        const code = codeOf(e);
        if (code !== 'NOT_SECURE' && code !== 'LOOKALIKE') {
          problem ??= code; // a refusal for this page is no problem to show: there is simply nothing to fill
        }
      }
    }
    return { problem, parts: { card: kinds.includes('card') ? forms.cardParts : [],
      identity: kinds.includes('identity') ? forms.identityParts : [] } };
  }

  private noSession(connections: readonly Connection[]): View {
    const failures = connections.map((c) => c.failure);
    if (failures.includes('ROGUE')) {
      return { kind: 'rogue' };
    }
    if (failures.includes('UNPAIRED')) {
      return { kind: 'revoked' };
    }
    if (failures.length > 0 && failures.every((f) => f === 'NO_ACCESS')) {
      return { kind: 'no-access' };
    }
    if (failures.length > 0 && failures.every((f) => f === 'LOCKED')) {
      return { kind: 'locked' };
    }
    return { kind: 'error', code: failures.find((f) => f !== null) ?? PROTOCOL };
  }

  /**
   * The page: the tab's URL from the tabs API, checked against the origin the document itself reports through the
   * probe (`self.origin`, "null" for a sandboxed document). Never a URL from page content.
   */
  private async probe(tabId: number, expected?: string | null): Promise<
    | { readonly page: PageInfo; readonly target: InjectTarget; readonly problem: null }
    | { readonly page: PageInfo | null; readonly problem: PageProblem }
    | { readonly ask: PageInfo }> {
    let tab: TabInfo;
    try {
      tab = await this.tabs.get(tabId);
    } catch {
      return { page: null, problem: 'unsupported' };
    }
    if (tab.active && tab.url === undefined) {
      // the browser withholds the URL: no activeTab grant for this tab and no host permission (the side panel on a
      // tab the user has not invoked Hatchlock on). Nothing is probed; the user has to invoke it on this page.
      return { page: null, problem: 'no-grant' };
    }
    const page = tab.active ? pageOf(tab.url) : null;
    if (page === null) {
      return { page: null, problem: 'unsupported' };
    }
    if (expected !== undefined && page.origin !== expected) {
      // the side panel's tab shows another origin than the one its view was approved for (it changed meanwhile)
      return { ask: page };
    }
    let probe;
    try {
      probe = await this.injector.probe(tabId);
    } catch {
      probe = null;
    }
    if (probe === null) {
      return { page, problem: 'unsupported' };
    }
    if (probe.origin !== page.origin) {
      return { page, problem: 'origin-mismatch' };
    }
    return { page, target: probe.target, problem: null };
  }

  // ------------------------------------------------------------------ fill, code, copy

  /** The candidate of the last view, still on the same page, with its open session. */
  private async chosen(instance: string, ref: string) {
    const current = this.current;
    const candidate = current?.candidates.get(key(instance, ref));
    if (current === null || candidate === undefined) {
      throw new BridgeFailure('NOT_FOUND');
    }
    let tab: TabInfo;
    try {
      tab = await this.tabs.get(current.tabId);
    } catch {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    if (!tab.active || pageOf(tab.url)?.origin !== current.top.origin) {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    Controller.sameSite(current);
    const session = this.bridge.session(instance);
    if (session === null) {
      throw new BridgeFailure('SESSION_ENDED');
    }
    return { current, candidate, session };
  }

  private async check(current: Current, mode: FillMode): Promise<Extract<FillResult, { ok: true }>> {
    Controller.sameSite(current);
    let result: FillResult | null;
    try {
      result = await this.injector.fill(current.target, current.page.origin, mode, false, '', '');
    } catch {
      result = null;
    }
    if (result === null) {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    if (!result.ok) {
      throw new BridgeFailure(result.reason);
    }
    return result;
  }

  private async write(current: Current, mode: FillMode, first: string, second: string,
    values?: Readonly<Record<string, string>>, expected?: readonly string[]): Promise<void> {
    Controller.sameSite(current);
    let result: FillResult | null;
    try {
      result = values === undefined
        ? await this.injector.fill(current.target, current.page.origin, mode, true, first, second)
        : await this.injector.fill(current.target, current.page.origin, mode, true, first, second, values, expected);
    } catch {
      result = null;
    }
    if (result === null) {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    if (!result.ok) {
      throw new BridgeFailure(result.reason);
    }
  }

  /**
   * Fill: a `site` candidate needs the popup's confirmation naming both hosts; the form is checked before any
   * secret is asked for; then username and password are requested, written by the fill script (which checks
   * everything again before it writes), and dropped.
   */
  private async fill(instance: string, ref: string, confirmed: boolean): Promise<Outcome> {
    try {
      const settings = await this.settings();
      if (!settings.fillLogins) {
        throw new BridgeFailure(FILL_LOGINS_OFF);
      }
      const { current, candidate, session } = await this.chosen(instance, ref);
      if (candidate.match === 'site' && !confirmed) {
        throw new BridgeFailure('CONFIRM_SITE');
      }
      const found = await this.check(current, 'login');
      let released = false;
      let username = '';
      let password = '';
      try {
        if (found.username) {
          const answer = await this.bridge.secret(session, ref, current.page, 'username');
          try {
            username = decoder.decode(answer.secret.value);
          } finally {
            answer.wipe();
          }
        }
        if (found.password) {
          released = true;
          const answer = await this.bridge.secret(session, ref, current.page, 'password');
          try {
            password = decoder.decode(answer.secret.value);
          } finally {
            answer.wipe();
          }
        }
        await this.write(current, 'login', username, password);
      } finally {
        username = '';
        password = '';
      }
      if (!candidate.hasTotp) {
        return { kind: 'done', what: 'filled' };
      }
      this.recent.remember(current.tabId, current.page.origin, candidate, session);
      if (!settings.copyCodeAfterFill) {
        return { kind: 'done', what: 'filled' };
      }
      return { kind: 'done', what: 'filled', code: await this.copyAfterFill(settings, current, candidate, session,
        released) };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e) };
    }
  }

  /**
   * *Copy the one-time code after filling a login*: the app copies the code of the login just filled (and clears
   * the clipboard after 20 s), as *Copy code* would: only with *Fill one-time codes* on, for a `site` match only
   * with the confirmation naming both hosts that the fill itself needed, and after the spacing of secrets if the
   * fill released a password. A refusal does not undo the fill; it is reported with it.
   */
  private async copyAfterFill(settings: Settings, current: Current, candidate: CandidateView,
    session: NonNullable<ReturnType<Bridge['session']>>, released: boolean): Promise<CodeAfterFill> {
    if (!settings.fillCodes) {
      return { copied: false, code: FILL_CODES_OFF };
    }
    try {
      if (released) {
        await this.sleep(SECRET_SPACING_MS);
      }
      // a site match got here only through the fill's confirmation naming both hosts (CONFIRM_SITE otherwise)
      const copied = await this.bridge.copy(session, candidate.ref, current.page, 'totp', candidate.match === 'site');
      if (copied.period === undefined || copied.remaining === undefined) {
        throw new BridgeFailure(PROTOCOL);
      }
      return { copied: true, period: copied.period, remaining: copied.remaining };
    } catch (e) {
      return { copied: false, code: codeOf(e) };
    }
  }

  /** Fill a one-time code into the field marked `autocomplete="one-time-code"`. */
  private async fillCode(instance: string, ref: string): Promise<Outcome> {
    try {
      if (!(await this.settings()).fillCodes) {
        throw new BridgeFailure(FILL_CODES_OFF);
      }
      const { current, candidate, session } = await this.chosen(instance, ref);
      if (!candidate.hasTotp) {
        throw new BridgeFailure('NO_TOTP');
      }
      await this.check(current, 'code');
      let code = '';
      try {
        const answer = await this.bridge.secret(session, ref, current.page, 'totp');
        try {
          code = decoder.decode(answer.secret.value);
        } finally {
          answer.wipe();
        }
        await this.write(current, 'code', code, '');
      } finally {
        code = '';
      }
      this.recent.forget(current.tabId); // the code is in: nothing left to offer on this tab
      return { kind: 'done', what: 'filled' };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e) };
    }
  }

  /**
   * *Fill* of a card or an identity (concept 5.7): its switch must be on, a card only on an https page; the page's
   * form is checked first (which fields, all checks of 7.3) and only the parts those fields need are asked for, so
   * the app gives nothing else; then the fill script checks everything again and writes. The values are dropped.
   */
  private async fillItem(instance: string, ref: string, confirmed: boolean): Promise<Outcome> {
    try {
      const current = this.current;
      const item = current?.items.get(key(instance, ref));
      if (current === null || item === undefined) {
        throw new BridgeFailure('NOT_FOUND');
      }
      const settings = await this.settings();
      if (item.kind === 'card' ? !settings.cards : !settings.identities) {
        throw new BridgeFailure(item.kind === 'card' ? CARDS_OFF : IDENTITIES_OFF);
      }
      if (current.imitation) {
        throw new BridgeFailure('LOOKALIKE');
      }
      const page = await this.onPage();
      if (item.kind === 'card' && page.page.scheme !== 'https') {
        throw new BridgeFailure('NOT_SECURE');
      }
      const session = this.sessionOf(instance);
      const found = await this.check(page, item.kind);
      const parts = found.parts ?? [];
      if (parts.length === 0) {
        throw new BridgeFailure('NO_FORM_FIELDS');
      }
      // only the parts the popup named for this form (the page changed its form since: nothing)
      const named = current.formParts[item.kind];
      if (parts.some((p) => !named.includes(p))) {
        throw new BridgeFailure('PAGE_CHANGED');
      }
      // an identity's birth date, address and phone, and every fill on an http page: only with the second click
      if (item.kind === 'identity' && needsSecondClick(parts, page.page.scheme) && !confirmed) {
        throw new BridgeFailure('CONFIRM_PARTS');
      }
      let values: Map<string, string> | null = await this.bridge.values(session, ref, page.page, item.kind, parts);
      try {
        const args: Record<string, string> = {};
        for (const part of parts) {
          const value = values.get(part);
          if (value !== undefined) {
            args[part] = value;
          }
        }
        await this.write(page, item.kind, '', '', args, found.targets ?? []);
      } finally {
        values.clear();
        values = null;
      }
      return { kind: 'done', what: 'filled' };
    } catch (e) {
      const code = codeOf(e);
      if (code === 'CONFIRM_IN_APP' && this.current?.items.get(key(instance, ref))?.kind === 'card') {
        return { kind: 'failed', code: 'CARD_CONFIRM' }; // every card is confirmed in the app
      }
      return { kind: 'failed', code: ITEM_CODES[code] ?? code };
    }
  }

  // ------------------------------------------------------------------ save and generate (concept 9)

  /** The page of the last view, still the active tab's. */
  private async onPage(): Promise<Current> {
    const current = this.current;
    if (current === null) {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    let tab: TabInfo;
    try {
      tab = await this.tabs.get(current.tabId);
    } catch {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    if (!tab.active || pageOf(tab.url)?.origin !== current.top.origin) {
      throw new BridgeFailure('PAGE_CHANGED');
    }
    Controller.sameSite(current);
    return current;
  }

  private sessionOf(instance: string) {
    const session = this.bridge.session(instance);
    if (session === null) {
      throw new BridgeFailure('SESSION_ENDED');
    }
    return session;
  }

  private remember(proposal: ProposalView, current: Current): Outcome {
    this.proposal = { instance: proposal.instance, token: proposal.token, kind: proposal.kind,
      origin: current.page.origin, username: proposal.username };
    return { kind: 'proposal', proposal };
  }

  /**
   * *Save this login*: reads the username and the password of the visible form at this click (7.3 checks), sends
   * them to the app and returns its proposal. The password is passed on as bytes and wiped; nothing is stored.
   */
  private async save(instance: string): Promise<Outcome> {
    try {
      const current = await this.onPage();
      const session = this.sessionOf(instance);
      const read = await this.check(current, 'save');
      let password = read.values?.password ?? '';
      const username = read.values?.username ?? '';
      if (password === '') {
        throw new BridgeFailure('EMPTY_PASSWORD');
      }
      if (username.length > MAX_USERNAME) {
        password = '';
        throw new BridgeFailure('INVALID_VALUE');
      }
      const bytes = encoder.encode(password);
      password = ''; // a string cannot be wiped; drop the only reference
      return this.remember(await this.bridge.save(session, current.page, username.trim(), bytes), current);
    } catch (e) {
      return { kind: 'failed', code: codeOf(e), ...(e instanceof BridgeFailure && e.site !== undefined
        ? { site: e.site } : {}) };
    }
  }

  /** *Generate a password for this site*: the page must have a new-password field; suggests its username. */
  private async generatePrepare(): Promise<Outcome> {
    try {
      const current = await this.onPage();
      const found = await this.check(current, 'new');
      return { kind: 'generate-form', username: (found.suggestion ?? '').trim().slice(0, MAX_USERNAME) };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e) };
    }
  }

  private async generate(instance: string, username: string, options: GenerateOptions): Promise<Outcome> {
    try {
      const current = await this.onPage();
      const session = this.sessionOf(instance);
      await this.check(current, 'new');
      return this.remember(await this.bridge.generate(session, current.page, username.trim(), options), current);
    } catch (e) {
      return { kind: 'failed', code: codeOf(e), ...(e instanceof BridgeFailure && e.site !== undefined
        ? { site: e.site } : {}) };
    }
  }

  /**
   * *Confirm*: only the proposal this popup was shown, on the same page. A save answers what the app did; a
   * generate checks the form again, lets the app write the login, and only then fills its new password into the
   * new-password field and its confirmation (and the username), then drops it.
   */
  private async confirmWrite(instance: string, token: string): Promise<Outcome> {
    const proposal = this.proposal;
    try {
      if (proposal === null || proposal.instance !== instance || proposal.token !== token) {
        throw new BridgeFailure('NOT_FOUND');
      }
      const current = await this.onPage();
      if (current.page.origin !== proposal.origin) {
        throw new BridgeFailure('PAGE_CHANGED');
      }
      const session = this.sessionOf(instance);
      if (proposal.kind === 'save') {
        const what = await this.bridge.confirmSave(session, current.page, token);
        this.proposal = null;
        return { kind: 'done', what };
      }
      await this.check(current, 'new');
      const answer = await this.bridge.confirmGenerate(session, current.page, token);
      this.proposal = null;
      let password = '';
      try {
        try {
          password = decoder.decode(answer.secret.value);
        } finally {
          answer.wipe();
        }
        try {
          await this.write(current, 'new', proposal.username, password);
        } catch {
          throw new BridgeFailure(GENERATED_NOT_FILLED); // the login exists in Hatchlock all the same
        }
      } finally {
        password = '';
      }
      return { kind: 'done', what: 'filled' };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e) };
    }
  }

  private async cancelWrite(instance: string, token: string): Promise<Outcome> {
    const proposal = this.proposal;
    this.proposal = null;
    if (proposal !== null && proposal.instance === instance && proposal.token === token) {
      const session = this.bridge.session(instance);
      try {
        if (session !== null) {
          await this.bridge.cancelWrite(session, token);
        }
      } catch {
        // the proposal ends with the session or expires in the app anyway
      }
    }
    return { kind: 'done', what: 'cancelled' };
  }

  /**
   * *Search in Hatchlock* (concept 5.6): on a page without a login, the app shows a picker for the page's origin and
   * the user chooses one login there. Only the origin goes; nothing of the vault comes back but "the picker is
   * open". Never on a page that imitates a saved site.
   */
  private async pick(instance: string): Promise<Outcome> {
    try {
      const current = await this.onPage();
      if (current.imitation) {
        throw new BridgeFailure(PICK_LOOKALIKE);
      }
      await this.bridge.pick(this.sessionOf(instance), current.page);
      return { kind: 'done', what: 'picking' };
    } catch (e) {
      const code = codeOf(e);
      // the app answers a bare LOOKALIKE here; the popup's own warning names the site
      return { kind: 'failed', code: code === 'LOOKALIKE' ? PICK_LOOKALIKE : code };
    }
  }

  /**
   * *Open in Hatchlock* beside a login's password check badges: the app opens its window with the password check at
   * that login. Only for a candidate of the last view that has a flag, on the same page; only its ref and the page's
   * origin go, and nothing comes back but `ok`.
   */
  private async openHealth(instance: string, ref: string): Promise<Outcome> {
    try {
      const { current, candidate, session } = await this.chosen(instance, ref);
      if (candidate.health.length === 0) {
        throw new BridgeFailure('NOT_FOUND');
      }
      await this.bridge.showHealth(session, ref, current.page);
      return { kind: 'done', what: 'health-shown' };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e) };
    }
  }

  /**
   * *Copy username*, *Copy password*, *Copy code*: the app puts the value on the system clipboard and clears it after
   * 20 s; the extension never touches the clipboard and never sees the value (concept 5.3). Only for a candidate of
   * the last view, on the same page; the answer tells what was copied and, for a code, how long it is valid.
   * A password or a code is the same exposure as a fill: the settings' switch of fills applies (*Fill logins* to
   * the password, *Fill one-time codes* to the code), and a `site` match needs the popup's confirmation naming both
   * hosts. A username is listed anyway: no switch, no confirmation.
   */
  private async copy(instance: string, ref: string, what: CopyWhat, confirmed: boolean): Promise<Outcome> {
    try {
      const settings = await this.settings();
      if (what === 'password' && !settings.fillLogins) {
        throw new BridgeFailure(FILL_LOGINS_OFF);
      }
      if (what === 'totp' && !settings.fillCodes) {
        throw new BridgeFailure(FILL_CODES_OFF);
      }
      const { current, candidate, session } = await this.chosen(instance, ref);
      if (what === 'totp' && !candidate.hasTotp) {
        throw new BridgeFailure('NO_TOTP');
      }
      const site = what !== 'username' && candidate.match === 'site';
      if (site && !confirmed) {
        throw new BridgeFailure('CONFIRM_SITE');
      }
      const copied = await this.bridge.copy(session, ref, current.page, what, site);
      return { kind: 'copied', ...copied };
    } catch (e) {
      return { kind: 'failed', code: codeOf(e) };
    }
  }
}
