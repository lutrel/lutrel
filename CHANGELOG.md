# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) once it reaches `1.0.0`. Until then, breaking changes can land in any release.

## [Unreleased]

### Added

- Browser extension: remove an account or vault from this device, from the locked or the unlocked popup.

### Changed

- **Breaking:** passmgr is now Lutrel (repository `lutrel/lutrel`, app `pass.lutrel.com`, landing page `lutrel.com`).
  App identifiers (bundle IDs, package names, native messaging host, Firefox id, URL scheme, desktop keychain
  services), crypto protocol strings and stored format markers, and deploy and metrics names (compose project,
  networks, `lutrel-server`, `lutrel_` metrics) changed with it. There is no migration: production starts with a
  fresh database and volumes, deployed together with the monitoring setup.
- Server: `/health` and `/metrics` moved to their own listener on port 3001 (`OPS_PORT`); point the Prometheus
  scrape and the Gatus check at `passmgr-server:3001`.

### Deprecated

### Removed

### Fixed

- The former app hosts now unregister the old service worker, so browsers that visited them before follow the
  redirect to the app instead of loading the cached copy.

### Security

- Server: ops routes no longer share the public listener; crash reports label only known client versions
  (`APP_VERSION`, `CLIENT_VERSIONS`); record streams are capped per user and end on logout / session expiry; a user's
  sessions are capped (oldest signed out).
