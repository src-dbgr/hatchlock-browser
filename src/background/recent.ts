/**
 * The login the user just filled, per tab, so that the next step of a two-step sign-in (the page asking for the
 * one-time code) can offer *Fill code* for it at once. In memory only, never in storage: it holds no secret, only
 * which entry of which vault was filled on which tab and origin, and it ends early:
 *
 * - after `RECENT_FILL_MS`;
 * - when the tab closes or loads a page of another origin (or one whose address the extension may not read);
 * - when the session it was filled through ends (a lock, a vault switch, a restart, *Disconnect*, *Forget*).
 *
 * The app hands out a new `ref` for every lookup, so the entry is found again in the next view by what the view
 * shows of it (title, username, matched host, kind of match), and only if exactly one candidate of that vault has
 * them. It is only ever an offer: nothing is filled without the user's click.
 */

import type { Session } from '../bridge/session';
import type { CandidateView } from '../shared/messages';
import { pageOf } from '../shared/origin';

/** How long a fill is remembered for its code. */
export const RECENT_FILL_MS = 5 * 60 * 1000;

export interface RecentFill {
  readonly tabId: number;
  readonly origin: string;
  readonly instance: string;
  readonly ref: string;
  /** What identifies the entry in the next lookup, where its ref is a new one. */
  readonly title: string;
  readonly username: string;
  readonly matchedHost: string;
  readonly match: CandidateView['match'];
  /** The session the fill went through: the memory ends with it. */
  readonly session: Session;
  readonly at: number;
}

export class RecentFills {
  private readonly byTab = new Map<number, RecentFill>();

  constructor(private readonly now: () => number = () => Date.now(), private readonly ttlMs = RECENT_FILL_MS) {
  }

  /** Remembers a login filled into the tab (replacing an earlier one of that tab). */
  remember(tabId: number, origin: string, candidate: CandidateView, session: Session): void {
    this.byTab.set(tabId, { tabId, origin, instance: candidate.instance, ref: candidate.ref, title: candidate.title,
      username: candidate.username, matchedHost: candidate.matchedHost, match: candidate.match, session,
      at: this.now() });
  }

  /**
   * The fill remembered for this tab and origin, still within its time and its session (`current` gives the open
   * session of an instance); null otherwise, and a stale one is forgotten.
   */
  get(tabId: number, origin: string, current: (instance: string) => Session | null): RecentFill | null {
    const fill = this.byTab.get(tabId);
    if (fill === undefined) {
      return null;
    }
    if (this.now() - fill.at >= this.ttlMs || fill.at > this.now() || fill.origin !== origin
      || !fill.session.alive || current(fill.instance) !== fill.session) {
      this.byTab.delete(tabId);
      return null;
    }
    return fill;
  }

  /**
   * The candidate of the new lookup that is the remembered entry: of the same vault, with the same title, username,
   * matched host and kind of match, and exactly one such. Null if there is none, or more than one.
   */
  static find(fill: RecentFill, candidates: Iterable<CandidateView>): CandidateView | null {
    let found: CandidateView | null = null;
    for (const c of candidates) {
      if (c.instance === fill.instance && c.title === fill.title && c.username === fill.username
        && c.matchedHost === fill.matchedHost && c.match === fill.match) {
        if (found !== null) {
          return null;
        }
        found = c;
      }
    }
    return found;
  }

  /** The tab closed, or its code was filled. */
  forget(tabId: number): void {
    this.byTab.delete(tabId);
  }

  /** Keeps only the fills for which `keep` holds (the vaults still unlocked). */
  retain(keep: (fill: RecentFill) => boolean): void {
    for (const [tabId, fill] of [...this.byTab]) {
      if (!keep(fill)) {
        this.byTab.delete(tabId);
      }
    }
  }

  /**
   * The tab started loading a page. `url` is the new address if the browser told it; otherwise `read` asks for the
   * tab's address. Another origin, or an address the extension may not read (the browser withdraws the access it
   * granted for the click once the tab leaves the origin), ends the memory.
   */
  async navigated(tabId: number, url: string | undefined, read: () => Promise<string | undefined>): Promise<void> {
    const fill = this.byTab.get(tabId);
    if (fill === undefined) {
      return;
    }
    let address = url;
    if (address === undefined) {
      try {
        address = await read();
      } catch {
        address = undefined;
      }
    }
    if (pageOf(address)?.origin !== fill.origin && this.byTab.get(tabId) === fill) {
      this.byTab.delete(tabId);
    }
  }

  /** Forgets every fill (*Disconnect*, *Forget*). */
  clear(): void {
    this.byTab.clear();
  }

  /** How many fills are remembered (for tests). */
  get size(): number {
    return this.byTab.size;
  }
}
