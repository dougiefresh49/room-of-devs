#!/usr/bin/env bash
#
# hook_stop.sh — Claude Code "Stop" hook entry point.
# Uses Node.js ingest if tts-server is installed, falls back to bash.
#
set -euo pipefail

# Q-14: honor exported TTS_DIR (shared resolver).
# shellcheck disable=SC1091
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/tts-dir.sh"
# shellcheck disable=SC1091
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/tsx-run.sh"
SERVER_DIR="$TTS_DIR/tts-server"
SCRIPTS_DIR="$TTS_DIR/scripts"
LOG_FILE="$TTS_DIR/logs/hook.log"

mkdir -p "$(dirname "$LOG_FILE")"

PAYLOAD="$(cat)"

# Stop-seen marker (#102), stamped before any check below: a settled T3
# thread's SessionEnd ingests only a turn that ended after the last Stop, so
# whatever Stop decides here (listening off, duplicate, bash fallback) stands.
if [ "${CR_SETTLE_FINAL:-}" != "1" ] &&
    [[ $PAYLOAD =~ \"session_id\"[[:space:]]*:[[:space:]]*\"([A-Za-z0-9-]{12}) ]]; then
    touch "$TTS_DIR/.stop_seen_${BASH_REMATCH[1]}" 2>/dev/null || true
fi

# Check listening flag
LISTENING_FLAG="$TTS_DIR/listening.enabled"
if [ -f "$LISTENING_FLAG" ]; then
    case "$(tr -d ' \n' < "$LISTENING_FLAG")" in
        0|false|FALSE|off) exit 0 ;;
    esac
fi

# Prefer Node.js ingest (faster, no python subprocess overhead)
if [ -f "$SERVER_DIR/src/ingest.ts" ] && tsx_available; then
    cd "$SERVER_DIR"
    tsx_exec src/ingest.ts <<<"$PAYLOAD"
fi

# Settle-final (hook_session_end.sh) needs the Node ingest's per-turn claim
# and completed-turn check; the bash fallback has neither, so skip it.
[ "${CR_SETTLE_FINAL:-}" = "1" ] && exit 0

# Fallback to bash script
exec bash "$SCRIPTS_DIR/ingest_claude_code.sh" <<<"$PAYLOAD"
