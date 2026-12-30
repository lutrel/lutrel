#!/usr/bin/env bash
# rex-tab.sh open [--ext] | close: serve.sh in a "Lutrel dev" tab of the Rex session, one pane per log below it.
# Only inside a Rex terminal (REX_BLOCK); elsewhere run serve.sh itself.
source "$(dirname "$0")/common.sh"
[[ -n "${REX_BLOCK:-}" ]] || { echo "not in a Rex terminal: run serve.sh instead" >&2; exit 2; }
SAVED="$STATE/rex-tab"
mkdir -p "$STATE"

tab=""; shell=""
if [[ -f "$SAVED" ]]; then read -r tab shell < "$SAVED"; fi
is_open() { [[ -n "$shell" ]] && rex block inspect "$shell" --json >/dev/null 2>&1; }
# At its prompt the login shell itself is in the foreground, and login shells have a "-" before their name.
is_idle() { rex block call -b "$shell" process | jq -e '.foreground.argv0 // "" | startswith("-")' >/dev/null; }

case "${1:-}" in
  open)
    serve=".claude/skills/design-session/scripts/serve.sh"
    logs=(dev storybook)
    if [[ "${2:-}" == "--ext" ]]; then serve+=" --ext"; logs+=(extension); fi
    if is_open; then
      is_idle || { echo "serve.sh still runs in the Lutrel dev tab: rex-tab.sh close, then open" >&2; exit 1; }
    else
      created="$(rex window new "Lutrel dev" -s "$REX_BLOCK" -c "$ROOT" --focus=false --json)"
      tab="$(jq -er .window_id <<< "$created")"
      shell="$(jq -er '.block_ids[0]' <<< "$created")"
      echo "$tab $shell" > "$SAVED"
      anchor="$shell"; side=below; ratio=75
      for i in "${!logs[@]}"; do
        log="$STATE/${logs[$i]}.log"
        touch "$log"
        pane="$(rex split -s "$REX_BLOCK" -b "$anchor" --split="$side" --ratio "$ratio" --label "${logs[$i]}" \
          --focus=false --json -- tail -n 100 -F "$log")"
        anchor="$(jq -er --arg a "$anchor" '.block_ids | map(select(. != $a))[0]' <<< "$pane")"
        side=right; ratio=$(( 100 * (${#logs[@]} - i - 1) / (${#logs[@]} - i) ))
      done
    fi
    rex send -b "$shell" "$serve"
    rex send-key -b "$shell" enter
    echo "Lutrel dev tab: $tab"
    ;;
  close)
    is_open || { rm -f "$SAVED"; echo "no Lutrel dev tab"; exit 0; }
    # serve.sh stops its services on Ctrl-C; closing the tab first could leave them on their ports.
    if ! is_idle; then
      rex send-key -b "$shell" ctrl+c
      for _ in $(seq 20); do is_idle && break; sleep 1; done
      is_idle || { echo "serve.sh did not stop: tab left open" >&2; exit 1; }
    fi
    rex window close "$tab"
    rm -f "$SAVED"
    echo "closed"
    ;;
  *) echo "usage: rex-tab.sh open [--ext] | close" >&2; exit 2 ;;
esac
