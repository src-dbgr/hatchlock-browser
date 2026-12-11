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
    both hosts. *Copy code* makes the app copy the current one-time code to the clipboard; *Fill
    code* writes it into a field marked `autocomplete="one-time-code"`.
  * A page without logins that resembles a saved site gets, instead of "No logins", a warning that
    names both hosts (with the punycode of a confusable one) when the resemblance is strong (a
    homograph, `github.com.evil.example`, `paypal.secure-login.com`): "This is not github.com"; or a
    calm notice when it may be a sister site (`amazon.de` for `amazon.com`, `github-login.example`, one
    edit): "You saved a login for amazon.de, not for this site." Nothing is offered to fill there.
  * *Disconnect this browser* deletes the key here and tells the app.
  * *Settings* opens the settings page.
* **Settings page** (the *Settings* link in the popup, or the extension's *Options*/*Preferences* in the
  browser's extension manager; it opens in a tab). Saved in this browser profile only (`storage.local`), never
  a secret:
  * *Fill logins* and *Fill one-time codes* (both on by default). Turned off, the background refuses the click
    (`FILL_LOGINS_OFF`, `FILL_CODES_OFF`) before it asks the app for anything, and the popup says so. *Copy code*
    is not affected.
  * *Coming later*: *Menu inside the page* (on), *Copy the one-time code after filling a login* (off), *Cards*
    (on), *Identities* (on). They are saved now and take effect when those features arrive; today they change
    nothing.
  * *Appearance*: automatic (follows the system's light or dark mode, the default), dark or light, for the popup
    and the settings page.
  * *Keyboard shortcut*: shows the current shortcut and how to change it (Chrome:
    `chrome://extensions/shortcuts`, Edge: `edge://extensions/shortcuts`; Firefox: *Add-ons and themes*, gear
    button, *Manage Extension Shortcuts*).
  * *Disconnect this browser*, as in the popup.
* Several running Hatchlock instances (vault folders) are supported: one connection each.

Not in the MVP: an icon or menu inside the page, filling inside frames, saving logins,
generating passwords, cards and identities (concept, section 11).

## How it talks to the app

```
popup ──▶ background ── native messaging ──▶ hatchlock-bridge (relay, part of the app) ── socket ──▶ Hatchlock
```

* The browser starts the relay `hatchlock-bridge` of the installed app through native messaging
  (host name `app.hatchlock.bridge`), and only for the extension ids its host manifest allows.
* **Pairing:** the app shows a 6-digit code; you type it into the popup; the app returns a pairing
  key `K_p` once. The extension keeps it as a **non-extractable** WebCrypto key in its IndexedDB
  and the pairing id in `storage.local` (never `storage.sync`).
* **Sessions:** per instance, `hello` with fresh nonces; `K_h` and `K_enc` are derived with
  HKDF-SHA-256, and the app proves that it holds the pairing with an HMAC-SHA-256 over the
  transcript. Every later message is AES-256-GCM under `K_enc` with the nonce
  `direction || sequence`; each side accepts only the next sequence number. Any failure ends the
  session. The relay forwards opaque frames and never sees a password or a code.
* **What the extension can ask for:** the candidates of one origin (scheme, host, port: never a
  path or a full URL), one secret of one listed candidate, `copyTotp`, `unpair`. No listing, no
  search. The app enforces its own budgets (20 secrets per unlock, 60 per pairing and day, then a
  click in the app per secret: `CONFIRM_IN_APP`), re-prompt (`REPROMPT`: confirm in the app), and
  shows every released secret as it happens.

## Security notes

* **Permissions:** exactly `nativeMessaging`, `activeTab`, `scripting`, `storage` (the settings page adds none). No host
  permissions, no `<all_urls>`, no permanent content script, no `externally_connectable`, no
  clipboard permission, no network access (the extension pages' CSP is `default-src 'none'`).
* **Filling:** only on your click in the popup, only into the top document. A probe reports the
  document's `self.origin` (so a sandboxed document, origin `"null"`, gets nothing), which must
  equal the origin of the tab's URL from the tabs API. The fill goes into exactly the probed
  document (Chrome: its `documentId`, and a page without one is not filled; Firefox: the tab's top
  frame) and checks `self.origin` again. All checks run before any write; the `input`/`change`
  events are dispatched after all writes; an empty value is never written; the form is never
  submitted. The scripts use only accessors and methods taken from the prototypes (DOM
  clobbering). The form is checked before any secret is requested, so a page without a usable
  form costs nothing of the app's budget.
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
* **Secrets in the extension:** only the background sees one, for one fill. Decrypted bytes are
  overwritten right after use; nothing secret is written to any storage or log (there are no
  `console` calls; the build fails if one appears). JavaScript strings cannot be wiped: the value
  passed to the page exists as a string for the duration of the fill, as the concept states (8).
* **Messages to the background:** only from the extension's own pages, recognised by the extension id and the
  exact page URL. The popup may send its requests; the settings page may send only `disconnect` (no view, no
  candidates, no fill). Settings are read and validated on every fill; anything unknown or malformed falls back to
  the default.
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
src/page/         the probe and fill functions injected into the page
src/popup/        the popup
src/options/      the settings page
src/shared/       popup/background messages, settings, page origin, browser name, host display (punycode)
static/           popup.html, options.html, theme.css (colours, light and dark), popup.css, options.css, icons
scripts/          build, manifests, packaging, icons
test/             unit tests (vitest; jsdom for page and popup; a fake relay and app built on Node's crypto)
test/vectors/     the bridge's known-answer vectors, written by the app and identical in its repository
```

## License

[GPL-3.0](LICENSE).
