#!/usr/bin/env bash
# ext.sh <command>: drives the extension popup (dev build, dist/dev/chrome) in its own agent-browser session.
# Needs the dev build and the API on :3000; see ../SKILL.md § Extension.
#   open      launch the session with the extension and open the popup as a tab
#   login     unlocked popup with the dev account, from any state (sign-in or unlock form)
#   lock      Lock; prints locked
#   state     unlocked / locked (unlock form) / signedOut (sign-in form) / loading
#   refresh   reload the popup page after a popup change (the vault stays unlocked)
#   restart   new browser with the current build, signed in again: after a background, host or
#             offscreen change (chrome.runtime.reload unloads an extension loaded by --load-extension)
#   close     close the session: the next open starts with a fresh profile (signed out)
#   session   print the agent-browser session name (for agent-browser --session …)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(git -C "$HERE" rev-parse --show-toplevel)"
SESSION_JS="$HERE/session.js"
EXT_DIR="$ROOT/apps/extension/dist/dev/chrome"
AB_SESSION="lutrel-ext"
ab() { agent-browser --session "$AB_SESSION" "$@"; }
js_str() { node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$1"; }

cmd="${1:-state}"
[[ "$cmd" == session ]] && { echo "$AB_SESSION"; exit 0; }
[[ -f "$EXT_DIR/manifest.json" ]] || { echo "no dev build in $EXT_DIR: run node scripts/dev.ts chrome --no-browser in apps/extension" >&2; exit 1; }

# Chrome derives an unpacked extension's id from its path (the manifest has no key).
EXT_ID="$(node -e 'const h=require("crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0,32);process.stdout.write([...h].map(c=>String.fromCharCode(97+parseInt(c,16))).join(""))' "$EXT_DIR")"
POPUP="chrome-extension://$EXT_ID/popup/index.html"

open_popup() {
  ab --extension "$EXT_DIR" open "$POPUP" >/dev/null
  ab wait --fn "document.querySelector('main, [aria-label=\"Search logins\"]') !== null" >/dev/null
  # The real popup is as wide as its body (360px); a viewport that size keeps the layout honest.
  ab set viewport 360 600 >/dev/null
}

STATE_JS='(() => {
  if (document.querySelector("[aria-label=\"Search logins\"]")) return "unlocked";
  const label = [...document.querySelectorAll("button[type=submit]")].map((b) => b.textContent);
  if (label.includes("Unlock")) return "locked";
  if (label.includes("Sign in")) return "signedOut";
  return "loading";
})()'

wait_state() { ab wait --fn "$STATE_JS === $(js_str "$1")" >/dev/null && echo "$1"; }

case "$cmd" in
  close) ;;
  restart) ab close >/dev/null 2>&1 || true; open_popup ;;
  *) [[ "$(ab get url 2>/dev/null || true)" == "$POPUP"* ]] || open_popup ;;
esac

case "$cmd" in
  open)  ab eval "$STATE_JS" ;;
  state) ab eval "$STATE_JS" ;;
  login|restart)
    email="$(sed -nE 's/.*ACCOUNT = \{ email: "([^"]+)".*/\1/p' "$SESSION_JS")"
    password="$(sed -nE 's/.*ACCOUNT = \{.*password: "([^"]+)".*/\1/p' "$SESSION_JS")"
    ab eval --stdin <<JS
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = () => $STATE_JS;
  for (let i = 0; i < 50 && state() === "loading"; i++) await sleep(100);
  if (state() === "unlocked") return "unlocked";
  // The first form is the last used profile's unlock, or the sign-in when there is no profile.
  const form = document.querySelector("form");
  const fill = (el, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const email = form.querySelector("input[type=email]");
  if (email) fill(email, $(js_str "$email"));
  fill(form.querySelector("input[type=password]"), $(js_str "$password"));
  await sleep(50);
  form.querySelector("button[type=submit]").click();
  for (let i = 0; i < 400; i++) {
    await sleep(100);
    if (state() === "unlocked") return "unlocked";
    const error = document.querySelector("[role=alert]");
    if (error && form.getAttribute("aria-busy") !== "true") return "error: " + error.textContent;
  }
  return "timed out at " + state();
})()
JS
    ;;
  lock)
    ab find role button click --name Lock >/dev/null
    wait_state locked
    ;;
  refresh)
    ab reload >/dev/null
    ab wait --fn "$STATE_JS !== 'loading'" >/dev/null
    ab eval "$STATE_JS"
    ;;
  close) ab close >/dev/null 2>&1 || true; echo closed ;;
  *) sed -n '2,13p' "$0"; exit 1 ;;
esac
