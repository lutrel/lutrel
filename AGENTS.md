# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` imports this file (`@AGENTS.md`), so Claude Code
loads it too.

## Project Overview

Lutrel is a full-stack, cross-platform password manager built as a TypeScript monorepo using pnpm workspaces and
Turborepo. It uses **OPAQUE** (an asymmetric password-authenticated key exchange protocol) for zero-knowledge
authentication — the server never sees the user's plaintext password.

## Commands

### Root (from project root)

```bash
pnpm dev              # Start all apps in development mode
pnpm build            # Build all packages and apps
pnpm lint             # Lint all packages (OXLint)
pnpm typecheck        # Type check all packages
pnpm format           # Format with Biome + sort imports/classNames (`format:check` for CI)
pnpm fallow           # Dead code, cycles, boundaries (.fallowrc.json); health + dupes vs fallow-baselines/
pnpm db:generate      # Generate Drizzle migrations
pnpm db:migrate       # Run migrations
pnpm db:up            # Start Postgres via Docker Compose
```

In a Rex terminal (`REX_BLOCK` set), start the dev server with `.claude/skills/design-session/scripts/rex-tab.sh open`
instead of `pnpm dev`: sessions share one server, and it reuses the one that runs. Don't stop it unless asked.

### Per-app (use `--filter <name>`)

```bash
pnpm --filter web dev          # Vite dev server
pnpm --filter server dev       # Bun watch server
pnpm --filter mobile start     # Expo dev server
pnpm --filter desktop dev      # Tauri desktop app (macOS, needs Rust + tauri-cli)
```

### Testing

Tests use **Vitest** (`pnpm --filter <name> test`, or `test:watch`). Configured in `server`, `web`, `extension`,
`mobile` and packages `crypto`, `schema`, `db`, `store`, `ui`, `ui-shared`. Test files live in `test/` dirs or alongside
source as `*.test.ts`.
Web E2E (Playwright): `pnpm --filter web e2e`, see `apps/web/CLAUDE.md`. Extension E2E (Chromium only):
`pnpm --filter extension e2e`, see `apps/extension/CLAUDE.md`.
CI runs the macOS `desktop` job and both E2E suites only for a `v*` tag or a manual `workflow_dispatch`, not on
PRs. `pnpm check:deploy` runs them locally (`--mutation` adds the `stryker:*` targets); run it before a release or
when the human asks (skill `deploy-checks`). Mutation testing runs weekly. Details: `docs/testing.md`, CI gating.

**Keep E2E tests few.** E2E covers only the most important flows of the app (e.g. one for searching, not one per
search feature). Add a new E2E test only when it is really necessary, i.e. the flow can't be covered any other way;
cover details and edge cases with unit or integration (component) tests instead. Prefer extending an existing
E2E flow over adding a new spec.

## Architecture

### Monorepo Structure

```
apps/
  web/       React 19 + Vite + Tailwind CSS v4, uses wouter for routing
  mobile/    React Native + Expo, styled with Uniwind (Tailwind v4 for RN)
  server/    Fastify 5 + tRPC backend, runs with Bun
  extension/ Browser extension (Manifest V3, Chrome + Firefox), built with Vite
  desktop/   macOS desktop app: Tauri 2 shell around the bundled web build, tray icon, lock on close
packages/
  client/    Shared React hooks for auth (useLogin, useRegistration) + tRPC client setup
  crypto/    All cryptographic primitives (@noble/hashes, @noble/ciphers, @noble/post-quantum)
  db/        Drizzle ORM schema + migrations (PostgreSQL)
  schema/    Zod schemas shared between client and server
  store/     On-device SQLite (one DB per profile) + secretsStore
  ui/        Shared React web component library (shadcn-based), re-exports react-hook-form
  ui-native/ Shared React Native component library (Uniwind + cva + cn), re-exports react-hook-form
  ui-shared/ Design tokens (colors/spacing/radius) shared by web + native
  util/      Base64/string encoding utilities
  typescript-config/  Shared tsconfig base files
```

### Where the details live

Nested `CLAUDE.md` files load when you work in their directory:

- `apps/web/CLAUDE.md` — folder / import rules, record list + form layout, theme presets, phone pages, E2E, served-code
  trust
- `apps/mobile/CLAUDE.md` — Uniwind styling, fonts, scroll title and sticky labels, tab stacks, auto-lock, record
  stream (SSE), autofill, share extension, error handling
- `apps/server/CLAUDE.md` — request signing, tRPC routers, ops routes, env vars
- `apps/extension/CLAUDE.md` — MV3 build per browser, entry points, background lifetime, offscreen
- `apps/desktop/CLAUDE.md` — Tauri shell, bundled web build, capabilities and CSP, tray, lock on close
- `packages/store/CLAUDE.md` — on-device SQLite, migrations, transactions
- `packages/db/CLAUDE.md` — Postgres dev reset, Drizzle beta
- `packages/crypto/CLAUDE.md` — password KEK params, Argon2, wrap AADs, sharing keypair and seals

Cross-cutting flows (client + store + server + UI) are in `docs/architecture/`. **Read the matching file before
changing one of these flows:**

- `auth.md` — OPAQUE, registration, login + second factor, web biometric / device login, session modes
  (`local` / `online` / `offline`, `networkOffline`), recovery (server, local, linked), password change, two-factor
  enrollment, account deletion, emergency kit
- `local-vaults.md` — local vaults, durability, export / import, import from other managers (CSV, Bitwarden, 1PUX,
  KeePass), linking a local vault to an account
- `vaults-and-sync.md` — vault model, membership access, `record.sync` / `record.push`, live updates (SSE), limits
  and storage quota, conflict merge, trash / purge, key rotation, sharing, vault UI
- `records.md` — Pass Monitor, security score, breach check, login email, favorites, duplicate, tags and search

Design decisions ("ADR 0001 Dn"): `docs/adr/0001-offline-first-local-vaults.md`; OPAQUE library choice:
`docs/adr/0002-opaque-library.md`; post-quantum sharing seal (X-Wing):
`docs/adr/0006-hybrid-post-quantum-sharing.md`; server's account key wrap (`export_key`):
`docs/adr/0007-export-key-server-wrap.md`. Sync cursor: `docs/architecture/sync-cursor.md`.

### Key Hierarchy

```
password (+ secret key) ──OPAQUE (+ server's OPRF seed)──► export_key ──HKDF──► serverKEK ──wrap──► accountKey
                                     (server only; the secret key is optional, kept per profile: ADR 0008)
password ──Argon2id──► passwordKEK ──wrap──► accountKey   (each device its own, never uploaded; ADR 0007)
recoveryKey ──HKDF──► recoveryKEK ──wrap──► accountKey (backup)
recoveryKey ──HKDF──► recoveryAuthKey ──SHA-256──► recoveryVerifier (server, recovery proof)
accountKey ──wrap──► vaultKey[vaultId] ──encrypt──► records
vaultKey[v] ──wrap──► vaultKey[v-1]     (rotation chain, `previousKeys`; opens the history)
accountKey ──wrap──► sharing private key   (X-Wing seed + X25519 sender key; public key published,
                                            `user.publicKey`; ADR 0006)
X-Wing(memberPublicKey) + X25519(senderPrivKey, memberPublicKey) ──HKDF──► seal ──► vaultKey
                         (invites, rotated keys: `sealVaultKey`, authenticated by the sender;
                          the member rewraps it, `vault.acceptKey`)
(biometric KEK / mobile and desktop login bundle also hold the accountKey, never a vault key;
 mobile autofill entries hold decrypted login passwords, under a biometric-gated device key)

sessionKey ──HKDF──► sessionSecret ──HKDF(+salt)──► authKey (HMAC signing)
X-Wing(device login, server's ephemeral key) ──HKDF(challenge)──► sessionKey   (web, extension, desktop; ADR 0004)
desktop Touch ID secret ──HKDF──► Ed25519 + ML-DSA-65 device key   (both sign the desktop device login; ADR 0004)
```

Every record lives in one vault and is encrypted with that vault's key. Email is stored encrypted
(XChaCha20-Poly1305) and hashed (HMAC-SHA256 keyed with server key) — never plaintext.

## Code Conventions

- **Linting**: OXLint (`--type-aware`). Runs on pre-push via Lefthook.
- **Commits**: Conventional Commits enforced via commitlint (`feat`, `fix`, `refactor`, `chore`, etc.)
- **Branches**: `bastipnt/<issue-id>-<slug>`, e.g. `bastipnt/pb-85-change-password-attach-throwing`; Linear's
  suggested `gitBranchName` starts with `sebastianpaintner/`, replace that prefix.
- **Styling**: Tailwind CSS v4. Use `cn()` from `@repo/ui/theme` for conditional classes. Design tokens: `primary-500`,
  `surface-3`, `text-primary`.
- **Imports**: Workspace packages use `@repo/` prefix. Use barrel `index.ts` exports.
- **Vite**: Overridden globally to `rolldown-vite` via pnpm overrides.
- **Drizzle**: Using the 1.0 release candidate (`1.0.0-rc.*`) with `defineRelationsPart` API — this differs from
  stable Drizzle docs.
- **Docs**: when you change a flow, update its `docs/architecture/` file or nested `CLAUDE.md`, not this file.

## Code Comments

- A comment says **why**, where the code can't (security invariant, protocol or ordering rule, platform quirk), in
  at most two lines. Never restate the name, the type or the next line; no section banners, no commented-out code.
- A flow or design that needs more goes in `docs/architecture/`, a decision with trade-offs in `docs/adr/`, a
  package rule in its `CLAUDE.md`; the code links to it (`see docs/architecture/auth.md`, `ADR 0001 D5`).
- No "keep in sync with X": share the constant, or add a test that fails when the copies drift.
- The same comment needed in several places means a helper or a default is missing: write that instead.
- No TODO / FIXME in code (`no-warning-comments`): put the task on the tracker.
- A lint or type suppression carries `-- reason`; the same one three times means fixing the component.

## Security Invariants

- The `recoveryKey` is generated client-side and must **never** be sent to the server (see comment in
  `packages/client/src/register.ts`).
- The optional `secretKey` (ADR 0008) is made client-side, mixed only into the OPAQUE password, and must never be sent
  to the server or logged.
- `secretsStore` (singleton in `packages/store/src/secrets-store.ts`) holds all sensitive key material in memory. Call
  `wipe()` on key buffers when done.
- Key sets are versioned (`valid_from`/`valid_to`, one active per user) — never `UPDATE` key material in place.
- `OPAQUE_OPRF_SEED` / `OPAQUE_AKE_PRIVATE_KEY` are effectively the server's master keys — rotating them invalidates all
  user registrations and loses the server's account key wraps. Rotating `SERVER_DATA_KEY` breaks email lookup (email
  hash).
- What a device copy exposes (local-only vaults, device loss, backups, exports): `docs/security/threat-model-inputs.md`.
  Keep it current when on-device storage or key caching changes.
