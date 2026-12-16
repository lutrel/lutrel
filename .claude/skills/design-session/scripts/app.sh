#!/usr/bin/env bash
# app.sh <command>: drives the web app in the agent-browser session without reloading it (a reload locks the vault).
#   login [account|local]  unlocked app: the seeded dev account (default) or a local test vault
#   logout                 Sign out (account session ends, app reloads to the unlock card)
#   lock                   Lock vault
#   seed                   demo records into an empty vault
#   go <path>              client-side navigation
#   state                  app / unlock / welcome / accountLogin / …
#   js <expr>              any expression; \`p\` is window.lutrel
source "$(dirname "$0")/common.sh"
cmd="${1:-state}"; shift || true

url="$(ab get url 2>/dev/null || true)"
if [[ "$url" != "$WEB_URL"* ]]; then
  ab open "$WEB_URL" >/dev/null
  ab wait --fn "document.querySelector('#root')?.childElementCount > 0" >/dev/null
fi

case "$cmd" in
  login)  [[ "${1:-account}" == local ]] && expr='await p.ensure()' || expr='await p.ensure({ account: true })' ;;
  logout) expr='(p.signOut(), "signing out")' ;;
  lock)   expr='(p.lock(), "locking")' ;;
  seed)   expr='await p.seed()' ;;
  go)     expr="(p.go($(js_str "${1:?go <path>}")), await new Promise(r => setTimeout(r, 400)), location.pathname)" ;;
  state)  expr='p.state()' ;;
  js)     expr="${1:?js <expr>}" ;;
  *) sed -n '2,10p' "$0"; exit 1 ;;
esac

ab eval --stdin <<JS
(async () => {
  const p = window.lutrel ?? (await import("/@fs$SESSION_JS?t=" + Date.now()), window.lutrel);
  return $expr;
})()
JS

# Lock and Sign out reload the page, so the result is read from the new page.
if [[ "$cmd" == logout || "$cmd" == lock ]]; then
  ab wait 'input[name="password"]' >/dev/null && echo unlock
fi
