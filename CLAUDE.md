<!-- fleet corefile: CLAUDE-base.md
     Copy to a new repo's root as CLAUDE.md next to the instantiated
     AGENTS.md. This layer is main-session/orchestrator concerns only.
     Everything shared lives in AGENTS.md so delegated prompts can shrink
     to "read AGENTS.md, then do issue #N." The model roster is not here: fleet
     rules/model-roster.md loads in every session through ~/.claude/rules,
     and this file holds only this repo's overrides. Run the sync-corefiles
     skill to re-apply the shared sections.
     Instantiated from fleet corefiles @ 69bc984, 2026-12-15 -->

@AGENTS.md

# Claude main-session guidance

Everything above (AGENTS.md) is the shared rulebook. It applies to every
agent, including subagents. What follows is for the orchestrating Claude
session only.

## Model roster overrides

These win over the default roster in `~/.claude/rules/fleet-model-roster.md`,
which loads in every session.

None.

## Session token hygiene

Per-task cost ≈ context size × wakeup count, whichever model leads,
because every background-task notification re-reads the whole
conversation. This section is spend policy (config); the measurement
behind it is fleet `docs/decisions.md` row 9.

- During big multi-stage rounds, builds beyond small surgical edits go
  to delegates picked from the default roster. Ordinary small tasks:
  author freely.
- A main session running a round by hand writes the specs, reviews
  targeted diffs, and merges. Under the `autopilot` skill, the autopilot
  launches a lead per issue and never builds, reviews or merges; each
  lead takes that work for its own issue and PR, up to the finish its
  launch message names. The autopilot's side lives in the `autopilot`
  skill, a lead's in its launch message and `delegate-issue`.
- In any session, a read that would pull 2,000-line files into the main
  context goes to a delegate that returns the 20 lines that matter.
- Batch verification into ONE delegated round with the complete
  checklist; every extra round-trip is a full-context wakeup.
- File follow-up work found mid-task as a `state/open` GitHub issue with
  enough context to start cold (`state/blocked` with `Blocked by: #N`
  when it waits on the current task), and stay on the current task; an
  idea goes to the repo's backlog. Subagents and delegates never comment
  on context hygiene (fleet `docs/decisions.md` row 61).

## Delegation mechanics

- Delegate prompt shape (the field-test exemplar `delegate-spec-task-67.md`,
  zero merge conflicts across 36 PRs): read AGENTS.md → issue #N is the spec → existing
  machinery to reuse → decisions already made → **Files you own / Do NOT
  touch** (mechanical lanes only; any other builder gets the issues in
  progress beside it and nothing off limits) → what it needs to verify its own work (config: Theo, https://youtu.be/DkNUoPbqdQ4 06:04-07:03) → gates → commit-but-don't-push.
- Check CLI availability before delegating (`command -v agent`,
  `command -v codex`, `command -v agy`); fall back to a Claude subagent if missing, with
  the same worktree isolation when it writes code.
- opus-5.5: the Agent tool with `model: 'opus'` and
  `isolation: 'worktree'`.
- composer/grok: launch through the `cursor-agent` skill, which owns
  the command line; never a bare `agent`. codex: the `codex-review`
  skill for review, `codex-computer-use` for computer use. The skills
  are the one home for CLI flags, so a CLI change touches only them.
- **Two-deadline rule on any external wait** (field-test E3): arm an ack
  timeout and a completion timeout the moment the wait starts; silence is
  not success. Numbers, fallback, and BAD/GOOD live in the `babysit-pr`
  skill.
- **Every "done" from a delegate is a claim requiring one artifact
  produced by someone other than the builder.** The verifier runs the
  check itself, and the artifact must be one that would look different
  if the claim were false. Accepting the builder's own screenshot or
  log doesn't count (field-test E1/E4: the builder self-attested a
  design match nobody independently checked). Builders over-deliver
  against tight specs; verifiers under-verify unless forced to produce
  artifacts. Keep the verifier separate from the builder for anything
  user-visible.
- A fact outside the working tree (docs, a vendor API, pricing) goes to the `scout` agent, which has no shell or grep. Recon inside a codebase or corpus goes to an opus-5.5 subagent when the read is big enough to keep out of your context. One independent review goes to the `reviewer` agent (scout and reviewer both live in fleet `agents/`, installed machine-level), and a multi-model panel goes to the `interrogate` skill.

## Repo-specific orchestration

- Credit-guard-adjacent edits (the double-fire protections and credit
  caps in AGENTS.md "Things the model kept doing wrong") are written by the thread that
  holds the issue's claim, never handed to a delegate.
- Ideas go to `docs/reference/ideas-backlog.md`.
- Before working in a worktree or launching a lane, read
  `docs/reference/worktree-parallel-flow.md` (one deploy target, the
  mobile `dist/` rule, hot files).
- A prompt for UI work states the shared-component requirement explicitly
  (AGENTS.md "Taste").
- Before a big round, probe cursor-agent with a one-line "Reply with
  exactly: OK" prompt, launched the way the `cursor-agent` skill says.
- A backgrounded codex run that has to write files needs a write-enabled
  sandbox; the flags live in the `codex-review` and `codex-computer-use`
  skills.
