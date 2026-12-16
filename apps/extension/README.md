# extension

Browser extension for [Lutrel](../../README.md): Manifest V3, Chrome and Firefox, one codebase. A client of its own
(sign-in, unlock, vault copy, sync, Touch ID unlock). Behaviour and design: [CLAUDE.md](./CLAUDE.md),
[architecture.md](./architecture.md).

## Dev

```bash
pnpm --filter extension dev:browser          # Chrome; `dev:browser firefox` for Firefox
pnpm --filter extension build                # dist/<browser>/ and dist/lutrel-<browser>.zip
```

`dev:browser` builds into `dist/dev/`, opens the browser with its own profile (`.dev-profile/`) and reloads the
extension on every change.

## Local setup: sync and Touch ID unlock

1. **Server.** Run the stack from the [quick start](../../README.md#quick-start) (`pnpm db:up`, `pnpm db:migrate`,
   `pnpm --filter server dev`). The extension talks to `http://localhost:3000/trpc` by default.
2. **Verified email.** Sync needs a verified account. Register in the web app and enter the code from Mailpit
   (http://localhost:8025); with `SMTP_URL` unset every account counts as verified.
3. **Extension `.env`** (`apps/extension/.env`, from `.env.example`). Touch ID needs an https host as the WebAuthn
   rpId; `localhost` is refused. Use a dev-only name, not your production host: the passkey is saved under it.

   ```bash
   EXTENSION_WEB_URL=https://dev.lutrel.local
   ```

4. **Server `.env`** (`apps/server/.env`). Without these Touch ID still unlocks, but gets no server session: the
   vault stays offline and doesn't sync until the next password unlock.

   ```bash
   # Setting CORS_ORIGIN replaces the localhost defaults, so list them too.
   CORS_ORIGIN=http://localhost:5173,http://localhost:4173,http://localhost:8080,https://dev.lutrel.local
   EXTENSION_RP_ID=dev.lutrel.local
   EXTENSION_ORIGINS=chrome-extension://<id>,moz-extension://niiigicjkicplfhejmcpaehhaagkogaicoinjealpndkelfpjnilhnbjbegecekj
   ```

   The Firefox origin is fixed (SHA-256 of the gecko id `lutrel@lutrel.com`, each nibble as `a`–`p`). Chrome's id
   of an unpacked extension depends on its folder, so `dist/dev/chrome` and `dist/chrome` differ: read it from
   chrome://extensions in the dev profile, or compute it from the repo root:

   ```bash
   printf %s "$PWD/apps/extension/dist/dev/chrome" | shasum -a 256 | head -c 32 | tr 0-9a-f a-p
   ```

   Restart the server after changing them.
5. **Enroll.** In the popup, sign in or unlock with the password, then set up Touch ID within 5 minutes (registering
   the device credential needs a fresh password login). On Firefox the prompt opens in a small window and first asks
   for the host permission of the rpId.

Firefox may withhold host permissions; then the server's CORS list decides and sync fails. Grant the site access in
about:addons.
