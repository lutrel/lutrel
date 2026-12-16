# Desktop releases and updates

The macOS desktop app (`apps/desktop`) bundles the web build, so every web change reaches desktop users only through
the app's updater (`tauri-plugin-updater`, `apps/desktop/src-tauri/src/updates.rs`). The updater installs a build
only when its signature checks out against the public key compiled into the running app.

## Signing key

A minisign key pair, made once:

```bash
cargo tauri signer generate -w lutrel-updater.key   # asks for a password; writes the .key and .key.pub
```

- **Private key** (`lutrel-updater.key`) and its password: in the password manager, and in the GitHub repository
  secrets `TAURI_SIGNING_PRIVATE_KEY` (the file's contents) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Never in git,
  never on the server host. Delete the local file once both copies are stored.
- **Public key** (`lutrel-updater.key.pub`, the file's contents as one line): the repository variable
  `DESKTOP_UPDATER_PUBKEY`. It is set at build time (`LUTREL_UPDATER_PUBKEY`), so every installed app trusts the key
  it was built with; `tauri.conf.json` holds no key.
- The tests make a throwaway key pair; no real key is in the repository.

**Losing the private key** means no installed app can be updated again: users have to download a build signed with a
new key by hand. **A leaked private key** lets whoever has it (and can serve the manifest) push code to every desktop
user: make a new pair, ship a release with the new public key signed by the old key, then retire the old key.

## Update feed

`LUTREL_UPDATER_ENDPOINT` (repository variable `DESKTOP_UPDATER_ENDPOINT`) is the HTTPS URL of the update manifest
`latest.json`, also fixed at build time. A build without both variables (local and CI builds) never checks for
updates; `build.rs` refuses a build with only one of them.

`latest.json`, written by the release job:

```json
{
  "version": "1.2.0",
  "pub_date": "2026-12-04T12:00:00Z",
  "platforms": {
    "darwin-aarch64": { "url": "https://github.com/…/lutrel_1.2.0_aarch64.app.tar.gz", "signature": "<.sig contents>" }
  }
}
```

The manifest itself is not signed; the signature covers the package and the version it was built for
(`requireSignedVersion`), so a forged manifest can neither swap the package nor offer an older signed release as a
newer one. Serving the manifest from the server host is not set up yet: point the endpoint at the release asset
(`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`) or at a copy on the host.

## Release

`.github/workflows/release.yml`, job `desktop` (macOS runner), on every `v*` tag after CI and E2E:

1. Fails unless both `DESKTOP_UPDATER_*` variables, `DESKTOP_SERVER_URL` and the Apple signing inputs (below) are set.
2. `node scripts/tauri.mjs build` (the wrapper adds the server origin to the CSP) with the tag as the app version and
   `bundle.createUpdaterArtifacts` on: the bundler packs `Lutrel.app.tar.gz` and signs it with
   `TAURI_SIGNING_PRIVATE_KEY`. With the Apple inputs set, the same step Developer ID signs the app and notarises it.
3. Runs `apps/desktop/scripts/verify-signature.sh` on the app and on the app unpacked from `Lutrel.app.tar.gz`, the
   archive users receive (see Apple signing).
4. Writes `latest.json` and attaches the package, its `.sig` and `latest.json` to the GitHub release.

The updater signature (above) is separate from the Apple signature below: the first gates updates, the second makes
macOS open the app without a Gatekeeper warning (and is a precondition for Touch ID / WebAuthn, PB-115).

## Apple signing and notarisation

Needs an Apple Developer Program membership and a **Developer ID Application** certificate (Xcode, or
developer.apple.com under Certificates). Tauri signs the `.app` (and the native host binary inside it) with the
hardened runtime and a secure timestamp, submits it with `notarytool` and staples the ticket. Nothing is in git;
credentials come from the environment (CI) or your keychain (local):

| Name | Kind | Holds |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | secret | the certificate and key exported as `.p12`, base64 (`base64 -i cert.p12`) |
| `APPLE_CERTIFICATE_PASSWORD` | secret | the `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | variable | e.g. `Developer ID Application: Name (TEAMID)` (`security find-identity -v`) |
| `APPLE_ID` | secret | the Apple ID used for notarisation |
| `APPLE_PASSWORD` | secret | an app-specific password for that Apple ID (appleid.apple.com), not the account password |
| `APPLE_TEAM_ID` | variable | the 10-character team id |
| `APPLE_PROVISIONING_PROFILE` | secret | a Developer ID provisioning profile for the App ID `com.lutrel.pass.desktop` (no capability to enable), base64; optional, without it the release has no Touch ID |

Touch ID keeps its item in the data protection keychain, which macOS opens only to an app signed with an application
identifier its embedded profile allows. Create the App ID and a **Developer ID** provisioning profile for it at
developer.apple.com (Profiles); the release decodes it and `scripts/tauri.mjs` signs with the matching entitlements
(`scripts/touch-id-signing.mjs`). Locally: `LUTREL_PROVISIONING_PROFILE=<path to .provisionprofile>` with the env
below. `pnpm --filter desktop dev` takes the same profile with `APPLE_TEAM_ID` and `APPLE_SIGNING_IDENTITY` (no
notarisation, no Apple ID) and runs the dev build as a signed `Lutrel Dev.app` (`apps/desktop/README.md`).

The `.p12` and the passwords also live in the password manager; delete the local `.p12` after uploading.

**Local signed build** (manual; the certificate is in your login keychain, so leave `APPLE_CERTIFICATE` unset):

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Name (TEAMID)" APPLE_ID=... APPLE_PASSWORD=... APPLE_TEAM_ID=...
pnpm --filter desktop build
apps/desktop/scripts/verify-signature.sh   # or pass another Lutrel.app path
```

`verify-signature.sh` runs `codesign --verify --deep --strict`, checks the Developer ID authority, the hardened
runtime flag and the timestamp, then `xcrun stapler validate` and `spctl --assess --type execute`. It exits non-zero
on the first failure; the release job runs it on the built app and on a copy unpacked from the updater archive (the
check holds whether or not Tauri packs the archive after stapling), so an unsigned or un-notarised build is never
attached. Without the Apple inputs `pnpm --filter desktop build` still makes an unsigned app (dev use), which
the script rejects. The `test/verify-signature.test.mjs` tests check that it refuses missing, unsigned and
ad-hoc signed apps; the real
Developer ID run needs the certificate and is manual.

The repository variable `DESKTOP_SERVER_URL` (the build's `VITE_SERVER_URL`, e.g. `https://pass.example.com/trpc`)
is the server the app signs in and syncs with; the release fails without it. Its origin is the only server the app's
CSP lets it reach (`apps/desktop/CLAUDE.md`, Web build), and that server's `CORS_ORIGIN` must list
`tauri://localhost`.

The repository variable `DESKTOP_CHROME_EXTENSION_IDS` (comma-separated Chrome extension ids, the build's
`LUTREL_CHROME_EXTENSION_IDS`) lists the Chrome extensions the app's native messaging host lets connect; unset lets
in none (`docs/architecture/native-messaging.md`).

## In the app

- It checks at startup and every 6 hours. A newer signed build is downloaded, verified and swapped in for the installed
  `Lutrel.app`; at startup the app restarts right away, later only once the vault is locked (window closed, screen
  lock, sleep), so an update never cuts off what the user is doing.
- A restart is a quit: the keys in memory are gone, the keychain session stays (`apps/desktop/CLAUDE.md`).
- The web content has no access to the updater: no capability grants its commands.
