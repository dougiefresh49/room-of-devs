/**
 * Mobile room shell (Phase 5, chunks C + D). Owns the store reads and wires the
 * shared RoomClient to the presentational components:
 *   Header (device toggle, hold, catch-up)  ·  RoomGrid of AgentCards  ·
 *   HiddenDevs  ·  ReplayHistory  ·  docked MiniPlayer  ·  Toast  ·  PickerSheet.
 *
 * Audio is the AudioController's job (src/audio/controller.ts). App only:
 *   - feeds it every snapshot frame (grant pickup / handoff / finalize settle
 *     there, alongside where grant optimism settles in the client store);
 *   - owns the replay catalog for the history list + resolves which cached clip
 *     an agent's "Replay last" / catch-up plays, then hands entries to the
 *     controller. Components never touch <audio>.
 *
 * Grant/spawn/resume/hold go through the one RoomClient. Output device, hidden
 * devs, speed, and listened/cleared history are device-local prefs (prefs.ts).
 *
 * Deferred to chunk E (clean seams): chat/thread, call view, reply composer.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentView, Command, SettledSessionView } from "@room/protocol";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@room/ui";
import {
  selectConnected,
  selectGrantPending,
  selectProtocolMismatch,
  selectRoomHeld,
  selectVisibleAgents,
} from "@room/room-client";
import { client, requestWithTimeout } from "./client.js";
import { fetchReplayList, type ReplayEntry } from "./api.js";
import { audioController } from "./audio/controller.js";
import { useCatchUp } from "./audio/react.js";
import {
  clearFiles,
  getPrefs,
  isHiddenName,
  launchFlags,
  pruneToFiles,
  setDevHidden,
  setOutputDevice,
  setRoomFilter,
  subscribePrefs,
  type RoomFilter,
} from "./prefs.js";
import { convo } from "./convo-state.js";
import { byRecentActivity } from "./agent-ext.js";
import { Header } from "./components/Header.js";
import { RoomGrid } from "./components/RoomGrid.js";
import { SettledGrid, type SettledPlay } from "./components/SettledGrid.js";
import { HiddenDevs } from "./components/HiddenDevs.js";
import { ReplayHistory } from "./components/ReplayHistory.js";
import { MiniPlayer } from "./components/MiniPlayer.js";
import { ConvoSheet } from "./components/ConvoSheet.js";
import { Toast } from "./components/Toast.js";
import { PickerSheet } from "./components/PickerSheet.js";

type RoomTab = "active" | "working" | "settled";

/** Shared coarse clock (15s) for the phone-chip staleness belt. */
function useClock(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/**
 * The replay catalog for the history list. Fetches on mount, refetches whenever
 * the controller flags the catalog dirty (new frame, live finalize, track end),
 * and prunes stale listened/cleared entries on each load.
 *
 * Coalesced (Sol finding 7): at most one fetch in flight; overlapping dirty
 * signals collapse into a single queued rerun. Serialization guarantees a
 * stale response can never overwrite a newer catalog or prune from it.
 */
function useReplayList(): { all: ReplayEntry[]; loaded: boolean; refresh: () => void } {
  const [all, setAll] = useState<ReplayEntry[]>([]);
  // False until the first fetch answers, so an empty list isn't read as "no clips".
  const [loaded, setLoaded] = useState(false);
  const inFlight = useRef(false);
  const queued = useRef(false);
  const refresh = useCallback(function run() {
    if (inFlight.current) {
      queued.current = true;
      return;
    }
    inFlight.current = true;
    void fetchReplayList()
      .then((list) => {
        pruneToFiles(list.map((e) => e.file));
        setAll(list);
        setLoaded(true);
      })
      .catch(() => {
        /* keep prior list */
      })
      .finally(() => {
        inFlight.current = false;
        if (queued.current) {
          queued.current = false;
          run();
        }
      });
  }, []);
  useEffect(() => refresh(), [refresh]);
  useEffect(() => audioController.onListDirty(refresh), [refresh]);
  return { all, loaded, refresh };
}

/** An entry's raw session name: sidecar sessionName, else the agent's name. */
function entryRawName(entry: ReplayEntry, agents: AgentView[]): string {
  const sn = (entry.sessionName ?? "").trim();
  if (sn) return sn;
  const agent = agents.find((a) => a.sessionId === entry.sessionId);
  return (agent?.name ?? "").trim();
}

/** Newest cached clip for an agent: by sessionId, else by session name. */
function newestForAgent(all: ReplayEntry[], agent: AgentView): ReplayEntry | undefined {
  return (
    all.find((e) => e.sessionId === agent.sessionId) ??
    all.find((e) => (e.sessionName ?? "").trim() === agent.name.trim())
  );
}

/**
 * Newest spoken update for a settled thread: sessionId only, never acks or
 * live clips. Card names repeat across sessions, so a name match could play
 * another session's clip.
 */
function newestForSettled(all: ReplayEntry[], sessionId: string): ReplayEntry | undefined {
  return all.find((e) => e.sessionId === sessionId && e.kind !== "ack" && e.kind !== "live");
}

export function App() {
  const state = useSyncExternalStore(client.subscribe, client.getState);
  const prefs = useSyncExternalStore(subscribePrefs, getPrefs);
  const clock = useClock();
  const catchUp = useCatchUp();
  const [pickerOpen, setPickerOpen] = useState(false);
  // Active / Working / Settled switch (#134, #206): per-device view state, Active on load.
  const [roomTab, setRoomTab] = useState<RoomTab>("active");
  // Working's type filter stays in memory; the saved pref is Active's (#204).
  const [workingFilter, setWorkingFilter] = useState<RoomFilter>("all");
  const { all: replayAll, loaded: replayLoaded, refresh: refreshReplays } = useReplayList();
  // Settled "Play latest" requests in flight, by sessionId (double-tap guard;
  // the daemon is the billing authority either way).
  const [latestPending, setLatestPending] = useState<ReadonlySet<string>>(() => new Set());

  const connected = selectConnected(state);
  const held = selectRoomHeld(state);
  const protocolMismatch = selectProtocolMismatch(state);
  const snapshot = state.snapshot;
  const nowPlaying = snapshot?.nowPlaying ?? null;
  const allAgents = selectVisibleAgents(state);
  const roomAgents = allAgents.filter((agent) => !isHiddenName(agent.name)).sort(byRecentActivity);
  const workingAgents = roomAgents.filter((agent) => agent.state === "working");
  const settled = (snapshot?.settled ?? []).filter((s) => !isHiddenName(s.name));
  // A settled play saves its clip after the now-playing key the replay list
  // refetches on, so refetch when a settled update retires or a settled play
  // ends; otherwise the card would offer a play the daemon refuses (#166).
  const settledQueuedKey = settled
    .filter((s) => s.queued)
    .map((s) => s.sessionId)
    .join(",");
  // A settled session's playback: its start, its saved clip, and its end.
  const settledPlayingKey =
    nowPlaying && settled.some((s) => s.sessionId === nowPlaying.sessionId)
      ? `${nowPlaying.sessionId}|${nowPlaying.replayFile ?? ""}|${nowPlaying.endedAt ?? ""}`
      : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the keys are the triggers.
  useEffect(() => refreshReplays(), [settledQueuedKey, settledPlayingKey, refreshReplays]);
  // Raised hands stay visible from the Settled tab, on the Active trigger.
  const raisedCount = roomAgents.filter((a) => a.state === "hand_raised").length;

  // Feed every snapshot frame to the audio controller — grant-to-phone pickup,
  // Mac↔phone handoff, and live finalize all settle from these frames — AND to
  // the conversation store (live-clip counting, ack beat, thread refetch on a
  // new final). The effect fires only when the snapshot reference changes
  // (grant-only updates reuse it), which is exactly once per applied frame.
  useEffect(() => {
    audioController.onSnapshot(snapshot);
    convo.onSnapshot(snapshot);
  }, [snapshot]);

  // Visible replay history: drop cleared + hidden-dev entries (newest-first).
  const visibleReplays = useMemo(
    () =>
      replayAll.filter(
        (e) => !prefs.cleared.has(e.file) && !isHiddenName(entryRawName(e, allAgents)),
      ),
    [replayAll, prefs.cleared, allAgents],
  );
  const unheardEntries = useMemo(
    () => visibleReplays.filter((e) => !prefs.listened.has(e.file) && e.kind !== "ack"),
    [visibleReplays, prefs.listened],
  );

  const spawnFlags = (persona: string | null) => {
    const flags = launchFlags();
    return persona ? { ...flags, persona } : flags;
  };

  // A refused spawn/resume must never be silent. The server broadcasts a
  // specific notice (e.g. "Donnie is already in the room") for busy personas;
  // the generic toast fires only if no notice explained the failure first.
  const requestSpawn = (cmd: Command) => {
    const fail = () =>
      window.setTimeout(() => {
        const n = audioController.getNotice();
        if (n && Date.now() - n.at < 3000) return; // server already said why
        audioController.announce("Couldn't start the session");
      }, 500);
    client.request(cmd).then((res) => {
      if (!res.ok) fail();
    }, fail);
  };

  const handleGrant = (sessionId: string) => {
    audioController.prime(); // unlock <audio> in this tap for a later phone route
    client.grant(sessionId, prefs.output);
  };

  // Dismiss a stale raised hand from the phone: free, no synthesis — moves
  // the session's pending queue files to played/ (server-side dismissed
  // semantics), same as re-engaging the session would.
  const handleDismiss = (sessionId: string) => {
    client.send({ type: "dismiss_queue", sessionId });
  };

  // Ack the FAILED badge: no confirmation, casual by design (owner call).
  const handleClearFailed = () => {
    client.send({ type: "clear_failed" });
  };

  const handleReplayLast = (agent: AgentView) => {
    audioController.prime();
    const entry = newestForAgent(replayAll, agent);
    if (!entry) {
      audioController.announce(`No replays yet for ${agent.label || agent.name}`);
      return;
    }
    void audioController.play(entry);
  };

  // Settled cards (#166): one play button, resolved queued update (grant,
  // billed), else saved clip (free), else the thread's last T3 message
  // (play_settled_latest, billable). Before the replay list loads a card
  // treats the clip as present, so the billable synthesis is never offered
  // ahead of a free replay that may exist.
  const settledPlay = (session: SettledSessionView): SettledPlay => {
    if (session.queued) return "update";
    if (!replayLoaded || newestForSettled(replayAll, session.sessionId)) return "replay";
    return "latest";
  };
  const setLatest = (sessionId: string, on: boolean) =>
    setLatestPending((prev) => {
      if (prev.has(sessionId) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(sessionId);
      else next.delete(sessionId);
      return next;
    });
  const handlePlaySettled = (session: SettledSessionView, play: SettledPlay) => {
    audioController.prime();
    if (play === "replay") {
      const entry = newestForSettled(replayAll, session.sessionId);
      if (!entry) {
        audioController.announce(`No saved clip for ${session.title || session.name}`);
        return;
      }
      void audioController.play(entry);
      return;
    }
    audioController.primeAck();
    if (play === "update") {
      client.grant(session.sessionId, prefs.output);
      return;
    }
    const { sessionId } = session;
    if (latestPending.has(sessionId)) return;
    setLatest(sessionId, true);
    const fail = () => {
      refreshReplays(); // a refusal may mean a clip landed that the list hasn't seen
      // The daemon explains a refusal the owner can act on (a failed play to
      // clear) with a notice; the generic toast fires only without one.
      window.setTimeout(() => {
        const n = audioController.getNotice();
        if (n && Date.now() - n.at < 3000) return;
        audioController.announce("Couldn't play the latest message");
      }, 500);
    };
    requestWithTimeout({ type: "play_settled_latest", sessionId, output: prefs.output })
      .then((r) => {
        if (!r.ok) fail();
      }, fail)
      .finally(() => setLatest(sessionId, false));
  };

  // Open the conversation sheet (§B1/§B2). Prime audio in this tap gesture so a
  // later SSE-driven clip / ack can autoplay (§B3: prime on entry); onto a live
  // session, open straight to the call surface.
  const handleChat = (agent: AgentView) => {
    audioController.prime();
    audioController.primeAck();
    convo.open(agent.sessionId, { asCall: !!agent.live?.on });
  };

  const handlePlayEntry = (entry: ReplayEntry) => {
    audioController.prime();
    void audioController.play(entry);
  };

  const handlePlayNewestUnheard = () => {
    audioController.prime();
    const entry = unheardEntries[0];
    if (entry) void audioController.play(entry);
  };

  const handleCatchUp = () => {
    audioController.prime();
    // Oldest unheard first (mobile.html reverses the newest-first list).
    void audioController.startCatchUp([...unheardEntries].reverse());
  };

  // "Clear messages": mark heard+cleared AND stop any cleared clip / catch-up.
  const handleClear = () => {
    const files = visibleReplays.map((e) => e.file);
    clearFiles(files);
    audioController.onFilesRemoved(files);
  };

  // Hiding a dev must also stop its playing clip + drop it from a catch-up run.
  const handleHide = (rawName: string) => {
    const files = replayAll
      .filter((e) => entryRawName(e, allAgents) === rawName)
      .map((e) => e.file);
    setDevHidden(rawName, true);
    audioController.onFilesRemoved(files);
  };

  // Active and Working share one grid; only the card list differs.
  const gridProps = {
    nowPlaying,
    clock,
    output: prefs.output,
    isGrantPending: (sessionId: string) => selectGrantPending(state, sessionId),
    onGrant: handleGrant,
    onReplayLast: handleReplayLast,
    onChat: handleChat,
    onHide: handleHide,
    onDismiss: handleDismiss,
  };

  return (
    <div className="min-h-dvh bg-bg text-fg">
      {protocolMismatch ? (
        <div className="bg-danger/15 px-4 py-2 text-center text-sm text-danger" role="status">
          Protocol mismatch — reload after updating the room
        </div>
      ) : null}
      <Header
        connected={connected}
        failedCount={snapshot?.failedCount ?? 0}
        output={prefs.output}
        held={held}
        catchUp={catchUp}
        unheardCount={unheardEntries.length}
        onSetOutput={setOutputDevice}
        onToggleHold={() => client.send({ type: "hold_room" })}
        onCatchUp={handleCatchUp}
        onStopCatchUp={() => audioController.stopCatchUp()}
        onOpenPicker={() => setPickerOpen(true)}
        onClearFailed={handleClearFailed}
      />

      <main className="mx-auto w-full max-w-xl px-4 py-4 pb-28">
        <Tabs value={roomTab} onValueChange={(v) => setRoomTab(v as RoomTab)}>
          <TabsList
            aria-label="Room view"
            className="mb-3 grid grid-cols-3 rounded-lg border border-line-strong p-0.5"
          >
            <TabsTrigger value="active" className="py-2 text-sm">
              Active
              {raisedCount > 0 ? (
                <>
                  <span
                    aria-hidden
                    className="font-[family-name:var(--rig-mono)] text-[11px] text-state-hand-raised"
                  >
                    {raisedCount}
                  </span>
                  <span className="sr-only">{`, ${raisedCount} with an update ready`}</span>
                </>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="working" className="py-2 text-sm">
              Working
              {workingAgents.length > 0 ? (
                <>
                  <span
                    aria-hidden
                    className="font-[family-name:var(--rig-mono)] text-[11px] text-fg-faint"
                  >
                    {workingAgents.length}
                  </span>
                  <span className="sr-only">{`, ${workingAgents.length} threads`}</span>
                </>
              ) : null}
            </TabsTrigger>
            <TabsTrigger value="settled" className="py-2 text-sm">
              Settled
              {settled.length > 0 ? (
                <>
                  <span
                    aria-hidden
                    className="font-[family-name:var(--rig-mono)] text-[11px] text-fg-faint"
                  >
                    {settled.length}
                  </span>
                  <span className="sr-only">{`, ${settled.length} threads`}</span>
                </>
              ) : null}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="active">
            <RoomGrid
              agents={roomAgents}
              filter={prefs.roomFilter}
              onFilter={setRoomFilter}
              {...gridProps}
            />

            <HiddenDevs
              hiddenNames={prefs.hiddenNames}
              agents={allAgents}
              onShow={(rawName) => setDevHidden(rawName, false)}
            />
          </TabsContent>

          <TabsContent value="working">
            <RoomGrid
              agents={workingAgents}
              filter={workingFilter}
              onFilter={setWorkingFilter}
              emptyText="No threads working"
              {...gridProps}
            />
          </TabsContent>

          <TabsContent value="settled">
            <SettledGrid
              settled={settled}
              playFor={settledPlay}
              isPending={(sessionId) =>
                latestPending.has(sessionId) || selectGrantPending(state, sessionId)
              }
              clock={clock}
              onPlay={handlePlaySettled}
            />
          </TabsContent>
        </Tabs>

        <ReplayHistory
          entries={visibleReplays}
          agents={allAgents}
          listened={prefs.listened}
          unheardCount={unheardEntries.length}
          onPlay={handlePlayEntry}
          onClear={handleClear}
          onPlayNewestUnheard={handlePlayNewestUnheard}
        />
      </main>

      <MiniPlayer agents={allAgents} nowPlaying={nowPlaying} />
      <ConvoSheet agents={allAgents} nowPlaying={nowPlaying} replayAll={replayAll} />
      <Toast />

      <PickerSheet
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onSpawn={({ dir, persona }) =>
          requestSpawn({ type: "spawn_session", dir, ...spawnFlags(persona) } as Command)
        }
        onResume={({ sessionId, dir, persona }) =>
          requestSpawn({
            type: "resume_session",
            sessionId,
            dir,
            ...spawnFlags(persona),
          } as Command)
        }
      />
    </div>
  );
}
