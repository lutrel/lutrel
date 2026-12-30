#!/usr/bin/env bash
# rex-tab.sh open [--ext] | close: this checkout's one dev server (serve.sh) in a "Lutrel dev" Rex tab, a pane per log.
# open reuses a server that already runs, and prints "started|running <window> <session>" or "up outside Rex".
source "$(dirname "$0")/common.sh"
[[ -n "${REX_BLOCK:-}" ]] || { echo "not in a Rex terminal: run serve.sh instead" >&2; exit 2; }
SAVED="$STATE/rex-tab"
LOCK="$STATE/rex-tab.lock"
SERVE=".claude/skills/design-session/scripts/serve.sh"
mkdir -p "$STATE"

tab=""; shell=""
if [[ -f "$SAVED" ]]; then read -r tab shell < "$SAVED"; fi
is_open() { [[ -n "$shell" ]] && rex block inspect "$shell" -s "$shell" --json >/dev/null 2>&1; }
# At its prompt the login shell itself is in the foreground, and login shells have a "-" before their name.
is_idle() { rex block call -s "$shell" -b "$shell" process | jq -e '.foreground.argv0 // "" | startswith("-")' >/dev/null; }
report() { echo "$1 $tab $(rex block inspect "$shell" -s "$shell" --json | jq -r .session_id)"; }

# A server from another worktree answers on the same ports but serves other code.
check_checkout() {
  local pid dir
  pid="$(lsof -nP -iTCP:5173 -sTCP:LISTEN -t | head -n 1)"
  dir="$(lsof -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p')"
  [[ "$dir/" == "$ROOT/"* ]] || { echo "the server on :5173 runs from another checkout: $dir" >&2; exit 1; }
}

case "${1:-}" in
  open)
    ext="${2:-}"
    mkdir "$LOCK" 2>/dev/null || { echo "another open is under way (else remove $LOCK)" >&2; exit 1; }
    trap 'rmdir "$LOCK"' EXIT

    if is_open && ! is_idle; then
      if [[ "$ext" == "--ext" ]] && ! ext_running; then
        # A second serve.sh starts only what is down, so web and api must answer first.
        "$SCRIPTS/status.sh" --wait >/dev/null || { echo "the server in the Lutrel dev tab is not up" >&2; exit 1; }
        rex split -s "$shell" -b "$shell" --split=right --label extension --focus=false --interactive -c "$ROOT" \
          -- "$SERVE" --ext >/dev/null
      fi
      report running
      exit 0
    fi
    if port_up 5173 && port_up 3000 && port_up 6006 && { [[ "$ext" != "--ext" ]] || ext_running; }; then
      check_checkout
      echo "up outside Rex"
      exit 0
    fi

    if ! is_open; then
      [[ -z "$tab" ]] || rex window close "$tab" >/dev/null 2>&1 || true
      created="$(rex window new "Lutrel dev" -s "$REX_BLOCK" -c "$ROOT" --focus=false --json)"
      tab="$(jq -er .window_id <<< "$created")"
      shell="$(jq -er '.block_ids[0]' <<< "$created")"
      echo "$tab $shell" > "$SAVED"
      logs=(dev storybook)
      [[ "$ext" != "--ext" ]] || logs+=(extension)
      anchor="$shell"; side=below; ratio=75
      for i in "${!logs[@]}"; do
        log="$STATE/${logs[$i]}.log"
        touch "$log"
        pane="$(rex split -s "$shell" -b "$anchor" --split="$side" --ratio "$ratio" --label "${logs[$i]}" \
          --focus=false --json -- tail -n 100 -F "$log")"
        anchor="$(jq -er --arg a "$anchor" '.block_ids | map(select(. != $a))[0]' <<< "$pane")"
        side=right; ratio=$(( 100 * (${#logs[@]} - i - 1) / (${#logs[@]} - i) ))
      done
    fi
    rex send -s "$shell" -b "$shell" "$SERVE${ext:+ $ext}"
    rex send-key -s "$shell" -b "$shell" enter
    # Until serve.sh has the foreground, the next open would take the shell for idle and type into it again.
    for _ in $(seq 40); do is_idle || break; sleep 0.25; done
    report started
    ;;
  close)
    is_open || { rm -f "$SAVED"; echo "no Lutrel dev tab"; exit 0; }
    # serve.sh stops its services on Ctrl-C; closing the tab first could leave them on their ports.
    if ! is_idle; then
      rex send-key -s "$shell" -b "$shell" ctrl+c
      for _ in $(seq 20); do is_idle && break; sleep 1; done
      is_idle || { echo "serve.sh did not stop: tab left open" >&2; exit 1; }
    fi
    rex window close "$tab" -s "$shell"
    rm -f "$SAVED"
    echo "closed"
    ;;
  *) echo "usage: rex-tab.sh open [--ext] | close" >&2; exit 2 ;;
esac
