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
- launchd owns the daemon process (the LaunchAgent `setup.sh` writes,
  #129). `tts-server.sh start`/`restart` sync the source, then hand the
  launch to launchd, so a deploy survives the agent's session ending.
  Never start `tsx src/index.ts` by hand: a daemon in an agent's process
  tree dies with that session.
- A lead deploys after its PR merges, as part of what its issue owes.
  Deploys run one at a time, since they all write the one install, and
  the fast-forward below is part of the deploy. In order:
  1. Wait until no other deploy is running: `pgrep -fl
     '[t]ts-server.sh|[s]etup.sh|[p]anel-dev-install.sh'` prints nothing.
  2. Check the main checkout is clean, on `main` and not ahead of
     `origin/main`. Anything else is the owner's work: stop and report
     it.
  3. `git -C <main checkout> pull --ff-only` (AGENTS.md standing
     sign-offs). The checkout is now at or after your merge commit and
     carries every change merged before it; that is the normal deploy.
  4. Run the layer's deploy command. Its prod-watch `$C` is the
     checkout's HEAD after the pull.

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
   what it bundles rebuilds it**: mobile source or a workspace package
   it imports (`@room/protocol`, `@room/room-client`, `@room/ui`). Run `pnpm --filter @room/mobile build` as
   the PR's last commit, after rebasing onto current `main`. On a `dist/`
   conflict, never hand-merge the hash-named bundles: take `main`'s
   `dist/`, rebase, rebuild. Any other PR never commits `dist/` changes.
2. **Panel bundles are never built in a worktree for install.** `pnpm
   tauri dev` from a worktree is fine for HMR-driven UI work (a local dev
   window, not the installed Room.app), but it shares the real daemon's
   WebSocket and sees live room state: look, don't mutate.
   `panel-dev-install.sh` / `tauri build` + install happen only from the
   main checkout.

## Hot files

Small shared surfaces that many features want to touch:
`packages/protocol/src/` (wire contract),
`tts-server/src/services/commands.ts` (command registry),
`packages/ui/src/tokens.css` (color authority), and in `tts-server/src/`
`config.ts` (Config interface), `index.ts` (daemon wiring) and
`state.ts`.

- When two open issues need the same hot-file change, land that change
  in its own PR first and have both branch from it.
- Protocol changes stay additive, so an older daemon or client still
  parses the new shape.
- Before editing a hot file, check whether another open PR already
  changes it (`gh pr list --json number,files --jq '.[] |
  select(any(.files[]; .path | startswith("<path>"))) | .number'`,
  with a full path from the list, or the directory for protocol). If one does,
  build on that PR's change once it lands rather than in parallel.
- Conflicts elsewhere are resolved at rebase, not prevented by a file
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
