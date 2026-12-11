# Browser bridge vectors

`bridge-vectors.json` holds known-answer vectors for everything the Hatchlock app and its browser
extension must agree on (protocol: `docs/API.md`, "Browser bridge", in the app's repository). The
app's `BridgeVectorsTest` writes it from the app's implementation with fixed inputs and fails if
the file differs from what the implementation produces. The same file is in both repositories:

* app: `src/test/resources/vectors/bridge-vectors.json`
* extension: `test/vectors/bridge-vectors.json`

SHA-256: `c19f061b2f68cad5b4e06abf259ddd140449eee8cffd9c07ca025fd84acbddab`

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
| `invalidNonces` | sequence numbers and directions that must be refused before any encryption; `checkedBy` names the sides that check it (the app only ever passes its two direction constants) |
| `sealed` | AES-256-GCM, 16-byte tag, no associated data: `plaintext` under `key` with `nonce` gives `sealed` (ciphertext, then tag); `envelope` is the message `{"s":…,"c":"<base64>"}` |
| `rejected` | ciphertexts that must not open under the given key, direction and sequence: altered tag or ciphertext, another sequence or direction, truncated, too short, a byte appended, another key |
| `frames` | the secret frame: `0x00`, a 4-byte big-endian length and `what` (ASCII), a 4-byte big-endian length and the value (UTF-8) |
| `malformedFrames` | frames the extension must refuse (the app builds frames, it never parses one) |
| `pairingKeys` | `K_p` as the `paired` answer carries it: standard base64 with padding, 32 bytes |
| `invalidPairingKeys` | `key` values the extension must refuse (it then fails with `PROTOCOL` and stores nothing) |
| `transcript` | one whole connection from `pair.begin` to `unpair`, see below |
| `sessionEnds` | messages that end the session, see below |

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
