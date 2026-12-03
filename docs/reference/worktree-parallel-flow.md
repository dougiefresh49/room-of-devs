# Worktree parallel flow

The repo-specific rules for working in a worktree here, so parallel work
doesn't trample other work or the live install. The round shape itself
is fleet's: the `autopilot` skill launches one lead per issue, and each
lead builds in its own worktree, files its own PR, babysits it to green
and merges it (`delegate-issue`, "Ship and settle"). This doc covers
only what this repo adds on top of that.

## The constraint that shapes everything

This is not a web app where each worktree runs its own dev server on its
own port. There is exactly **one deploy target**: one daemon
(`~/.cursor/tts/`), one installed Room.app, one phone. Worktrees
parallelize *development*; anything that requires a deploy
(`tts-server.sh restart`, `setup.sh`, panel install, phone testing) runs
**from the main checkout only**, because `tts-server.sh` syncs from the
repo root that `setup.sh` recorded in `~/.cursor/tts/repo_root`.

- Nobody restarts the daemon, runs `setup.sh`, or writes into
  `~/.cursor/tts/` from a worktree.
- A lead deploys after its PR merges, as part of what its issue owes,
  from the main checkout, which must be clean, on `main` and at the
  merge commit. If it is behind, fast-forwarding it is git in another
  checkout (AGENTS.md "The config-mutation gate"): ask, unless a standing
  sign-off covers it.

## Mechanics

Three ways a worktree gets made, all equivalent underneath:

1. A T3 lead's own worktree (`autopilot` sets it up).
2. Agent tool with `isolation: "worktree"` for a Claude subagent, or
   `agent --worktree -p --force "<prompt>"` for cursor-agent. Gotcha:
   cursor-agent's worktree does NOT inherit `.env` (rarely needed;
   delegates make no live API calls anyway).
3. Manual: `git worktree add ../cra-<name> -b <branch> origin/main`, for
   work driven by hand. Keep it OUTSIDE the repo (sibling dir, `cra-`
   prefix) so watchers and globs never see it; `git worktree remove`
   once merged.

Per-worktree setup: `pnpm install` (fast: pnpm's shared store means
mostly hardlinks). Everything runs via tsx/vite, so there's no build
artifact to fight over except the two below.

## The two artifact rules

1. **`packages/mobile/dist/` is committed, and only a PR that changes
   mobile source rebuilds it.** Run `pnpm --filter @room/mobile build` as
   the PR's last commit, after rebasing onto current `main`. On a `dist/`
   conflict, never hand-merge the hash-named bundles: take `main`'s
   `dist/`, rebase, rebuild. A PR that doesn't touch mobile source never
   commits `dist/` changes.
2. **Panel bundles are never built in a worktree for install.** `pnpm
   tauri dev` from a worktree is fine for HMR-driven UI work (a local dev
   window, not the installed Room.app), but it shares the real daemon's
   WebSocket and sees live room state: look, don't mutate.
   `panel-dev-install.sh` / `tauri build` + install happen only from the
   main checkout.

## Hot files

Small shared surfaces that many features want to touch:
`packages/protocol/src/*` (wire contract), `services/commands.ts`
(command registry), `packages/ui/src/tokens.css` (color authority),
`config.ts` (Config interface), `index.ts` (daemon wiring), `state.ts`.

- When two open issues need the same hot-file change, land that change
  in its own PR first and have both branch from it.
- Protocol changes stay additive, so an older daemon or client still
  parses the new shape.
- Otherwise conflicts are resolved at rebase, not prevented by a file
  split. File-ownership lists are for mechanical cursor-agent lanes only
  (CLAUDE.md "Delegation mechanics").

## Free checks in a worktree

Run these before the PR, at no API cost:

- `pnpm typecheck`, `bash -n` on changed shell scripts, `pnpm
  check-fixtures` when protocol changed, a `vite build` dry-compile for
  mobile/panel TS.
- CLI dry-runs: `voice.ts route --dry-run`, `live-tail.ts once`, the
  mock-live harness ([testing-live-mode.md](testing-live-mode.md)).
- Component work eyeballed via `tauri dev` / `vite dev`.
- No Gemini/ElevenLabs calls from a worktree (AGENTS.md "Burning API
  credit to verify").

Checks that need the deployed layer (the daemon, Room.app, the phone)
run after the deploy above, per AGENTS.md "Surfaces and verification".

## Owner-driven parallel work

The owner can hold a personal worktree (`git worktree add ../cra-mine`)
for hand-edits while leads run. Same rules: free checks in the
worktree, deploy only from the main checkout. If a Claude session is
open in a worktree, tell it so: its edits land on that branch, and
`~/.cursor/tts` paths still refer to the ONE live install.
