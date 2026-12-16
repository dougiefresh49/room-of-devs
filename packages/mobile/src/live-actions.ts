/**
 * End a live call — the one path for every End control (the call view's End
 * and the docked bar's End, #220).
 *
 * Order per §B2: stop this session's phone audio WITHOUT phone_done, clear the
 * live state, then tell the daemon. phone_done before set_live off would
 * release the grant window early and let one more clip bill (#147). One live
 * transition at a time per session: a second tap while one is in flight is
 * dropped by convo's transition guard.
 */
import type { Command } from "@room/protocol";
import { audioController } from "./audio/controller.js";
import { requestWithTimeout } from "./client.js";
import { convo } from "./convo-state.js";

export async function endLiveCall(sessionId: string): Promise<void> {
  const token = convo.beginLiveTransition(sessionId, "ending");
  if (token === null) return;
  convo.clearAutoLive(sessionId);
  // Only this session's audio: ending one call from the bar must not cut
  // another session's clip. An entry without a session id is assumed ours.
  const playing = audioController.getSnapshot().entry;
  if (!playing?.sessionId || playing.sessionId === sessionId) {
    audioController.stop({ reportDone: false });
  }
  convo.endLive(sessionId);
  convo.hideLiveUntilOff(sessionId);
  let failed = false;
  try {
    const r = await requestWithTimeout({ type: "set_live", sessionId, on: false } as Command);
    if (!convo.isLiveTransitionCurrent(sessionId, token)) return;
    failed = !r.ok;
  } catch {
    failed = convo.isLiveTransitionCurrent(sessionId, token);
  } finally {
    convo.endLiveTransition(sessionId, token);
  }
  if (failed) {
    convo.unhideLive(sessionId);
    audioController.announce("Couldn't end live");
  }
}
