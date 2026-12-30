#!/usr/bin/env bash
# serve.sh [--ext]: runs in the foreground whatever of web + api (pnpm dev) and storybook isn't up yet; Ctrl-C stops them.
# --ext also runs the extension's dev build (scripts/dev.ts), which opens it in the user's Chrome through web-ext.
ext="${1:-}" # common.sh shifts --ext away
source "$(dirname "$0")/common.sh"
cd "$ROOT"
mkdir -p "$STATE"
pids=()
trap 'kill "${pids[@]}" 2>/dev/null; wait' EXIT INT TERM

web=0; api=0
port_up 5173 && web=1
port_up 3000 && api=1
if (( web + api == 1 )); then
  # pnpm dev starts both; a second vite would move to :5174, where account login fails (CORS).
  echo "only one of web (:5173) / api (:3000) is up: stop it or start the other by hand" >&2
  exit 1
elif (( web + api == 0 )); then
  # Re-logins hit the per-IP limit on auth routes (10/min) within minutes; turbo's strict env mode
  # would drop the variable, hence loose.
  RATE_LIMIT_DISABLED=true pnpm dev --env-mode=loose > "$STATE/dev.log" 2>&1 &
  pids+=($!)
  echo "pnpm dev → $STATE/dev.log"
fi
if ! port_up 6006; then
  pnpm --filter @repo/ui storybook --no-open > "$STATE/storybook.log" 2>&1 &
  pids+=($!)
  echo "storybook → $STATE/storybook.log"
fi
if [[ "$ext" == "--ext" ]] && ! pgrep -f "extension/scripts/dev.ts|node scripts/dev.ts" >/dev/null; then
  pnpm --filter extension dev:browser chrome > "$STATE/extension.log" 2>&1 &
  pids+=($!)
  echo "extension → $STATE/extension.log"
fi
(( ${#pids[@]} )) || { echo "everything already up"; exit 0; }
wait
