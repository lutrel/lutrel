# Shared by the design-session scripts: paths, ports and the agent-browser session.
set -euo pipefail
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
SCRIPTS="$ROOT/.claude/skills/design-session/scripts"
SESSION_JS="$ROOT/.claude/skills/lutrel-session/scripts/session.js"
STATE="$ROOT/.design-session"
WEB_URL="http://localhost:5173"
SB_URL="http://localhost:6006"
# Account login only works from the :5173 origin (the local API's CORS allow-list).
AB_APP="lutrel-design"
AB_SB="lutrel-design-sb"
EXT_SH="$ROOT/.claude/skills/lutrel-session/scripts/ext.sh"

# A leading --ext points ab (css.sh, shot.sh) at the extension popup's browser instead of the web app's.
if [[ "${1:-}" == "--ext" ]]; then AB_APP="$("$EXT_SH" session)"; shift; fi

ab() { agent-browser --session "$AB_APP" "$@"; }
ab_sb() { agent-browser --session "$AB_SB" "$@"; }

# Any HTTP answer counts: the API answers 404 on /.
port_up() { curl -s -m 2 -o /dev/null "http://localhost:$1/"; }

# The Chrome dev build only: a Firefox one can run beside it. dev.ts without a browser argument means chrome.
ext_running() { pgrep -f 'scripts/dev\.ts( --[^ ]+)*( chrome|$)' >/dev/null; }

current_id() { cat "$STATE/current" 2>/dev/null || { echo "no design session: run start.sh <id>" >&2; exit 1; }; }

# JSON-quotes a shell string for use inside generated JS.
js_str() { node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$1"; }
