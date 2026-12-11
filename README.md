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
  * *Disconnect this browser* deletes the key here and tells the app.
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

* **Permissions:** exactly `nativeMessaging`, `activeTab`, `scripting`, `storage`. No host
  permissions, no `<all_urls>`, no permanent content script, no `externally_connectable`, no
  clipboard permission, no network access (the extension pages' CSP is `default-src 'none'`).
* **Filling:** only on your click in the popup, only into the top document. A probe reports the
  document's `self.origin` (so a sandboxed document, origin `"null"`, gets nothing), which must
  equal the origin of the tab's URL from the tabs API. The fill goes into exactly the probed
  document (Chrome: its `documentId`; Firefox: the tab's top frame) and checks `self.origin` again.
  Every target field must be an enabled, writable input, connected, inside the viewport, at least
  8x8 pixels, `visibility: visible`, `display` not `none` and fully opaque up to the root, the
  topmost element at its centre, and visible to IntersectionObserver v2 where the browser has it.
  All checks run before any write; the `input`/`change` events are dispatched after all writes;
  the form is never submitted. The scripts use only accessors and methods taken from the
  prototypes (DOM clobbering). The form is checked before any secret is requested, so a page
  without a usable form costs nothing of the app's budget.
* **Secrets in the extension:** only the background sees one, for one fill. Decrypted bytes are
  overwritten right after use; nothing secret is written to any storage or log (there are no
  `console` calls; the build fails if one appears). JavaScript strings cannot be wiped: the value
  passed to the page exists as a string for the duration of the fill, as the concept states (8).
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
you only.

## Layout

```
src/bridge/       crypto (HKDF, HMAC, AES-GCM, base64), secret frames, relay port, session, bridge, pairing store
src/background/   the background: the browser APIs (main.ts) and the answers to the popup (controller.ts)
src/page/         the probe and fill functions injected into the page
src/popup/        the popup
src/shared/       popup/background messages, page origin, browser name, host display (punycode)
static/           popup.html, popup.css, icons
scripts/          build, manifests, packaging, icons
test/             unit tests (vitest; jsdom for page and popup; a fake relay and app built on Node's crypto)
```

## License

[GPL-3.0](LICENSE).
