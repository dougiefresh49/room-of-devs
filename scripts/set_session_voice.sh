#!/usr/bin/env bash
#
# set_session_voice.sh — Assign a voice to a specific Claude Code session.
# Usage: set_session_voice.sh <session_id> <voice_id>
#        set_session_voice.sh <session_id> --clear   (remove override)
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Q-14: honor exported TTS_DIR (shared resolver).
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib/tts-dir.sh"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/lib/tsx-run.sh"
SESSION_VOICES="$TTS_DIR/session_voices.json"
LOG_FILE="$TTS_DIR/logs/hook.log"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] set_session_voice: $*" >> "$LOG_FILE" 2>/dev/null || true; }

SESSION_ID="${1:-}"
VOICE_ID="${2:-}"

if [ -z "$SESSION_ID" ] || [ -z "$VOICE_ID" ]; then
    echo "Usage: set_session_voice.sh <session_id> <voice_id|--clear>" >&2
    exit 1
fi

# Locked read-change-rename (#144): other writers of this map run concurrently.
if ! python3 -c "
import sys

sys.path.insert(0, sys.argv[1])
from json_map_lock import LockTimeout, update_json_map

path = sys.argv[2]
sid = sys.argv[3]
vid = sys.argv[4]

def mutate(data):
    if vid == '--clear':
        data.pop(sid, None)
    else:
        data[sid] = vid
    return True

try:
    update_json_map(path, mutate, reset_corrupt=True)
except LockTimeout as e:
    sys.exit(f'set_session_voice: {e}')
" "$SCRIPT_DIR/lib" "$SESSION_VOICES" "$SESSION_ID" "$VOICE_ID"; then
    log "Failed to update voice for session $SESSION_ID (lock busy or write error)"
    exit 1
fi

if [ "$VOICE_ID" = "--clear" ]; then
    log "Cleared voice override for session $SESSION_ID"
else
    log "Set voice for session $SESSION_ID → $VOICE_ID"
    # Pre-generate phrases for this voice in the background (if not already cached)
    SERVER_DIR="$TTS_DIR/tts-server"
    if [ -f "$SERVER_DIR/src/phrases.ts" ] && tsx_available; then
        (cd "$SERVER_DIR" && run_tsx src/phrases.ts "$VOICE_ID") &>/dev/null &
    fi
fi
