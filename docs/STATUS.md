# Room of Devs — STATUS

Thin index (fleet `html-status` skill): one line per entry, content lives
in the linked docs. Publish with `pnpm docs:publish`. History before
2026-08-29 (the old "Now" section) is in git: `git log -p docs/STATUS.md`.

_Last updated: 2026-12-03 (stale docs and patterns purged, #118)_

## Inbox

Owner drop zone: bugs, findings, ideas, "next I want". One bullet each,
no format rules. Sessions triage at start: bugs to fixes, ideas to the
backlog, work to `active/` specs or Next up. Empty is the goal state.

## Awaiting owner

Live list: `gh issue list --label state/needs-feedback` (and
`state/plan-review`). Open calls live in [decisions.md](decisions.md).

## Next up

The queue is the open issues on `state/open`; the `autopilot` skill
launches a lead per issue. Larger threads with no single issue yet:

1. RIG prototype follow-ups per
   [spec-rig-prototype.md](active/spec-rig-prototype.md), then the
   framework build: work backwards from the prototype to the daemon
   and wire changes, then the shared mobile/desktop component refactor
   ([design-ui-target.md](active/design-ui-target.md)). #68 (UI
   consolidation round 2) waits on plan review.
2. Architecture epics R6 and R7 (#69, #70).
3. Conversational layer Stage 2
   ([design-conversational-layer.md](active/design-conversational-layer.md));
   Stage 1 shipped per
   [spec-interpreter-stage1.md](shipped/spec-interpreter-stage1.md).
4. Arcade buttons Phase 3b, Pico-driven LED feedback
   ([design-arcade-button-controller.md](active/design-arcade-button-controller.md));
   3a HID input shipped (#16).
5. Rules hierarchy pass: run Lauren Tan's hierarchy over the AGENTS.md
   rules that are still prose only (playback-state mutation during
   tests, deploy step per layer).
6. Small daemon fixes in the backlog: the cross-persona spawn race and
   subagent-finish announce filtering
   ([ideas-backlog.md](reference/ideas-backlog.md)).

## Someday

See [reference/ideas-backlog.md](reference/ideas-backlog.md): cmux
evaluation, Android wrapper app, mobile lip-sync, multi-agent
conference mode, Donnie avatar art cleanup, theme switching, the
10,000-ft view, and more.

## Recently shipped

| When       | What                                                                  |
| ---------- | --------------------------------------------------------------------- |
| 2026-12-03 | **Stale docs and patterns purged (#118)**: worktree-parallel-flow now points at `autopilot` for the round shape (#115 absorbed); STATUS, README and the active design docs refreshed; dead briefs and reports archived. |
| 2026-11-25 to 12-03 | **Corefiles on fleet's templates** (#87, #103, #105, #111, #116): AGENTS.md rebuilt from fleet's base, the model table replaced by roster overrides, spine scripts replaced with fleet's copies, `gear/*` dropped (#109, decisions row 39), prod-watch addresses filled (#107). |
| 2026-11-10 | **T3 cards survive the `t3-code` entrypoint (#100)**: idle teardown no longer drops them. |
| 2026-10-04 | **Project voices + car grouped by project (#97)**: each project picks a voice from the mobile app (comic-reader → Michelangelo, cursor-read-aloud → Donatello, fleet → Karai); the car home screen is one tile per project with active sessions, each opening an album-style thread list with a Working/Done/Error second line that refreshes in place. Car speed setting is now the speed heard; re-tapping a paused thread resumes a seekable clip. The daemon reads T3 Code's v2 store (`statev2.sqlite`), so settled threads leave the room and T3 titles resolve again. Owner-verified in the car. Chime follow-up: #99. |
| 2026-10-03 | **eleven_v4 + gemini-3.5-flash-lite (#93)**: decisions rows 35-36. |
| 2026-09-28 | **Android Auto app, phase 1 (#85)**: Room grid in the car, tap a tile to hear its update, clips stream live at the daemon's tempo, T3 tiles show thread title and project. Owner-verified in the car; install from the rolling [android-dev](https://github.com/dougiefresh49/room-of-devs/releases/tag/android-dev) prerelease. Voice reply (phase 2) on hold. |
| 2026-09-26 | **Raph v3 removed from the room**: the `66KaORPuFP0qLgNZk7im` entry deleted from `~/.cursor/tts/characters.json` (and the gitignored repo seed), daemon restarted; "Raphael" resolves to Raph v2 again. The EL voice itself is untouched (still holds a slot). |
| 2026-08-31 | **Claim-at-start shipped (#75)**: threads claim their ticket before working (`state/working` + a one-line claim comment, cleared at settle; protocol in AGENTS.md and architecture-concepts 08); `pnpm spine-lint` enforces one `state/*` label per open issue in CI; the tap-in digest attributes each in-flight ticket via its claim comment and reads last substantive activity, never `updatedAt`. Acceptance passed on the paid run (tap-in named #75 as the in-flight ticket with its claim, $0.0018), so watcher threads are un-gated per decisions row 29; structured claim markers (session-to-ticket join, claim trust) follow as #83. |
| 2026-08-29 | **STATUS reworked to a thin index** (fleet `html-status` skill): the 561-line "Now" history deleted (git has it), rules it still carried folded into AGENTS.md, its decisions recovered as decisions.md rows 17-24; `docs/active/` pruned (Round C/D boards, briefs and kickoff prompts to `archive/`, the UI architecture docs to `shipped/`) |
| 2026-08-29 | **Rulebook split**: AGENTS.md (every agent, fleet convention) and CLAUDE.md (main-session model and delegate guidance) |
| 2026-08-27 | **Memory rework**: Claude Code auto-memory off for this repo (27 of 32 memory files never read in the surviving month), memory dir archived and deleted, CLAUDE.md rewritten in directional shape with dated history stripped, `docs/decisions.md` kept as a parking lot (rows 11-15) |
| 2026-08-20 to 08-29 | **Voice lab** (casting reels, the Raph v3 clone, the local-TTS lane closed, then the move to its own repo): the detail lives in the private `voice-lab` repo, decisions row 16, and [reference/voice-lab-local-tts-postmortem.md](reference/voice-lab-local-tts-postmortem.md). |
| 2026-08-15 | **T3 replies Phase B — reply into T3 threads from mobile** (spec-t3-live-phase-b.md rev 2, built; ONE owner-gated step remains) — mobile composer now enabled for provisioned SDK (T3) sessions; replies POST `thread.turn.start` to T3's local server (`t3-reply.ts`: loopback-IP-literal origin validation, `redirect:error`, no-bearer liveness probe, 0600 bearer w/ owner+regular-file checks, fixed error codes, 6.8s timeout). Auth via `scripts/t3-provision-bearer.sh` (short-TTL admin mint → least-privilege pairing delegate → oauth exchange → 0600 bearer → REVOKE admin as commit gate). Credit guard: sdk branch stamps the phone-ack marker before dispatch (kept on ambiguous post-POST failures) so the turn's UserPromptSubmit never bills a dynamic voice response. Plan reviewed by Sol+grok; grok security-reviewed the diff (found 3 credit-guard issues, all fixed). **DONE overnight:** bearer provisioned + validated (exactly 2 scopes, admin revoked, orphan admin from a first failed run also revoked), `replyable` flips true, full path dry-run-verified through `GET threads/:id`. **OWNER-GATED:** the single real reply POST (wakes an agent + spends Anthropic quota) was intentionally NOT auto-run — see the morning note. Attachments = deferred stretch (composer is text-only). |
| 2026-08-15 | **T3 live mode Phase A — watch/listen + live-mute** (spec-t3-live-phase-a.md, shipped) — SDK-harness (T3 Code) sessions now get chat + go-live on the mobile room page (gate relaxed from team-only to `isTeamSession \|\| isSdkCard`). New live-mute toggle (ChatView header + CallView dock) watches the response as TEXT with ZERO auto Gemini/ElevenLabs spend: intermediates skipped, turn-finals fall back to announce/tap-to-play, plus a queued-before-mute race gate and a retire-before-mode-gate fix. Live text auto-refreshes in chat via a `lastEmitAt` heartbeat stamped at text-observation (covers held finals) → convo-state trailing-throttled `threadRev` bump. New `sdk`/`live.muted`/`lastEmitAt` protocol fields (all optional, deploy-skew safe) + `set_live_mute` command. Sol+grok reviewed the plan; built in 2 delegated worktrees (grok daemon, composer mobile). Verified: full free lane + in-browser (chrome-devtools: chat/go-live/mute-toggle/watching-treatment/auto-refresh) + 1 paid clip (unmuted sdk synth fires; mute mid-call stops the next). Phase B (replies into T3 threads) spec queued. |
| 2026-08-15 | **Chat round 2** — send from chat auto-starts live-muted (free text streaming of the response, T3-style; ends on sheet close unless user takes over), agent-state transitions refetch the thread (finals land in announce mode; 'sending…' resolves), play chips on every agent final (grant queued update / free replay / new billable `speak_text` on-demand synthesis, sparkle=generated vs play=replayed). Image-artifact bubbles → #76. Browser-verified + one bounded synthesis. |
| 2026-08-15 | **Chat reply-echo fix** — sent messages no longer vanish from the mobile chat between send and transcript landing (optimistic pending bubble with 'sending…', reconciled against /thread on match or 3-min TTL; affected tmux AND T3 replies). Browser-verified E2E vs a mock team session. |
| 2026-08-15 | **Phase B VALIDATED by owner** — first real phone→T3 reply landed (16:33 dispatch → phone ack, zero dynamic-response spend; credit guard held) and live mode enabled from the phone on the same session minutes later. spec-t3-live-phase-b moved to shipped/. |
| 2026-08-14 | **T3 Code sessions stay in the room + Settle-aware eviction** — SDK-harness sessions (T3 desktop, `entrypoint: sdk-*`) get an `sdk: true` marker in their state card; SessionEnd `reason=other` (T3's 30-min idle reaper, confirmed in pingdotgg/t3code `ProviderSessionReaper.ts`) and the daemon pid-reaper now KEEP those cards until 12h of inactivity (`SDK_CARD_TTL_MS`). T3's Settle button emits no harness-visible signal (settle = `settledOverride` reclassify + `thread.session.stop`, same `reason=other`), so the room reads T3's local store directly (`~/.t3/userdata/state.sqlite`, read-only: `resume_cursor_json.$.resume` → thread settled/archived/deleted): settled threads evict immediately via both the SessionEnd hook and each reaper sweep (`t3-thread-state.ts`). Terminal-session lifecycle unchanged. Verified free: hook sims (settled cleaned / unsettled kept / non-sdk cleaned) + reaper fakes (settled reaped, fresh sdk kept, 13h-stale sdk reaped) |
| 2026-08-02 | **Round D built into the prototype** — THE HANGAR (fleet zoom rung, floor bus, traffic strip, berth tabs, ⌘K switcher), commissioning bay with live-bound manifest + cost-honest dials, THE TOOL CRIB at /crib (generated 35-instrument manifest, provenance stamps, stock lamps, work orders), SERVICE SCHEMATIC at /map (harness lighting, wire terminals, gap rivets, shift-click part-number deep links); cmdk/dialog/tooltip/sonner/tabs/collapsible adopted — all three dead shadcn primitives now have consumers |
| 2026-07-30 | **RIG P2 "the console" shipped** — panel main window is the RIG console (token flip desktop-only, faceplate + Donnie bay, thread nodes + open-node history, crew manifest, watch chips); input parity landed: desktop typed chat (incl. the panel-ws inject fix) + attachments; ~520 lines of legacy style.css deleted |
| 2026-07-30 | **THE RIG: design target locked + P1 "metal shop" shipped** — design-ui-target.md signed off; --rig-* tokens, 12 RIG primitives + gallery in @room/ui, dock strip reskinned (salience LED bar, ticker, lamps); verified via gallery + codex dock screenshots |
| 2026-07-28 | **Spine validated + Round C concept round** — `state/*`+`gear/*` labels live on the tracker, free `tap-in.ts` harness, 11 questions graded twice (0 wrong answers after deterministic roll-up, <4¢ total); design brief locked and 4 blind concept boards + pick matrix published |
| 2026-07-28 | **#73 architecture concepts** — target layering picked (docs 00–07 in active/architecture-concepts/); docs-publish renders Mermaid → SVG; dock-runaway regression filed as #74 |
| 2026-07-27 | **Round A — audit criticals & quick wins** (#58–#61): perimeter closed (loopback+Tailscale bind, token rotation/no-log, skip-permissions opt-in, spawn-dir allowlist, minimal spawn env, tmux exact-match + pane guard), deploy safety (characters.json survives deploys, recorded repo-root, frozen-lockfile installs, scripts dir-sync), reliability (API timeouts+retry, failedCount badge, 64KB picker read → 0.98s→0.024s, atomic queue writes, periodic retention), hook-layer security (ingest session-id validation, .env allowlist, secrets/text out of argv, log hygiene, retention guard) |
| 2026-07-23 | Refactor Phases 6-7: legacy deletion (mobile.html, SwiftBar), audio/hid splits |
| 2026-07-22 | Mock live harness (free live-mode regression testing)                 |
| 2026-07-21 | Live mode v2 — call + chat views, /thread history, activity feed      |
| 2026-07-19 | Mobile v2.3 — live streaming to phone, speed button, launch flags     |
| 2026-07-08 | Room of Devs Phases 1-4 — panel, personas, replies, team sessions     |
