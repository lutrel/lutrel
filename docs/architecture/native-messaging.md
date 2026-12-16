# Native messaging (browser extension and desktop app)

The browser extension reaches the macOS desktop app through a native messaging host: a small binary the browser
starts for each port (`runtime.connectNative`) and talks to over stdin / stdout. This is the channel for unlocking
the extension through the desktop app (PB-100): the host answers a ping itself and relays pairing and unlock to the
running app, which holds the paired keys and the open vault. Code: `apps/desktop/src-tauri/src/native_messaging/`,
`src/bin/lutrel-native-host.rs` and `src/native_pairing.rs` (the app's side: socket, keychain, sheet, commands).

## Host and registration

- Host name `com.lutrel.pass` (the name the extension connects to), executable `lutrel-native-host`, bundled
  next to the app's own in `Lutrel.app/Contents/MacOS/` (the bundler ships every `src/bin` target).
- The app writes the host manifests at every start, so they point at the copy of the app that runs (after a move or
  an update too):
  - Firefox: `~/Library/Application Support/Mozilla/NativeMessagingHosts/com.lutrel.pass.json`,
    `allowed_extensions` `["lutrel@lutrel.com"]` (the extension's gecko id).
  - Chrome: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.lutrel.pass.json`,
    `allowed_origins` `chrome-extension://<id>/` for each id of the build. Without ids it writes no Chrome manifest
    and removes one an earlier build wrote.
- Safari has no native messaging host: its extension runs inside an app extension (PB-99).
- A dev build (`cargo tauri dev`) builds only the app, so it registers nothing; a debug build of the host
  (`cargo build --bins`) gets registered by the next dev start, and the installed app takes it back at its next start.

## Who may connect

- The Chrome extension ids are fixed at build time: `LUTREL_CHROME_EXTENSION_IDS`, comma-separated (32 letters
  `a`–`p` each, the id chrome://extensions shows). Unset or empty allows no Chrome extension. The release job sets it
  from the repository variable `DESKTOP_CHROME_EXTENSION_IDS`; `build.rs` refuses a malformed id. The Firefox id is
  built in.
- The browser starts the host only for an extension its manifest lists. The host checks again before it reads
  anything, since the manifest is a file anything running as the user can rewrite: Chrome passes the caller's origin
  `chrome-extension://<id>/` as the first argument, Firefox the manifest path and the extension id. An unknown or
  missing caller makes the host exit with status 1, without a byte on stdout (the reason goes to stderr, which the
  browser logs).
- The check trusts the browser's arguments: any local process can start the host with the right ones. So the host
  holds nothing and decides nothing: unlock is between the extension's paired key and the app (Pairing, Unlock). Such
  a process without a paired key hears `not_paired` (or `locked`), and a pairing it starts needs the user to type
  the code the extension shows into the app and pass Touch ID.

## Framing

Each message, both ways: a 32-bit unsigned length in native byte order (little-endian on both Mac architectures),
then that many bytes of UTF-8 JSON. At most 1 MiB either way (Chrome's cap for host-to-browser messages is 1 MB):
the host refuses a larger request from its length alone and exits, as on a truncated frame, since the stream can't
be resynchronized. The browser closing the port (EOF between two messages) ends the host with status 0.

## Channel

The host reaches the running app over a Unix socket (`channel.rs`), one connection per relayed request:
`~/Library/Application Support/com.lutrel.pass.desktop/nmh/app.sock`.

- The app binds it at start (a stale one from a crash is replaced; one another running app still answers on is
  left to it, and the second app logs that and runs without the channel): the directory is the user's own and 0700,
  the socket 0600, and the app answers only a peer of its own user (`getpeereid`), dropping any other before reading.
  The host talks only to a socket owned by its user. No app (not running, or a dev build) means no socket: the host
  answers `locked` itself.
- Why a socket, not XPC: the host is a plain binary the browser starts, not a launchd job or an XPC service the app
  could vend, and the Tauri app has no XPC listener of its own; a socket needs nothing but `std` and a peer check.
  Its permissions only keep other users out: a process of the same user can connect, so nothing on it is trusted
  without the paired key's signature, and the answer is encrypted to that key.
- macOS limits a socket path to 103 bytes, so the directory name is short; a home directory path over 38
  characters can't bind, and the app logs it and runs without the channel.

## Messages

Requests are JSON objects with a `type` and an optional `id` (string or number), which the answer carries back, so
the extension can match answers on a port. Answers come in request order, one per request. Keys, nonces,
signatures and ciphertext are standard base64.

| Request | Answer |
| --- | --- |
| `{"type": "ping", "id": 1}` | `{"type": "pong", "protocol": 2, "id": 1}` |
| `{"type": "pair_request", "key", "commitment"}` | `{"type": "pair_challenge", "pairing", "nonce"}`, or `{"type": "pair", "status": "locked" \| "busy"}` |
| `{"type": "pair_confirm", "pairing", "nonce", "signature"}` | `{"type": "pair", "status": "ok" \| "refused" \| "bad_signature"}`, once the user decided (up to 2 minutes) |
| `{"type": "unlock", "key", "counter", "signature"}` | `{"type": "unlock", "status": "ok", "bundle": {"epk", "nonce", "ciphertext"}}`, or `"status"`: `locked`, `not_paired`, `bad_signature`, `replay` |
| `{"type": "<anything else>"}` | `{"type": "error", "error": "unknown_type"}` |
| not JSON, not an object, no `type`, an `id` that is neither string nor number, a field missing or malformed | `{"type": "error", "error": "bad_request"}` |

`protocol` is the message format version (2 since pairing and unlock); it changes when a message changes
incompatibly. An error answer leaves the port open. The host adds `browser` (`chrome` / `firefox`, from the
caller check) to what it relays; the app uses it only as a label. An app that answers nothing or fails gets
`locked` (`pair` or `unlock`) from the host, and `{"type": "error", "error": "unavailable"}` when the app could
not read or write its pairings.

## Pairing

Once per browser profile, while the app's vault is open; the key then unlocks that Lutrel profile only.

1. The extension makes an Ed25519 key pair and a random 32-byte nonce `Ne`, and sends `pair_request` with the public
   `key` and `commitment` = SHA-256(`Ne`). The app refuses a small-order key, answers `locked` with no open
   vault and `busy` while another pairing runs (one at a time), else keeps the pairing for 2 minutes and answers
   `pair_challenge` with a random `pairing` id and its own 32-byte `nonce` `Na`.
2. The extension sends `pair_confirm` with `Ne` and an Ed25519 signature over
   `"lutrel-native-pair-v1\0" || key || commitment || Na || Ne` (proof it holds the key), and shows the code:
   the first 8 bytes of SHA-256(`"lutrel-native-pair-code-v1\0" || key || Na || Ne`) as a big-endian integer,
   modulo 10^6, as 6 digits. A nonce that breaks the commitment or a bad signature ends the pairing.
3. The app opens its pairing sheet (`lutrel:native-pairing`, `DesktopExtensionPairing` in `apps/web/src/app`):
   the user types the code the extension shows. A wrong code ends the pairing before any prompt; a right one runs the
   app's own Touch ID prompt (`LAPolicyDeviceOwnerAuthenticationWithBiometrics`, `touch_id.rs` `confirm_owner`),
   which counts as failed once the pairing's time is up. The app checks the deadline again and stores the key under
   the same lock that answers `pair_confirm`, so the extension hears `ok` exactly when the app holds the pairing.
   A failed or cancelled prompt, a cancelled sheet, a vault locked meanwhile or the 2 minutes running out pair
   nothing; each pairing gets one try. Then `pair_confirm` is answered and the sheet closes
   (`lutrel:native-pairing-end`).

Why the code binds the key: the extension commits to `Ne` before it sees `Na`, and the app picks `Na` only after
the key and the commitment arrived, so no one (a process that started its own host, or a host swapped in through a
rewritten manifest) can choose a key whose code matches the one the extension shows: a key other than the
extension's matches with 1 in 10^6, once per pairing and with the user at the Mac. The typed code, not a "same code?"
button, makes a mismatch something the app sees.

Paired keys (public key, the profile, the browser label, when, the last unlock counter) live in one keychain item
(service `com.lutrel.pass.desktop`, account `native-messaging-pairings`), not a file, so a process that can only
write the user's files can't add a key. Pairing a paired key again keeps its counter, so its old requests stay
spent. Settings → Security, Browser extensions (`BrowserExtensionsSetting`) lists
the open profile's and revokes one; a revoked key gets `not_paired`. An unreadable item counts as no pairings.

## Unlock

The extension sends `unlock` with its public `key`, a `counter` above every one it used before (it starts at 1), and
an Ed25519 signature over `"lutrel-native-unlock-v1\0" || key || counter` (8 bytes, big-endian). The app checks, in
order: the key is paired (`not_paired`), the signature (`bad_signature`, also when it is missing), the counter is
above the stored one (`replay`). It then stores the counter, so a request answered `locked` can't be replayed once
the vault opens. Only when the vault is open for the key's profile (its session is in the keychain and no sleep wipe
runs) does it answer `ok`, else `locked`; no prompt, no app launch.

The `ok` answer's `bundle` is the login bundle (account key + server session, the JSON the app keeps in the
keychain: `docs/architecture/auth.md`, Session modes), encrypted to the paired key: an ephemeral X25519 key `epk`,
the shared secret with the extension key's X25519 form (Ed25519 to Montgomery), HKDF-SHA256 with info
`"lutrel-native-unlock-answer-v1\0" || epk || recipient || counter`, XChaCha20-Poly1305 with a random 24-byte
`nonce`. Only the paired extension opens it, and only as the answer to that counter. The host only relays it and
never logs it; the app wipes its copy after sealing, with the ephemeral secret and the shared point. Not wiped:
the copies of the ephemeral secret that curve25519-dalek takes by value and keeps in its own stack frames while it
multiplies; they live for that call only, in the app's process. `src/native_messaging/extension.rs` is the
extension's side as the tests drive it; the extension's own is `apps/extension/src/background/desktop.ts` on
`@repo/crypto` `native-pairing.ts` (`apps/extension/CLAUDE.md`, Desktop app unlock).

One key signs and decrypts: the extension keeps one key pair per browser profile, as the decision asks; converting
Ed25519 to X25519 is the usual way (libsodium, age) and the two uses never share a message format.

## Tests

`cargo test` in `apps/desktop/src-tauri`: `src/native_messaging/host.rs` (framing, limits, caller check, relaying),
`app.rs` (pair, wrong code, failed Touch ID, cancel, timeout and its edges, re-pair keeps the counter, unlock,
replay, bad signature, locked, revoked),
`protocol.rs` (code, signatures, encryption), `channel.rs` (socket permissions, relay, stale and
live socket), `manifests.rs` (manifests in
a temp home), `tests/native_host.rs` (the built binary, driven as Firefox drives it, against the app's side running in
the test). `test/shell-config.test.mjs` pins the gecko id against the extension's manifest, the env name against
`build.rs` and `release.yml`, the socket's bundle id and the pairing events. Web: `desktop-extension-pairing.test.tsx`,
`browser-extensions-setting.test.tsx`.
