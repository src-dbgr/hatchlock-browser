# Hatchlock for the browser

The browser extension of [Hatchlock](https://github.com/src-dbgr/hatchlock), a local password
manager. It fills a login of the vault into the current page on your click, through the Hatchlock
app running on your computer – no cloud, no network.

**Status:** in development (phase 1, the MVP of the concept). Not published in any store yet, and
the app does not register it yet (see [Extension ids](#extension-ids)).

The design, the threat model and the reviews are in the app repository:
[docs/concepts/browser-extension.md](https://github.com/src-dbgr/hatchlock/blob/main/docs/concepts/browser-extension.md)
(the concept) and [docs/API.md](https://github.com/src-dbgr/hatchlock/blob/main/docs/API.md),
section "Browser bridge" (the protocol).

## What it does

* **Toolbar popup** (and a keyboard command, `Alt+Shift+H` by default, that only opens it):
  * Hatchlock not running: *Start Hatchlock* (the relay starts the installed app, detached).
  * Hatchlock locked: *Open Hatchlock*; you unlock in the Hatchlock tab. The extension never asks
    for your master passphrase.
  * Not connected: *Connect to Hatchlock*, then type the 6-digit code that Hatchlock shows.
  * Connected: the logins of the current page's origin, grouped by vault, with title, username and
    the matched host. *Fill* writes username and password into the page. A login of another
    address of the same site (a `site` match) needs a second click on a confirmation that names
    both hosts. *Copy username*, *Copy password* and *Copy code* make the **app** copy the value to the
    system clipboard and clear it after 20 seconds if it still holds it: the value never comes into the
    browser, and the popup says "Copied — cleared in 20 s" (for a code, also how many seconds it stays
    valid). A copied password or code counts against the app's budgets like a fill, needs the app's
    confirmation for a protected login and, for a login of another address of the site, the same
    confirmation naming both hosts as *Fill*; a copied username counts as a lookup. *Fill* stays the
    main button: a copy reaches the whole system's clipboard (other programs, a clipboard history or
    sync) for up to 20 seconds, and the app clears it at once when it locks. *Fill code* writes the
    code into a field marked `autocomplete="one-time-code"`.
  * **The code after the login:** when you fill a login that has a one-time code, the background
    remembers which login it was, for that tab and origin, in memory only (never in storage, never a
    secret). When you open the popup (or the menu inside the page opens Hatchlock) on the next page of
    that site and it has a one-time-code field, that login comes first, with *Fill code* as its main
    button: one click (after the usual 600 ms), no choosing again; nothing is filled without the click.
    The memory ends after 5 minutes, when the tab closes or loads a page of another origin (or one
    whose address the extension may no longer read), when the code was filled, and when the session
    ends (a lock, *Disconnect*, the app forgetting it). The app gives every lookup new handles, so the
    login is found again by its title, username, matched host and kind of match; if two logins of the
    vault look the same, nothing is offered.
  * A page without logins that resembles a saved site gets, instead of "No logins", a warning that
    names both hosts (with the punycode of a confusable one) when the resemblance is strong (a
    homograph, `github.com.evil.example`, `paypal.secure-login.com`): "This is not github.com"; or a
    calm notice when it may be a sister site (`amazon.de` for `amazon.com`, `github-login.example`, one
    edit): "You saved a login for amazon.de, not for this site." Nothing is offered to fill there.
  * *Search in Hatchlock* on a page without logins (the site moved to another domain, the login was
    saved for an app, a new sign-in page), never on one that imitates a saved site: the app comes to
    the front and shows a picker with the page's address; you search and choose one login there,
    optionally adding this website to it. Only the page's origin goes to the app, never a search;
    open the popup again and that one login is listed (*Chosen in Hatchlock*) for one fill within
    five minutes, with every check and budget of a fill.
  * The app's password check beside each login: *Weak password*, *Used elsewhere*, *Over a year old*
    and *Found in a leak* (the last only after you checked a leak list file in the app during this
    unlock), and *Open in Hatchlock*, which opens the app's password check at that login. Only these
    flags come from the app: never a password, a hash, a score or how many other entries share it; and
    none for a login protected by re-prompt, nor for a password the extension saved or generated until you run
    the check in the app. When the app had no room to run the check, the popup says the passwords are not
    checked.
  * *Save this login* (under *Save or generate*): reads the username and the password you typed into
    the visible form at this click (the same visibility checks as a fill; a confirmation field must
    match) and sends them to the app, which proposes a new login for this website or a new password
    for your saved login with that username; nothing is saved before *Confirm*. An update keeps the
    old password in Hatchlock as previous password.
  * *Generate a password for this site* on a sign-up or change-password page: the username
    (suggested from the page's email or username field) and the generator's options (the app's
    defaults: 32 characters of every kind, or 6 words). On *Confirm* the app saves the login first and
    only then answers its new password, which is filled into the new-password field and its
    confirmation.
  * Both need *May save logins* for this browser, granted in the Hatchlock app (off by default; the
    app asks on the first try). New logins only for `https` pages, never for a page that imitates a
    saved site, never into another website's login. The password goes to the app as bytes and is
    dropped; nothing is stored here. Save, Generate and Confirm wait 600 ms like Fill.
  * **Cards and identities** on a page with a payment form or an address or contact form (fields marked with
    autocomplete tokens such as `cc-number`, `cc-exp`, `postal-code`, `email`, or for an address form without
    tokens fields plainly named `firstname`, `zip`, `city` …): under *Payment cards* and *Identities* the popup
    lists the first 10 of each from the app (favourites first; the others cannot be filled from the browser), with
    a title, a card's brand and last four digits, and whether it is protected; never a number, a name or an
    address. It names the details the form will receive ("This form receives: name, e-mail, address"). *Fill*
    (guarded like every fill) checks the form again and asks the app for exactly the parts of the fields the page
    marks for them, each part only into its own field: the card number only into `cc-number`, the security code
    only into `cc-csc`; split expiry fields, month and year selects, a two-digit year and `MM/YY` or `MM/YYYY`
    inputs are filled in the form they take; a value that does not fit a field leaves that field alone. Fields
    that look disguised (smaller than 16×16 pixels, much lower than the form's other fields, or with invisible
    text) are not filled, and the fill writes only into exactly the fields it checked. Never a card's PIN or an
    identity's document number. Cards only on `https` pages; neither kind on a page that imitates a saved site,
    nor inside frames (not offered while a frame's login is).
    * **Every card** needs your click in the Hatchlock app, which names the card and the page (a protected card
      asks for your master passphrase there instead; the app turns that on for new and imported cards).
    * **Identities** need *May fill identities* for this browser, granted in the app (off by default; the app asks
      at the first fill). An identity's address, phone and birth date, and every identity on an `http` page
      (which the popup marks as not secure), need a second click in the popup that names them.
    * Each fill counts as one secret of the app's budgets and shows in the app as it happens.
  * **Logins inside frames of the same site**: when the top page has no focused field and no password field
    of its own, and exactly one frame has the focused field (else exactly one frame has a password field), and
    that frame has **the top page's own origin** and is a direct child of it, the popup offers that origin's logins
    and Fill, the code, copies, Save and Generate act on that frame's document. **A login form in a frame of
    another site** (an identity provider's sign-in embedded in a shop) is named, never filled: "This page embeds a
    login form of `login.idp.example`. Hatchlock fills only on the page itself or in frames of the same site." The
    reason: a page can put
    a frame of another site into a sandbox that keeps that site's origin (an `<iframe sandbox>` whose attribute it
    removes after loading, or its own CSP `sandbox`, which the frame inherits), which switches off that site's own
    defences and which neither the frame nor the extension can see. Sandboxed frames, opaque origins, frames nested
    in other frames and frames without an address of their own (`about:srcdoc`, `about:blank`, `data:`, `blob:`)
    are never filled either; the popup says so. For a frame of another site with an `http` or `https` address of
    its own, the notice offers *Open `<host>` in a new tab* (popup and side panel; the host set off in monospace, the
    whole origin such as `http://bank.example:8443` when the scheme is `http` or the port is not the default, a
    punycode host also in its Unicode form; the button waits like *Fill* before it takes a click): your click opens that frame's page in a new tab next to the page, where it is the top
    page and fills as usual (its own lookup, with the usual lookalike checks). Only the frame's origin and path are
    opened, never its query or fragment; see *Frames* under *Security notes*.
  * *Disconnect this browser* deletes the key here and tells the app.
  * *Settings* opens the settings page.
* **Side panel** (Chrome, Edge: the side panel; Firefox: the sidebar): the popup's content in a larger window that
  stays open: the same status, logins of the active page and buttons, with the same checks. Open it with *Open in
  side panel* in the popup (or from the browser's side panel or sidebar menu). It follows the active tab of its
  window: on a tab switch or when the page starts loading, what it showed goes at once, and it asks again for the
  page then shown. After *Fill* it stays open and says "Login filled."; a fill, save or copy that finishes after you
  switched tabs only says "Done on the previous page." It reads a page only where the browser lets the extension
  read it, which needs your click on the Hatchlock button (or its shortcut) on that page: opening or clicking in the
  panel grants nothing (see *Side panel* under *Security notes*). Otherwise it says so and offers *Check again*; it
  also checks again when it gets the focus back. While the menu inside the page is on (its permission to access the
  websites you visit is granted), the panel could read every page, so it asks first: *Show logins for
  `<host>`*, and only that click looks at the page and asks Hatchlock; another tab or page brings the button back
  (except the page you opened the panel from with *Open in side panel*).
* **Menu inside the page** (off by default; turn it on in the settings): a small Hatchlock button
  appears inside the right edge of the login field you click into. The button **never fills** and
  knows no login: clicking it opens Hatchlock's popup (where the browser allows an extension to
  open it, as Chrome does) or a small Hatchlock window over the browser window (Firefox, or when
  the popup cannot open), showing the logins for that page; you choose one there as usual. From the
  field, `Alt+Down` moves to the button (`Enter` or `Space` then opens Hatchlock) and `Escape`
  hides it. No button inside frames, on pages that are not `http`/`https`, or on sandboxed
  pages; in Firefox also none on very large pages (more than 20,000 elements), where the search
  for covering elements described below would take too long (use the toolbar button there).
* **Settings page** (the *Settings* link in the popup, or the extension's *Options*/*Preferences* in the
  browser's extension manager; it opens in a tab). Saved in this browser profile only (`storage.local`), never
  a secret:
  * Settings in `storage.local` can be read and changed by the extension's content scripts, so while the menu
    inside the page is on a compromised page renderer could reach them. No setting can weaken a security check:
    each only turns a feature off, or on where it still needs your click in Hatchlock's own UI (and, for the
    menu, a permission the browser grants only on your click); the appearance changes colours.
  * *Fill logins* and *Fill one-time codes* (both on by default). Turned off, the background refuses the click
    (`FILL_LOGINS_OFF`, `FILL_CODES_OFF`) before it asks the app for anything, and the popup says so. They apply to
    *Copy password* and *Copy code* too (the same exposure); *Copy username* is not affected.
  * *Menu inside the page* (off by default). Turning it on asks the browser for the permission to access the
    websites you visit (`http://*/*`, `https://*/*`): the button has to be added to their pages. The menu looks
    there only at which focused field is a login field and where it is. If the browser refuses, the menu stays off; if the
    permission is later removed in the browser's extension settings, the switch shows off and says why. Turning
    the menu off gives the permission back, and buttons already shown in open pages go away. It appears in pages
    opened or reloaded after turning it on. (Earlier versions saved this switch as on without offering the menu;
    that stored value is read as off.)
  * *Copy the one-time code after filling a login* (off by default). On, right after *Fill* of a login
    with a code the background asks the **app** to copy that code (`copy` with `totp`, as *Copy code*;
    the app clears the clipboard after 20 seconds), and the popup stays open to say so, with how long the
    code is valid, or why it was not copied (the fill stays done). It needs *Fill one-time codes*; a
    login of another address of the site is copied only through the confirmation naming both hosts
    that its *Fill* needed. The app releases at most one secret a second, so the copy waits a little
    over a second after the fill's password; it counts against the app's budgets like *Copy code*.
  * *Cards* and *Identities* (both on by default). Turned off, the popup asks the app for none of that kind and
    the background refuses a fill of one (`CARDS_OFF`, `IDENTITIES_OFF`).
  * *Appearance*: automatic (follows the system's light or dark mode, the default), dark or light, for the popup
    and the settings page.
  * *Keyboard shortcut*: shows the current shortcut and how to change it (Chrome:
    `chrome://extensions/shortcuts`, Edge: `edge://extensions/shortcuts`; Firefox: *Add-ons and themes*, gear
    button, *Manage Extension Shortcuts*).
  * *Disconnect this browser*, as in the popup.
* Several running Hatchlock instances (vault folders) are supported: one connection each.

Not yet: filling inside frames (also no cards or identities there), saving logins automatically on submit (not
planned), the menu inside the page for payment and address fields.

**Languages:** English and German. The browser shows the extension in its own UI language when there is a
catalog for it (`static/_locales/<language>/messages.json`, the WebExtension standard), and in English otherwise;
the name and description in the extension manager and the stores come from the same catalogs. All texts go
through `i18n.getMessage` (`src/shared/i18n.ts`: typed keys and named placeholders); the tests check that every
language has the same keys and placeholders and that every key the code uses exists.

**Accessibility:** the popup, the settings page and the button inside the page aim at WCAG 2.2 level AA:
keyboard use throughout, a visible focus, names and states for assistive technology, announcements of what
changed, contrast in both appearances, targets of at least 24 by 24 pixels. Details, and what was only tested
outside a real browser: [docs/accessibility.md](docs/accessibility.md).

## How it talks to the app

```
popup ──▶ background ── native messaging ──▶ hatchlock-bridge (relay, part of the app) ── socket ──▶ Hatchlock
```

* The browser starts the relay `hatchlock-bridge` of the installed app through native messaging
  (host name `app.hatchlock.bridge`), and only for the extension ids its host manifest allows.
* **Pairing:** the app shows a 6-digit code; you type it into the popup; the app returns a pairing
  key `K_p` once. The extension keeps it as a **non-extractable** WebCrypto key in its IndexedDB,
  with the pairing id beside it (never `storage.sync`; not `storage.local`, which content scripts can
  read: an id kept there by an earlier version is moved once and deleted there).
* **Sessions:** per instance, `hello` with fresh nonces; `K_h` and `K_enc` are derived with
  HKDF-SHA-256, and the app proves that it holds the pairing with an HMAC-SHA-256 over the
  transcript. Every later message is AES-256-GCM under `K_enc` with the nonce
  `direction || sequence`; each side accepts only the next sequence number. Any failure ends the
  session. The relay forwards opaque frames and never sees a password or a code.
* **What the extension can ask for:** the candidates of one origin (scheme, host, port: never a
  path or a full URL), one secret of one listed candidate, `copy` (the app copies a username, password or code of
  one listed candidate to the system clipboard), `unpair`, `pick` (a picker
  in the app for the page's origin; the login chosen there comes with the next lookup), and `health.show` (the
  app opens its password check at one listed candidate; only the ref and the page's origin go). No listing, no
  search. The app enforces its own budgets (20 secrets per unlock, 60 per pairing and day, then a
  click in the app per secret: `CONFIRM_IN_APP`), re-prompt (`REPROMPT`: confirm in the app), and
  shows every released secret as it happens.

## Security notes

* **Permissions:** exactly `nativeMessaging`, `activeTab`, `scripting`, `storage` at install, and in Chrome and Edge
  `sidePanel` (the API permission for the side panel: no access to any page, no install warning; Firefox's
  `sidebar_action` needs none). The settings page adds none. No host permissions at install, no `<all_urls>`, no content script in the manifest, no
  `externally_connectable`, no clipboard permission, no network access (the extension pages' CSP is
  `default-src 'none'`). The only optional permission is `optional_host_permissions` `http://*/*` and
  `https://*/*`, requested only when you turn on the menu inside the page (in that click) and removed when you
  turn it off. Only while the menu is on **and** the permission is granted does the background register the
  menu's content script (`scripting.registerContentScripts`: top frame only, `document_idle`); it unregisters
  it when either ends (`storage.onChanged`, `permissions.onRemoved`).
* **Filling:** only on your click in the popup, into the top document or one frame. A probe reports the
  top document's `self.origin` (so a sandboxed document, origin `"null"`, gets nothing), which must
  equal the origin of the tab's URL from the tabs API. The fill goes into exactly the probed
  document (Chrome: its `documentId`, and a page without one is not filled; Firefox: the tab's top
  frame) and checks `self.origin` again. All checks run before any write; the `input`/`change`
  events are dispatched after all writes; an empty value is never written; the form is never
  submitted. The scripts use only accessors and methods taken from the prototypes (DOM
  clobbering). The form is checked before any secret is requested, so a page without a usable
  form costs nothing of the app's budget.
* **Frames** (concept 6.6): a second probe (`allFrames`, only the frames the browser lets the extension
  reach) describes each document; the frame and its document id or frame id come from the browser's
  injection results, never from the page, and there is no message channel a frame could use to name itself.
  A frame is offered only while the top page passes the probe above, only if the top page itself has neither a
  focused nor a password field (a frame that takes the focus cannot take the popup over), and only if it has
  exactly the top page's origin, is a direct child of the top document (`parent === top`), its address has
  exactly that origin and its frame element carries no `sandbox` attribute. The background refuses any other
  frame target (`FRAME_REFUSED`), and the fill script refuses on its own, before any write, unless it runs in a
  direct child of the top document whose frame element it can see (which the browser shows only to a document
  of the parent's origin), with no `sandbox` attribute on it and its own address. At the click the tab must
  still show the top page's origin, and the fill goes into exactly the probed frame document (Chrome: its
  `documentId`, so a frame that navigated is gone; Firefox: the frame id, and the script checks `self.origin`).
  **Limits:** frames of another site are not filled at all, since their sandbox flags cannot be verified.
  *Open `<host>` in a new tab* instead opens such a frame's page as a top page, only on your click
  (`tabs.create` with the page's tab as opener; it needs no permission, and the manifest has none for it). The
  address comes from the frame's own document as the probe sees it in the extension's isolated world (the page
  cannot rewrite it, only navigate the frame within its origin), and the background checks it again: only
  `http`/`https`, exactly the origin the browser enforces for that frame (`self.origin`; never an opaque one, never
  `about:`, `data:`, `blob:`, `javascript:` or any other scheme), no user name or password, and only origin and
  path are kept. Query and fragment are dropped because an embedded sign-in often carries one-time state there
  (OAuth `state`, `code`, nonces, session hints) that should not be replayed in a second tab or land in its
  history; the frame's page without them is the sign-in page the site expects to be opened directly. A site that
  needs its query to show the form then shows its own start page, which is the same as typing the host. The
  address never goes to the popup (it sends only `open-frame-tab`) or to the app, and the click acts only while
  the tab still shows the same top page. The probe reaches a frame of another site only where the browser lets
  the extension in (in Chrome, `activeTab` does not cover cross-origin frames, so in practice only while the host
  permissions of the menu inside the page are granted); otherwise the frame is not seen and nothing is offered. In
  Firefox, frame ids survive a navigation, so a frame that navigates to another page of the same origin between
  the lookup and the fill is filled there (the same origin's logins, as for the top document).
* **Field checks:** every target must be an enabled, writable input, connected, fully inside the
  viewport, at least 8x8 pixels and `visibility: visible`. The field and every ancestor in the
  **flat tree** (through slots and shadow hosts, closed shadow roots included through the
  browser's extension API), `html` and `body` included, must have `display` other than `none`, an
  opacity of 1, and no `filter`, `backdrop-filter`, `clip-path`, mask or `mix-blend-mode` other
  than `normal`. The field must be the topmost element at nine points (a 3x3 grid inset from its
  edges). A login form is a form with exactly one visible password field; a `new-password` field
  makes it a sign-up form, which is refused; a focused text field counts as the username only
  before the form's password field or when it names a login.
* **Chromium vs Firefox:** Chromium also requires every target to be reported visible by
  IntersectionObserver v2, which accounts for anything painted over the field. **Firefox has no
  IntersectionObserver v2 and relies on the heuristics above** plus one more: an element that takes
  no pointer events is not seen by `elementsFromPoint`, so the script looks for a visible element
  with `pointer-events: none` that paints (a background, an image, replaced content such as
  `img` or `canvas`), covers one of the nine points and may be above the field (later in tree
  order, or positioned with a z-index that is not negative). Its limits: overlays inside shadow
  trees and pseudo-elements are not seen, text or borders alone do not count as covering, and an
  element that is really below the field may be counted (the fill is refused then). The stricter
  rules can also refuse legitimate pages: a page (or another extension, such as a dark mode in
  filter mode) that sets a `filter` on `html`, or a filled label background over the field.
* **Menu inside the page** (concept 7.4; the 2025 DOM-based extension clickjacking research made injected
  buttons transparent, covered them, or moved them under the cursor):
  * The content script holds no secret, never fills and never receives a candidate. Its only message is
    `inline-open` ("open Hatchlock"), which carries nothing, not even a position; the answer says only whether
    something opened. The fill happens in the popup or window, through the path above with all its checks. It
    reads no storage; it listens to `storage.onChanged` only to remove its button when the menu is turned off or
    is no longer in effect (the background writes that after every change of the setting or the permission).
  * It uses no method or property of the document or of a page element that the page could replace by naming
    an element (DOM clobbering): all are taken from the prototypes. A check that throws counts as failed.
  * The button is in a **closed** shadow root of a host in the **top layer** (`popover="manual"`), appended to
    `html` (no layout shift, outside the page's own tree). Its styles are `!important` rules of the shadow root,
    from constructed style sheets (no inline style, so the page's CSP is not involved; a `<style>` element in the
    shadow root where a browser does not let the content script adopt them), which beat any rule of the page. Content outside the top layer cannot paint over it.
  * On every show and before acting on a click: the field passes the field checks (connected, in the viewport,
    8x8 at least, visible, opacity 1 and no filter, clip, mask or blending up to the root, on top at its centre);
    the button is where it was put, 24x24, `visibility: visible`, opacity 1, no transform, zoom, filter, clip, mask
    or blending on it or on `html`, the topmost element at its centre and four corners, with no other top-layer
    element (popover, modal dialog, fullscreen element, open select picker) over it or painting a backdrop, and,
    in Chromium, reported visible by IntersectionObserver v2. Without it (Firefox), at show and at the click the
    shadow trees of the page (closed ones through the browser's extension API) are searched for top-layer
    elements too, at show, at the click and every 250 ms while the button is shown; every shadow root found gets
    capture listeners for `toggle` and `close`, which restart the display time as for the document. A page with
    more than 20,000 elements counts as covered, so it gets no button in Firefox.
  * A `MutationObserver` watches the host, `html`, `body` and every element's `style`, `class`, `hidden`, `open`,
    `popover` and `inert`; popover toggles, scrolling and resizing are watched too. Any change to the host that
    is not ours (an attribute, a style, `hidePopover`, removal) takes the button away until the field is focused
    again; a change on `html`, `body`, the field's ancestors or anything over the button, a move, or another
    popover opening restarts the display time. When the page's window loses the focus the button goes; when it
    gets it back, the display time restarts.
  * A click counts only if it is trusted (`isTrusted`), on the button, at least 500 ms after the button last
    appeared, moved or changed, with the field still where the button was put for it; at most one request a
    second. Pressing the button keeps the focus in the field.
  * The background accepts `inline-open` only from this extension's content script in the **top frame** (frameId
    0) of a tab whose current URL (tabs API) has the sender's origin (Chrome also checks `sender.origin`, so a
    sandboxed document is refused), from the active tab, while the menu is on and permitted; per tab at most once
    a second and six times a minute, and fifteen times a minute for all tabs together.
  * It opens the toolbar popup with `action.openPopup` where the browser allows that; otherwise a small
    extension window (`windows.create`, type `popup`) with `popup.html?tab=<id>&t=<token>`, a fresh random
    128-bit token, placed by the background over the browser window (centred, below the toolbars), never where
    the page or the cursor is. That window has a tab, so the popup's gate (no tab) does not admit it; it has its
    own: exactly that URL, from exactly the tab of the window the background created (checked once
    `windows.create` has answered), in its top frame, claimed within 30 seconds and then alive while used (10
    minutes idle at most), ending when the window closes or another window opens for the same tab; and its `view`
    only for the tab named in the token's expectation. One window per tab, at most four (the oldest is closed);
    a window for another tab leaves the first one open. Chrome keeps these expectations in `storage.session`
    (readable only by the extension's own pages and background; the extended idle time is written through at
    most once a minute), so a restarted service worker still knows an open window; an expired expectation is
    refused, but the window is never closed for it; Firefox keeps them in memory (if its background is restarted, an open window stops working and
    has to be opened again). The fill then goes into that tab, as for the toolbar popup.
  * In the popup and in that window, *Fill*, *Fill code*, the copy buttons and *Disconnect* are unavailable
    (`aria-disabled`, so they keep the keyboard focus and a screen reader announces them as unavailable, with the
    reason) and ignore clicks until the list has been shown, with the window focused, for 600 ms; the time restarts on
    every re-render, when the window gets the focus back, and on every pointer press or key press while the
    buttons are still unavailable (clicking on and on never gets through). A page that opens Hatchlock just before you click
    cannot have that click land on *Fill*.
  * Each UI (the toolbar popup, each window, each side panel) keeps its own view and candidates in the background,
    so a *Fill* always acts on the tab that UI showed.
  * What the page can still do: keep the button from working, or make it appear while you are about to click;
    such a click opens the Hatchlock popup or window, which shows what it would fill and where.
* **Side panel and `activeTab`:** the browsers grant `activeTab` only for a user action on the extension: Chrome
  for a click on the toolbar button, its keyboard shortcut, a context menu item or an omnibox suggestion, until the
  tab loads a page of another site or closes; Firefox for the toolbar button, a page action, a context menu item or a
  `commands` shortcut, until the tab loads any other document. Neither documents a grant for opening the side panel
  or sidebar, or for a click inside it, so the extension assumes none. The panel therefore works on a tab only after
  you clicked the Hatchlock button (or used its shortcut) on that page (then also later, after switching back, while
  the grant lasts), or while the optional host permissions of the menu inside the page are granted. On any other tab
  the browser withholds the tab's URL; the background then answers `no-grant` **without probing the page or sending
  its address to the app**, and the panel says "Click the Hatchlock button … on this page". *Open in side panel* in
  the popup opens it during the popup's own click (`sidePanel.open`, Chrome 116; `sidebarAction.open`, Firefox), so
  the tab the popup was opened for is granted at once. The toolbar button keeps opening the popup.
  * **Under the host permissions** (menu inside the page on), every page is readable, and building the view would
    probe each page you visit and send each origin to the app. So the background first checks
    `permissions.contains` for the page's origin: if it holds a host permission, it answers `ask` (the page's host
    from the tab's URL only) without probing the page or sending its address to the app, and the panel shows *Show
    logins for `<host>`*; only that click (a `view` with `show`) builds the view. A tab switch or a page load asks
    again. One exception, the hand-off: *Open in side panel* tells the background (before the panel exists) the tab
    and origin the popup showed under its own click's grant; the panel's first view of exactly that tab and origin,
    within 30 seconds, is built at once, once. Without host permissions a readable page can only come from your action
    on it (`activeTab`), and its view is built at once.
  * Every such decision is bound to an origin: the one the background let through, or the one the click approved
    (`show` carries it). The view, and the views after *Start Hatchlock* or the pairing, is built only while the tab
    still shows exactly that origin; for another one (the tab navigated in between) the answer is `ask` for the new
    page, before anything is probed or sent to the app.
  * The panel's requests reach the background as `{ panel, window, request }`, accepted only from the extension's own
    `panel.html`, not in a tab; `panel` is a random 128-bit name the panel chose when it loaded, so each window's
    panel has its own view and candidates. The background keeps those of the 8 most recently used panels and drops
    a panel's when its window closes. Every click is checked against the tab and origin of that panel's last view, as
    in the popup: the tab must still be the active one and show the same origin (`PAGE_CHANGED` otherwise), and the
    fill goes into exactly the probed document.
  * A panel never shows the logins of a tab other than the active one of its window: on a tab switch, or when the
    shown tab starts loading, it drops its view (with any confirmation or proposal) before it asks again, and an
    answer that arrives for a tab or page it no longer shows is dropped. Of a fill, save or copy still on its way only
    that it was done is shown ("Done on the previous page.", "Copied on the previous page — cleared in 20 s."), never
    anything of the earlier page; a failure or a proposal for it is dropped. The 600 ms guard of *Fill* restarts with
    every new view.
* **Secrets in the extension:** only the background sees one, for one fill. Decrypted bytes are
  overwritten right after use; nothing secret is written to any storage or log (there are no
  `console` calls; the build fails if one appears). JavaScript strings cannot be wiped: the value
  passed to the page exists as a string for the duration of the fill, as the concept states (8).
* **Messages to the background:** from the extension's own pages, recognised by the extension id and the
  exact page URL: the popup and the side panel (not in a tab, each panel under its own name) may send their requests; the settings page may send only `disconnect` (no view, no
  candidates, no fill). While the menu inside the page is on: `inline-open` from its content script and the
  popup's requests from the extension window it opened, each through its own gate (above). Settings are read
  and validated on every fill; anything unknown or malformed falls back to the default.
* **`UNPAIRED` never deletes the key** (an error in clear is unauthenticated); the popup offers
  *Connect again* and *Forget*. A host whose `hello` MAC does not verify is shown as "This is not
  your Hatchlock" and gets nothing.

## Build

Requirements: Node 26 (pinned in [`mise.toml`](mise.toml) and [`.nvmrc`](.nvmrc)).

```sh
npm ci
npm run check     # typecheck + lint + unit tests + build: the repository's check
npm run build     # development builds: dist/chrome, dist/firefox
npm run package   # store builds and zips: dist/hatchlock-{chrome,firefox,source}-<version>.zip
```

`npm run package` refuses to run unless the working tree equals `HEAD`, so the store zips and the
source zip (`git archive HEAD`) come from the same files; builds copy only the files of `static/`
that git tracks.

The code is TypeScript (strict), bundled with esbuild and not minified, so the store packages can
be reviewed against this repository. There are no runtime dependencies. One source, two manifests
([`scripts/manifest.mjs`](scripts/manifest.mjs)): Chrome and Edge use a service worker, Firefox an
event page (`background.scripts`). The zips are reproducible (sorted entries, fixed times), and
packaging never uploads anything.

## Load the unpacked extension (development)

* **Chrome, Edge, Brave:** open `chrome://extensions` (`edge://extensions`), turn on *Developer
  mode*, click *Load unpacked* and choose `dist/chrome`.
* **Firefox (140 or later):** open `about:debugging#/runtime/this-firefox`, click *Load Temporary
  Add-on* and choose `dist/firefox/manifest.json`. A temporary add-on is removed when Firefox
  quits.

The extension then needs the app's relay registered for its id (next section).

## Extension ids

| Build | Id |
|---|---|
| Chrome, Edge, Brave: unpacked development build (`dist/chrome`) | `mhcopiloajlhhfohjljlihddjfkhhnij` (canonical caller `chromium:mhcopiloajlhhfohjljlihddjfkhhnij`) |
| Firefox: development and store | `{886c2afe-c3e4-4e42-aef0-1959e5d81be4}` (canonical caller `gecko:{886c2afe-c3e4-4e42-aef0-1959e5d81be4}`) |
| Chrome Web Store, Edge Add-ons | assigned by the stores when the listings are created |

* **Chrome:** the development manifest carries a `key`, the public key in
  [`keys/chrome-dev-public-key.txt`](keys/chrome-dev-public-key.txt), which fixes the id of the
  unpacked build. Only the public key is in this repository; the private key was not kept (it is
  not needed to load an unpacked build, and the stores sign with their own keys). The store build
  (`npm run package`) has no `key`.
* **Firefox:** the add-on id is a random GUID chosen for this extension, so nobody can claim a
  readable id first. It is the same for development and AMO.

**The development ids are for development only.** Anyone can give an unpacked extension the same
Chrome id by copying the public key, and anyone can load a temporary Firefox add-on with the same
add-on id, so a host registration for a development id lets such an extension talk to the relay
(it still needs a pairing confirmed in the app). The app must never register the Chrome
development id in a normal *Set up browsers*; the proposal for the app is a separate, explicit
`hatch browser setup --dev` that warns about this. The Firefox GUID is also the id the AMO listing
will use; once that listing exists, no other add-on can be signed with it, but a temporary add-on
(developer action in that browser profile) still can.

The app's `ExtensionIds` still holds placeholders, and while it does, *Set up browsers* registers
nothing. Until the app knows these ids, a developer can write the host manifest by hand, for
example for Chrome on macOS in
`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/app.hatchlock.bridge.json`:

```json
{
  "name": "app.hatchlock.bridge",
  "description": "Hatchlock",
  "path": "/Applications/Hatchlock.app/Contents/MacOS/hatchlock-bridge",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://mhcopiloajlhhfohjljlihddjfkhhnij/"]
}
```

and for Firefox in `~/Library/Application Support/Mozilla/NativeMessagingHosts/app.hatchlock.bridge.json`
with `"allowed_extensions": ["{886c2afe-c3e4-4e42-aef0-1959e5d81be4}"]` instead of
`allowed_origins` (other systems: concept, section 10.2). Keep the file and its folder writable by
you only, and remove it when you stop developing.

## Layout

```
src/bridge/       crypto (HKDF, HMAC, AES-GCM, base64), secret frames, relay port, session, bridge, pairing store
src/background/   the background: browser APIs (main.ts), sender gate and injection (wiring.ts), the answers (controller.ts)
src/page/         the probe and fill functions injected into the page; the inline menu's content script
src/popup/        the popup, also in the side panel (panel.ts: which tab it shows, opening it)
src/options/      the settings page
src/shared/       popup/background messages, settings, page origin, browser name, host display (punycode), texts
static/           popup.html, options.html, theme.css (colours, light and dark), popup.css, options.css, icons
static/_locales/  the texts: en (the default) and de
scripts/          build, manifests, packaging, icons
test/             unit tests (vitest; jsdom for page and popup; a fake relay and app built on Node's crypto;
                  axe-core for the accessibility checks)
test/vectors/     the bridge's known-answer vectors, written by the app and identical in its repository
```

## License

[GPL-3.0](LICENSE).
