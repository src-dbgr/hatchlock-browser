# Browser bridge vectors

`bridge-vectors.json` holds known-answer vectors for everything the Hatchlock app and its browser
extension must agree on (protocol: `docs/API.md`, "Browser bridge", in the app's repository). The
app's `BridgeVectorsTest` writes it from the app's implementation with fixed inputs and fails if
the file differs from what the implementation produces. The same file is in both repositories:

* app: `src/test/resources/vectors/bridge-vectors.json`
* extension: `test/vectors/bridge-vectors.json`

SHA-256: `5e4d1aa19093979c4c636bf4f202597b5487620fc156a2e465b75f80869f1803`

Both test suites check that this line names the file's hash, so a copy that differs in one
repository fails there. The vectors describe the protocol as it is; they are written anew only
for a deliberate protocol change, in both repositories at once.

## Encoding

Byte strings are lower-case hex. `direction` is `1` (extension to app) or `2` (app to
extension); `sequence` is the message number `s`. Fields named `request`, `answer`, `message`
and `envelope` are the exact text of one protocol message (JSON as sent, byte for byte).
`text` and `answerText` repeat a JSON plaintext for reading only.

## Sections

| Section | What it fixes |
|---|---|
| `keys` | `K_h`, `K_enc` and the hello MAC from `K_p`, `n_e`, `n_a`, `I`, `O` and the pairing id, with the HKDF salt, both `info` strings and the MAC transcript. `helloKey` (`K_h`) never leaves the app's key derivation; it is given for implementations that can read it |
| `nonces` | the GCM nonce `dir \|\| s` (`s` as 11 bytes big-endian) |
| `invalidNonces` | sequence numbers and directions that must be refused before any encryption; `checkedBy` names the sides that check it (both) |
| `sealed` | AES-256-GCM, 16-byte tag, no associated data: `plaintext` under `key` with `nonce` gives `sealed` (ciphertext, then tag); `envelope` is the message `{"s":…,"c":"<base64>"}` |
| `rejected` | ciphertexts that must not open under the given key, direction and sequence: altered tag or ciphertext, another sequence or direction, truncated, too short, a byte appended, another key |
| `frames` | the secret frame: `0x00`, a 4-byte big-endian length and `what` (ASCII), a 4-byte big-endian length and the value (UTF-8) |
| `malformedFrames` | frames the extension must refuse (the app builds frames, it never parses one) |
| `pairingKeys` | `K_p` as the `paired` answer carries it: standard base64 with padding, 32 bytes |
| `invalidPairingKeys` | `key` values the extension must refuse (it then fails with `PROTOCOL` and stores nothing) |
| `transcript` | one whole connection from `pair.begin` to `unpair`, see below |
| `sessionEnds` | messages that end the session, see below |
| `relay` | pairing, two sessions, lookups and secrets with two instances over the relay's one native port, see below |
| `relayRefusals` | requests the relay refuses (another protocol version, an unknown request, a message to an instance that is not attached) and its exact answers |
| `requestFrames` | the request frame of `save`: `0x00`, a 4-byte big-endian length and the JSON `head` (UTF-8), a 4-byte big-endian length and the `value` (the password, UTF-8) |
| `writes` | saving and generating on a second connection, see below |
| `picks` | "Search in Hatchlock" on a third connection: a picker, the user's choice in the app, its one candidate, see below |
| `copies` | the app copying a username, a password and a one-time code on a fourth connection, see below |
| `health` | the password check's flags on candidates and `health.show` on a fifth connection, see below |
| `forms` | cards and identities for payment and address forms (`items`, `values`) on a sixth connection, see below |

## Transcript

`steps` run in order on one connection of the caller `caller` to the instance `instance`. Each
step has the extension's `request` and the app's `answer`. `appRandom` lists the random bytes the
app draws for that step, in order (4 bytes for the pairing code at `pair.begin`; pairing id and
`K_p` at `pair.confirm`; `n_a` at `hello`; one 16-byte ref per candidate); with them, the app's
answers are exact. The `hello` step also has `extensionRandom`, the extension's `n_e`. Sealed steps
add `sequence`, `requestPlaintext` and `answerPlaintext`. `sessionKey` is the transcript's `K_enc`.

## Session ends

Each vector names the step after which it breaks in (`afterStep`, an index into the transcript's
steps) and the side that receives `message`:

* `receiver: "app"`: the extension sends `message` instead of the next step's request. The app
  answers `answer` (`SESSION_ENDED` in clear) and ends the session; the next step's request then
  gets `next` (`NO_SESSION`).
* `receiver: "extension"`: the extension sends the next step's request and receives `message`
  instead of the app's answer. It must fail with `expect`: `SESSION_ENDED` for a broken sealed
  answer, `ROGUE` for a hello MAC that does not verify, `PROTOCOL` for a malformed hello answer;
  and it closes its port.

## Relay

`relay` is one native port of the extension to the relay (protocol `proto`, 2) with two live
instances, as `instances` lists them (`extensionNonce`, `appNonce` and `sessionKey` of each one's
session; `pairingId` and `pairingKey` are the one pairing both instances know). Each step has the
native message the extension `send`s and the one it `receive`s in answer, both exact. `instance`
names the instance the step is addressed to (`null` for a request of the relay's own:
`status`, `attach`, `detach`), and `appRandom` the random bytes that instance draws for it. An
instance message is `{"instance":"<I>","message":<m>}` in both directions: `m` is what crosses
the instance's socket, unchanged; the relay's own requests and answers carry `"proto":2`. Sealed
steps add `sequence`, `requestPlaintext` and `answerPlaintext`; every sealed message opens under
its own instance's `sessionKey` only. After `detach B` the session with A goes on.

## Writes

`writes` is a second connection of its own pairing, laid out as `transcript`, that saves and generates
(API.md "Saving and generating"). Every sealed step's `requestPlaintext` is hex, since a `save` is a
binary request frame; `answerText` is the JSON answer. A step may name an `appAction` that happens in
the app before its request: `grantWrite` (the user turns on "may save logins" for the pairing) or
`advance3s` (3 seconds pass, beyond the interval between writes); 31 seconds pass before `hello`. The
steps: a `save` refused without the write scope (`NO_WRITE`), a new login proposed and confirmed, an
update of the saved `github.com` login proposed and confirmed, the saved password of another login saved
again (answered `updated`: the browser never learns that it was the same), a `generate` proposal that is cancelled
and then no longer confirmable (`NOT_FOUND`), a username with a placeholder (`INVALID_VALUE`) and a save
on a page that imitates `github.com` (`LOOKALIKE`, naming it). The new password of a confirmed
`generate` comes from the vault's own random source and is therefore not part of the vectors; it is a
secret frame (`frames`) with `what` `password`.

## Picks

`picks` is a third connection of its own pairing, laid out as `writes` (API.md "Choosing a login in
the app"). The steps: `candidates` for `new.example` (none), `pick` for it (answered `pick.pending`;
the app draws the picker's 8-byte id), then the `appAction` `choose` happens in the app (the picker
is shown, 2 seconds pass, the user chooses the login `GitHub` without adding the website), and
`candidates` for the same page lists exactly that login with `"match":"picked"` and the page's host
as `matchedHost`. Its password is released once (a secret frame; the app draws a notice id) and not a
second time (`NOT_FOUND`). A second `pick` within 10 seconds is `RATE_LIMITED`, a `pick` with any
field beyond the origin `BAD_REQUEST`, and after `advance10s` (10 seconds pass) a `pick` on a page
that imitates `github.com` is a bare `LOOKALIKE` (the extension knows the site from its `candidates`).
Every `pick` that passes the rate limit counts as a lookup. No step ever carries a search query or a list of
the vault.

## Copies

`copies` is a fourth connection of its own pairing, laid out as `transcript` (`requestPlaintext` is the
JSON text, `answerText` the JSON answer), in which the app copies values to its own clipboard
(API.md, `copy`): the username and the password of the `github.com` login, a code of a login without
one (`NO_TOTP`), an unknown `what` (`BAD_REQUEST`), the one-time code of `accounts.shop.example`
(answered with its `period` and the seconds `remaining`, never the code), the same with the earlier
`copyTotp` (answered `ok`), and on the protected `bank.example` login the username (copied: it is listed
anyway) and the password (`REPROMPT`). A step with `appAction` `advance2s` comes 2 seconds after the one
before it (beyond the one secret a second); 31 seconds pass before `hello`. No answer holds a copied value.

## Health

`health` is a fifth connection of its own pairing, laid out as `copies`. Before its first step the app's
vault gets three more logins for `forum.example`: `Forum` and `Forum (old account)`, which share a weak
password, and the protected `Forum admin` with another weak password (the generator's `healthLogins`).
`candidates` for `forum.example` lists all three: the first two with `"health":["weak","reused"]`, the
protected one without `health` (the findings about a re-prompt login's password stay in the app).
`health.show` with the ref of `Forum` is answered `ok` (the app draws the 8-byte id of the request its UI
shows); with a field beyond the ref and the origin it is `BAD_REQUEST`, with a ref the app never gave
`NOT_FOUND`. No answer holds a password, a hash, a strength or a count.

## Forms

`forms` is a sixth connection of its own pairing, laid out as `copies`. Before its first step the app's
vault gets two cards and an identity (the generator's `formEntries`): `Visa private` (number
`4111 1111 1111 1111`, expiry `2029-03`, security code `123`, PIN `9876`, brand `Visa`), the protected
`Corporate`, and `Home` with a name, an e-mail address, an address of three lines and a document number.
`items` for `shop.example` with both kinds lists the cards (`Corporate` first, by title) with `title`,
`brand`, `last4` and `reprompt`, and the identity with `title` and `reprompt` only: no field value. Every
card fill needs the user's click in the app: the first `values` of `Visa private` answers `CONFIRM_IN_APP`;
a step with `appAction` `allow` comes after the user's *Allow* on the request waiting in the app (shown, then
2 seconds later). The first `values` of `Home` answers `NO_IDENTITIES` (the pairing may not fill identities
yet); after *Allow filling identities* it gives its parts. `values`
of `Visa private` with `cc-number`, `cc-exp-month`, `cc-exp-year` and `cc-csc` answers a secret frame whose
`what` is `card` and whose value is the list of those parts (each a 4-byte big-endian length and the part's
name in ASCII, a 4-byte big-endian length and its value in UTF-8): the number's digits, `03`, `2029`, `123`.
`values` of `Home` with `given-name`, `family-name`, `postal-code` and `address-level2` answers `identity`
with exactly those four (`Ann`, `Example`, `8001`, `Zürich`), never the street, the e-mail address or the
document number. A PIN is no part (`BAD_REQUEST`); the protected card answers `REPROMPT`; `items` with a card
for an `http` page answers `NOT_SECURE`.
