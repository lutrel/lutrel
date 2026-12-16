#!/bin/sh
# cargo's runner in `cargo tauri dev` with a provisioning profile (scripts/tauri.mjs): macOS opens Touch ID's data
# protection keychain only to a signed app bundle whose embedded profile allows its application identifier.
set -eu

exe=$1
shift
: "${LUTREL_DEV_SIGNING_IDENTITY:?}" "${LUTREL_DEV_PROFILE:?}" "${LUTREL_DEV_ENTITLEMENTS:?}" "${LUTREL_DEV_BUNDLE_ID:?}"

name=$(basename "$exe")
bundle="$(dirname "$exe")/Lutrel Dev.app"
rm -rf "$bundle"
mkdir -p "$bundle/Contents/MacOS"
cp -f "$exe" "$bundle/Contents/MacOS/$name"
cp -f "$LUTREL_DEV_PROFILE" "$bundle/Contents/embedded.provisionprofile"
cat >"$bundle/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>$name</string>
  <key>CFBundleIdentifier</key>
  <string>$LUTREL_DEV_BUNDLE_ID</string>
  <key>CFBundleName</key>
  <string>Lutrel Dev</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
</dict>
</plist>
EOF
codesign --force --sign "$LUTREL_DEV_SIGNING_IDENTITY" --entitlements "$LUTREL_DEV_ENTITLEMENTS" "$bundle" >&2
# exec: the app must be the process `cargo tauri dev` kills on a rebuild.
exec "$bundle/Contents/MacOS/$name" "$@"
