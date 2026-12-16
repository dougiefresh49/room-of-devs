/**
 * ConvoSheet — the full-screen conversation sheet for injectable sessions
 * (spec §B1/§B2). Ties the CALL and CHAT surfaces together and owns the small
 * amount of orchestration that isn't audio:
 *
 *   - /thread history via useThread (refetched on convo-state's threadRev);
 *   - the call/chat slide (two absolutely-stacked panels; the controller's one
 *     <audio> is untouched, so audio never breaks across the slide);
 *   - go-live / end-live / reply-send through the RoomClient;
 *   - a 1s tick that advances the live timer + expires the ack beat.
 *
 * Opened from an AgentCard "Chat" action (App owns convo.open + prime-on-tap).
 */
import { useEffect, useRef, useState } from "react";
import type { AgentView, Command, NowPlaying } from "@room/protocol";
import { Sheet, SheetContent, SheetTitle } from "@room/ui";
import { client, requestWithTimeout } from "../client.js";
import { audioController } from "../audio/controller.js";
import { convo, useConvo } from "../convo-state.js";
import { useThread } from "../thread.js";
import { clearDraft } from "../drafts.js";
import { getLiveMutePref, setLiveMutePref, getPrefs } from "../prefs.js";
import { isChatEligible, isReplyComposerEligible, readLiveMuted } from "../agent-ext.js";
import type { ReplayEntry } from "../api.js";
import { CallView } from "./CallView.js";
import { ChatView } from "./ChatView.js";

const REPLY_FAILURE_ANNOUNCE: Record<string, string> = {
  not_in_team: "Not in team — respawn from +",
  pane_not_ready: "Agent isn't running — respawn from +",
  not_provisioned: "T3 reply not set up — run t3-provision-bearer.sh",
  auth_expired: "T3 login expired — re-provision",
  t3_unreachable: "T3 app not reachable",
  thread_missing: "Could not find the T3 thread",
  dispatch_rejected: "T3 rejected the reply",
  t3_timeout: "T3 reply timed out",
};

/** 1s wall clock, only while the sheet is open (drives timer + ack expiry). */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function fmtElapsed(startedAt: number | null, now: number): string {
  if (!startedAt) return "0:00";
  const sec = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/** Marker on the history entries the open sheet owns: 1 = chat, 2 = call view. */
const HISTORY_KEY = "roomConvo";
/** The depth of the entry beneath a pushed one. */
const PREV_KEY = "roomConvoPrev";
const DOC_KEY = "roomConvoDoc";
const DOC_ID = Math.random().toString(36).slice(2);

function historyRecord(): Record<string, unknown> {
  const st: unknown = window.history.state;
  return st && typeof st === "object" ? (st as Record<string, unknown>) : {};
}

function depthOf(st: Record<string, unknown>): number {
  const d = st[HISTORY_KEY];
  return typeof d === "number" ? d : d === true ? 1 : 0;
}

/**
 * Browser back (Android's edge swipe, the back button) steps back through the
 * sheet instead of leaving the app. The sheet keeps a same-URL history entry
 * per level it was opened to: the chat, and the call view on top of it. An
 * entry is pushed only when the depth rises, which follows a tap (opening the
 * sheet, Go live, the Call pill), and one tap pushes at most one entry (#218:
 * a push without user activation, as from a popstate handler, makes Chrome
 * mark the entry below as skippable, so the next back left the app). Opening
 * a live card straight into the call view therefore pushes one entry, and
 * back from there closes the sheet. Back pops a level and `onBack` follows it
 * without pushing. Leaving a level any other way pops its entry, or rewrites
 * it when the level below was never pushed, so the stack never grows.
 * history.back() is async; `pending` swallows its popstate and re-syncs.
 */
const backNav = { depth: 0, pending: false, onBack: (_depth: number) => {} };

function syncHistory(): void {
  if (backNav.pending) return;
  const st = historyRecord();
  const cur = depthOf(st);
  if (backNav.depth > cur) {
    window.history.pushState(
      { ...st, [HISTORY_KEY]: backNav.depth, [PREV_KEY]: cur, [DOC_KEY]: DOC_ID },
      "",
    );
  } else if (backNav.depth < cur) {
    const ours = st[DOC_KEY] === DOC_ID;
    const prev = typeof st[PREV_KEY] === "number" ? (st[PREV_KEY] as number) : 0;
    if (ours && prev >= backNav.depth) {
      backNav.pending = true;
      window.history.back();
      return;
    }
    // The level below was never pushed, or the marker is left over from
    // before a reload (going back could load the old document): rewrite it.
    const { [HISTORY_KEY]: _d, [PREV_KEY]: _p, [DOC_KEY]: _i, ...rest } = st;
    window.history.replaceState(
      backNav.depth === 0
        ? rest
        : ours
          ? { ...st, [HISTORY_KEY]: backNav.depth }
          : { ...rest, [HISTORY_KEY]: backNav.depth },
      "",
    );
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => {
    if (backNav.pending) {
      backNav.pending = false;
      syncHistory();
      return;
    }
    const cur = depthOf(historyRecord());
    if (cur < backNav.depth) backNav.onBack(cur);
  });
}

/** `depth`: 0 closed, 1 chat, 2 call view. `onBack(depth)` gets the level back landed on. */
function useBackCloses(depth: number, onBack: (depth: number) => void): void {
  backNav.onBack = onBack;
  useEffect(() => {
    backNav.depth = depth;
    syncHistory();
  }, [depth]);
}

/** The visible viewport (bug 5): tracks the software keyboard so the sheet —
 *  and the composer at its bottom — shrink to the area ABOVE the keyboard. */
interface Viewport {
  top: number;
  height: number;
}
function readViewport(): Viewport {
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  if (vv) return { top: vv.offsetTop, height: vv.height };
  return { top: 0, height: typeof window !== "undefined" ? window.innerHeight : 0 };
}
function useViewport(active: boolean): Viewport {
  const [vp, setVp] = useState<Viewport>(() => readViewport());
  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const vv = window.visualViewport;
    const update = () => setVp(readViewport());
    update();
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [active]);
  return vp;
}

interface ConvoSheetProps {
  agents: AgentView[];
  nowPlaying: NowPlaying | null;
  replayAll: ReplayEntry[];
}

export function ConvoSheet({ agents, nowPlaying, replayAll }: ConvoSheetProps) {
  const state = useConvo();
  const sessionId = state.sessionId;
  const agent = sessionId ? agents.find((a) => a.sessionId === sessionId) : undefined;
  const { items } = useThread(sessionId, state.threadRev);
  // Drop optimistic reply echoes the fresh transcript now covers (or TTL).
  useEffect(() => {
    if (sessionId) convo.reconcilePendingReplies(sessionId, items);
  }, [sessionId, items]);
  // The 1s clock (timer + ack-beat expiry) only runs while live / going live —
  // so a plain non-live chat never re-renders its thread on a ticker.
  const now = useNow(!!sessionId && (!!agent?.live?.on || state.callView));
  const vp = useViewport(!!sessionId);
  // Focus target on open — see onOpenAutoFocus below.
  const contentRef = useRef<HTMLDivElement | null>(null);
  // We open without a Radix Trigger (controlled `open`), so Radix has no
  // element to return focus to on close — capture the opener ourselves.
  // Captured inside onOpenAutoFocus: a mount effect is too late (child
  // effects run first, so Radix has already moved focus into the sheet).
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  // Kept in a ref so the back handler always sees the current session's state.
  const backRef = useRef<(depth: number) => void>(() => convo.close());
  const sheetDepth = !sessionId || !agent ? 0 : state.callView && agent.site !== true ? 2 : 1;
  useBackCloses(sheetDepth, (depth) => backRef.current(depth));

  if (!sessionId || !agent) return null;

  const name = agent.label || agent.name;
  const liveOn = !!agent.live?.on;
  // convo-state owns callView: go-live sets it, send-a-text/end-live/live-off
  // clear it. Honor it directly — during the sub-second go-live optimism window
  // (callView true, liveOn not yet) the CALL surface is already shown.
  // Site cards (#204) have no call surface: live there means autoplay to this
  // phone, so the sheet always stays on the chat (read-only thread).
  const site = agent.site === true;
  const callView = state.callView && !site;
  const elapsed = fmtElapsed(state.liveStartedAt, now);
  const ackFlash = state.ackFlashUntil != null && now < state.ackFlashUntil;
  const liveBusy = state.liveTransition !== "idle";
  const muteBusy = state.muteTransition !== "idle";
  const chatEligible = isChatEligible(agent);
  const liveMuted =
    state.muteTransition === "muting"
      ? true
      : state.muteTransition === "unmuting"
        ? false
        : readLiveMuted(agent);

  const handleGoLive = async () => {
    // One live transition at a time: the guard returns null if a Go/End is
    // already in flight (the control is also disabled). Optimistic UI only
    // commits after we hold the transition.
    const token = convo.beginLiveTransition(sessionId, "starting");
    if (token === null) return;
    convo.clearAutoLive(sessionId); // user takes ownership of live
    audioController.prime();
    audioController.primeAck();
    convo.beginLive(sessionId);
    convo.setCallView(true);
    const initialMuted = getLiveMutePref(sessionId);
    try {
      const r = await requestWithTimeout({
        type: "set_live",
        sessionId,
        on: true,
        muted: initialMuted,
      } as Command);
      if (!convo.isLiveTransitionCurrent(sessionId, token)) return; // superseded
      if (!r.ok) {
        convo.endLive(sessionId);
        audioController.announce("Couldn't go live");
      }
    } catch {
      if (convo.isLiveTransitionCurrent(sessionId, token)) {
        convo.endLive(sessionId);
        audioController.announce("Couldn't go live");
      }
    } finally {
      convo.endLiveTransition(sessionId, token);
    }
  };

  const handleEndLive = async () => {
    const token = convo.beginLiveTransition(sessionId, "ending");
    if (token === null) return;
    // Stop phone audio first, clear live state (slides to chat), then tell the
    // daemon — order per §B2. No phone_done here: it would release the grant
    // window before set_live off lands, letting one more clip bill (#147).
    convo.clearAutoLive(sessionId);
    audioController.stop({ reportDone: false });
    convo.endLive(sessionId);
    try {
      const r = await requestWithTimeout({ type: "set_live", sessionId, on: false } as Command);
      if (!convo.isLiveTransitionCurrent(sessionId, token)) return;
      if (!r.ok) audioController.announce("Couldn't end live");
    } catch {
      if (convo.isLiveTransitionCurrent(sessionId, token)) {
        audioController.announce("Couldn't end live");
      }
    } finally {
      convo.endLiveTransition(sessionId, token);
    }
  };

  const handleToggleMute = async () => {
    const targetMuted = !liveMuted;
    const token = convo.beginMuteTransition(sessionId, targetMuted);
    if (token === null) return;
    if (!targetMuted) convo.clearAutoLive(sessionId); // unmute = user-owned live
    setLiveMutePref(sessionId, targetMuted);
    try {
      const r = await requestWithTimeout({
        type: "set_live_mute",
        sessionId,
        muted: targetMuted,
      } as unknown as Command);
      if (!convo.isMuteTransitionCurrent(sessionId, token)) return;
      if (!r.ok) {
        audioController.announce(targetMuted ? "Couldn't mute live" : "Couldn't unmute live");
      }
    } catch {
      if (convo.isMuteTransitionCurrent(sessionId, token)) {
        audioController.announce(targetMuted ? "Couldn't mute live" : "Couldn't unmute live");
      }
    } finally {
      convo.endMuteTransition(sessionId, token);
    }
  };

  const handlePlay = (entry: ReplayEntry) => {
    audioController.prime();
    void audioController.play(entry, { gated: false });
  };

  // Chat-bubble play affordances (§owner 2026-08-15): grant plays the queued
  // update (the normal billed grant path); speak_text re-synthesizes an older
  // final that has no replay clip (billable — the UI marks it "generate").
  const output = getPrefs().output;
  const handleGrant = () => {
    audioController.prime();
    audioController.primeAck();
    client.grant(sessionId, output);
  };
  const handleSpeakText = (text: string) => {
    audioController.prime();
    audioController.primeAck();
    void requestWithTimeout({
      type: "speak_text",
      sessionId,
      text: text.slice(0, 4000),
      output,
    } as unknown as Command).then(
      (r) => {
        if (!r.ok) audioController.announce("Couldn't play that message");
      },
      () => audioController.announce("Couldn't play that message"),
    );
  };

  // Implicit live-muted on chat send: responses then stream in as free text
  // (live heartbeat → throttled /thread refetch) exactly like the T3 app.
  // Only for sessions with no live at all; the user owns any live they set up.
  const startAutoLiveMuted = () => {
    if (!chatEligible || liveOn || liveBusy) return;
    convo.markAutoLive(sessionId);
    void requestWithTimeout({
      type: "set_live",
      sessionId,
      on: true,
      muted: true,
    } as unknown as Command).then(
      (r) => {
        if (!r.ok) convo.clearAutoLive(sessionId);
      },
      () => convo.clearAutoLive(sessionId),
    );
  };

  // Closing the sheet ends only the live WE auto-started (still muted — an
  // unmuted live means the user chose audio and keeps running like a call).
  const endAutoLiveOnClose = () => {
    if (!convo.isAutoLive(sessionId)) return;
    convo.clearAutoLive(sessionId);
    if (agent?.live?.on && readLiveMuted(agent)) {
      void requestWithTimeout({ type: "set_live", sessionId, on: false } as Command).catch(
        () => {},
      );
    }
  };

  const closeSheet = () => {
    endAutoLiveOnClose();
    convo.close();
  };
  // Back from the call view returns to the chat (owner O2 on #216); back from
  // the chat closes the sheet.
  backRef.current = (depth) => {
    if (depth >= 1 && callView) convo.setCallView(false);
    else closeSheet();
  };

  const handleSend = async (text: string): Promise<boolean> => {
    if (text.length > 4000) {
      audioController.announce("Reply too long");
      return false;
    }
    audioController.primeAck(); // unlock the ack element inside this tap
    try {
      const r = await requestWithTimeout({ type: "reply", sessionId, text } as Command);
      if (r.ok) {
        convo.resetLiveClips(sessionId);
        // Echo immediately — injection takes seconds to reach the transcript,
        // so without this the sent message vanishes until a later refetch.
        convo.addPendingReply(sessionId, text);
        convo.bumpThread(); // /thread is the source of truth — refetch now
        startAutoLiveMuted(); // watch the response come in as free live text
        clearDraft(sessionId);
        audioController.announce(`Reply sent to ${name}`);
        return true;
      }
      // Draft is preserved (Composer only clears on `true`) so the user can retry.
      audioController.announce(REPLY_FAILURE_ANNOUNCE[r.code ?? ""] ?? "Couldn't send");
      return false;
    } catch {
      // Timed out / transport down (e.g. wedged daemon) — settle visibly.
      audioController.announce("Couldn't send — check connection");
      return false;
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next) closeSheet();
      }}
    >
      {/*
        Radix owns the modal mechanics now (audit U-7): focus trap, Escape,
        focus return to the card that opened us, body scroll lock, and
        aria-hidden on the rest of the app. `side="full"` + the inline
        visualViewport top/height keeps the sheet pinned above the software
        keyboard exactly as the hand-rolled version did.
      */}
      <SheetContent
        ref={contentRef}
        side="full"
        showClose={false}
        overlayClassName="bg-transparent"
        aria-describedby={undefined}
        className="left-0 right-0 z-50 block gap-0 bg-bg p-0 shadow-none"
        style={{ top: vp.top, height: vp.height }}
        // The composer would otherwise take focus on open and throw up the
        // software keyboard over the conversation. Park focus on the sheet
        // itself; the trap and Escape work from there.
        onOpenAutoFocus={(e) => {
          restoreFocusRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          e.preventDefault();
          contentRef.current?.focus();
        }}
        // Full-screen: the only "outside" is the strip the keyboard leaves
        // behind, and dismissing on a stray tap there would be a surprise.
        onPointerDownOutside={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          restoreFocusRef.current?.focus();
        }}
      >
        <SheetTitle className="sr-only">{`Conversation with ${name}`}</SheetTitle>
        {/*
          overflow-clip, not overflow-hidden: a hidden box is still a scroll
          container, and the call card's KaraokeLine scrollIntoView scrolled it
          sideways at the end of a clip, leaving half chat, half call (#212).
          A clipped box cannot scroll. `inert` keeps focus (which also scrolls)
          out of the off-screen panel.
        */}
        <div className="relative mx-auto h-full max-w-xl overflow-clip">
          {/* CALL surface — the "forward" screen: off-right until callView. */}
          {chatEligible && !site ? (
            <div
              className={`cv-slide absolute inset-0 ${callView ? "translate-x-0" : "translate-x-full"}`}
              aria-hidden={!callView}
              inert={!callView}
            >
              <CallView
                agent={agent}
                nowPlaying={nowPlaying}
                items={items}
                liveClips={state.liveClips}
                ackFlash={ackFlash}
                elapsed={elapsed}
                liveStartedAt={state.liveStartedAt}
                liveBusy={liveBusy}
                liveMuted={liveMuted}
                muteBusy={muteBusy}
                replyable={isReplyComposerEligible(agent)}
                onEndLive={handleEndLive}
                onToggleMute={handleToggleMute}
                onSendText={() => convo.setCallView(false)}
              />
            </div>
          ) : null}

          {/* CHAT surface — base; slides off-left under the call view. */}
          <div
            className={`cv-slide absolute inset-0 ${callView ? "-translate-x-full" : "translate-x-0"}`}
            aria-hidden={callView}
            inert={callView}
          >
            <ChatView
              agent={agent}
              items={items}
              pendingReplies={state.pendingReplies}
              replayAll={replayAll}
              liveOn={liveOn}
              liveClipPlaying={
                nowPlaying?.sessionId === sessionId &&
                nowPlaying.kind === "live" &&
                !nowPlaying.endedAt
              }
              callView={callView}
              elapsed={elapsed}
              ackAts={state.ackAts}
              liveBusy={liveBusy}
              liveTransition={state.liveTransition}
              liveMuted={liveMuted}
              muteBusy={muteBusy}
              chatEligible={chatEligible}
              onGoLive={handleGoLive}
              onEndLive={handleEndLive}
              onToggleMute={handleToggleMute}
              onBackToCall={() => convo.setCallView(true)}
              onCollapse={closeSheet}
              onPlay={handlePlay}
              onGrant={handleGrant}
              onSpeakText={handleSpeakText}
              onSend={handleSend}
            />
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
