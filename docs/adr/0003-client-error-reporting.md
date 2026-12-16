# ADR 0003 — Client error reporting: our own endpoint, opt-in

- **Status:** Accepted
- **Date:** 2026-12-11
- **Tracking:** PB-32

## Context

We want crash reports from the web and mobile apps without leaking secrets or tracking users. The web app's
served-code trust rules out a new origin in the CSP and third-party JavaScript in the bundle. Today the server only
counts crashes (`docs/ops/monitoring.md`, Client crashes).

## Decision

- **Our own endpoint** on the Lutrel server. No GlitchTip, no Sentry SDK: a handful of allowlisted fields needs
  neither a second service nor an SDK whose collection we would have to switch off piece by piece.
- **Allowlisted payload:** error name or code, stack frames, error ID, app version, platform / OS, route pattern.
  No message text, no record, form or validation input, no user ID or email. The IP is not stored with a report, and
  the endpoint is rate-limited per IP in memory.
- **Opt-in:** a toggle in Settings, default off. Unsent reports can be viewed and copied.
- **JavaScript errors only.** Native mobile crashes come from the store crash reports (Xcode Organizer / TestFlight,
  Play Console Android vitals). Those go to Apple / Google under the phone's system setting, not our toggle.

## Consequences

- No grouping, search or alerting UI beyond what the server's logs and metrics give.
- Source maps are never served publicly. Storing them and symbolicating stacks is a follow-up.
