# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Static HTML/CSS in `apps/landing/`, no build step. Caddy serves the folder as is (`Dockerfile.web` copies it to
`/landing`, `Caddyfile` serves it on the landing hostnames with the app's strict headers).

## Users

- **Everyday users**: people who want a password manager they can trust, often coming from another one (1Password,
  Bitwarden, KeePass, a browser's built-in store). They need to understand quickly what Lutrel does for them, not how
  the crypto works.
- **Self-hosters**: people who want to run their own sync server. They look for the license, Docker deployment and the
  repo.

## Product Purpose

Lutrel is an offline-first password manager for web, iOS, Android, macOS and the browser (Chrome, Firefox), with an
optional sync server. Success for the landing page: a visitor understands what Lutrel is, trusts how it is built, knows
its honest status, and opens the demo.

## Positioning

- Zero knowledge through OPAQUE: the server never sees the master password, not even in transit. Everything in a vault
  is encrypted on the device first (Argon2id + XChaCha20-Poly1305).
- Local first: start with a local vault on the device with no account; link it to an account later to sync. Vaults work
  offline.
- Open source (AGPL-3.0) and self-hostable.

## Operating Context

- Live demo with example data: https://pass.lutrel.com/demo. Everything stays in the browser; nothing is sent to a server.
- Source: https://github.com/lutrel/lutrel. Website: https://lutrel.com.

## Capabilities and Constraints

Works today (README "What works today"): several vaults, many record types (logins, cards, identities, secure notes, SSH
/ API keys, Wi-Fi), tags, favorites, search, trash, version history, TOTP codes, password / passphrase generator, Pass
Monitor (weak, reused, breached); two-factor, recovery key, biometric unlock; import from CSV, Bitwarden, 1Password
(1PUX) and KeePass; export / restore backups; delta sync with conflict merge, live updates, shared vaults with roles;
web app (PWA), iOS / Android app, macOS app, Chrome + Firefox extension.

Platform status (2026-12-10): only the web app really works, and the landing page shows it at the "Demo" stage of a
four-stage track (In progress, Demo, Beta, Ready). The iOS / Android app, the browser extension and the desktop app are
in progress; the desktop app is planned for all desktop platforms, so the page says "Desktop", not "Mac". They sit at
"In progress", never further than they really are.

Missing: independent security audit, Windows / Linux desktop app, Safari extension.

## Brand Commitments

- Name: Lutrel. Mascot: an otter. Final marks in `wiki` brand folder: "peek sunset" (dark otter head over a
  peach-to-pink sunset with violet waves; used for favicon, OG image and social banners) and "float moon" (cream otter
  floating on its back under a yellow moon on deep indigo water).
- Voice: plain, honest, slightly playful; no security theatre.

## Evidence on Hand

- `favicon.svg`, `og-image.png` in this folder; `docs/images/vault.png` (web app screenshot of the demo vault).
- No testimonials, users, press, benchmarks, audits or store listings exist. Do not invent any.

## Product Principles

1. Honest status: the page always says Lutrel is in heavy development, changes a lot, has no security guarantee yet, and
   is not yet for real passwords.
2. The demo is the primary action; GitHub is secondary.
3. Pricing: free and self-hostable now; a hosted sync service is planned. No prices.
4. Explain benefits for everyday users first, with the technical proof one step away for those who want it.
5. Short copy: one line per idea. Self-hosting, technical setup and an FAQ go to a separate docs site (planned) or come
   later, not on the landing page now.
