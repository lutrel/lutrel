#!/usr/bin/env bash
# Checks that a built Lutrel.app is Developer ID signed with the hardened runtime, notarised and stapled, and that
# Gatekeeper accepts it. Usage: verify-signature.sh [path/to/Lutrel.app]. Docs: docs/ops/desktop-releases.md (Apple signing).
set -euo pipefail

app="${1:-$(cd "$(dirname "$0")/.." && pwd)/src-tauri/target/release/bundle/macos/Lutrel.app}"

fail() {
  echo "verify-signature: $*" >&2
  exit 1
}

[ -d "$app" ] || fail "no app bundle at $app"

codesign --verify --deep --strict --verbose=2 "$app" || fail "signature does not verify (unsigned or modified): $app"

details=$(codesign -d --verbose=4 "$app" 2>&1)
grep -q '^Authority=Developer ID Application:' <<<"$details" \
  || fail "not signed with a Developer ID Application certificate"
# flags=0x10000(runtime) is the hardened runtime, which notarisation requires.
grep -Eq '^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*runtime' <<<"$details" \
  || fail "hardened runtime is not enabled"
grep -q '^Timestamp=' <<<"$details" || fail "signature has no secure timestamp"

xcrun stapler validate "$app" || fail "no valid notarisation ticket stapled to the app"
spctl --assess --type execute --verbose=2 "$app" || fail "Gatekeeper (spctl --assess) rejects the app"

echo "signature ok: $app"
