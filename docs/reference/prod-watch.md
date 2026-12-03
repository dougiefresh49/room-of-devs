# Prod-watch commands for the room daemon

The commands behind AGENTS.md's prod-watch slot, for the daemon and the
mobile SPA it serves. Only Doug uses it; there is no production environment.
Audio and the phone's Tailscale path are outside the watch.

Run in one shell from the repo checkout, zsh or bash, with `C` set to the
commit under watch and `S` to the trigger time in UTC (`YYYY-MM-DD HH:MM:SS`).
Start here, and stop if it prints no commit:

```bash
D=$(mktemp -d); B=$(date -u -j -v-15M -f '%F %T' "${S:?}" '+%F %T'); git rev-parse --verify "${C:?}^{commit}"
```

These bill nothing and change no runtime state. Keep the mobile token out of
URLs and output.

## Log source

`hook.log` rotates to `hook.log.1` past 5 MB. The filter takes
daemon tags (stamped UTC) and skips benign lines and ones naming sessions or
projects. First call: baseline. Second: since the trigger. The skill compares
them, by shape with the timestamp stripped and by rate.

```bash
hits() { cat ~/.cursor/tts/logs/hook.log{.1,} 2>/dev/null | awk -v a="[$1" -v b="[$2" '$0 >= a && $0 < b && /^\[[^]]*\] (server|gemini|elevenlabs|audio|dynamic|live|state|state-watch|panel-ws|mobile-http|commands|interpreter|hid|lineage|maintenance): [^:]*([Ee]rror|[Ff]ailed|[Ii]nvalid|WARNING)/ && !/^\[[^]]*\] (state: Seeded|live: tailing|commands: (project voice|clear_failed: acked)|maintenance: retention) / { sub(/team\.sh failed for [^:]*:.*/, "team.sh failed"); print }'; }
hits "${B:?}" "${S:?}"
hits "${S:?}" 9999
```

`server.log` has no timestamps. Crash lines since the last good boot; expect `0`:

```bash
awk '/^tts-server watching:/{n=0} /^(Node\.js v|FATAL ERROR)/{n++} END{print n+0}' ~/.cursor/tts/logs/server.log
```

## Health endpoint

Port 4785 is the default `mobile_port`. Expect 200, `boot` (UTC) within 5
seconds of the process start under "Deploy platform", and `failedCount` no
higher than before the restart. A 401 means the token file changed after
boot, not that the daemon is down.

```bash
auth() { printf 'Cookie: mobile_token=%s' "$(tr -d '[:space:]' < ~/.cursor/tts/mobile_token)"; }
auth | curl -fsS -m 5 -w '%{stderr}%{http_code}\n' -H @- http://127.0.0.1:4785/snapshot | jq -c '{boot: (.epoch/1000|floor|strftime("%F %T")), protocolVersion, failedCount}'
```

## User path

`GET /`, the page the phone opens. Expect 200 and `same`: the served page
names the same hashed bundles as `$C`. curl never acts as the phone.

```bash
git show "${C:?}:packages/mobile/dist/index.html" > "$D/want" && auth | curl -fsS -m 5 -o "$D/got" -w '%{http_code}\n' -H @- http://127.0.0.1:4785/ && diff "$D/want" "$D/got" && echo same
```

## Deploy platform

A restart copies the checkout named in `~/.cursor/tts/repo_root` as it
stands, without pulling, so a checkout behind `origin/main` rolls the daemon
back. Before one, record the first command's output and
check that the second prints `$C`. After a lead's fast-forward
(`worktree-parallel-flow.md`), `$C` is the checkout's HEAD after the
pull, which may be past the lead's own merge commit.

```bash
TZ=UTC ps -o pid,lstart,command -p "$(cat ~/.cursor/tts/.tts-server.pid)"
git -C "$(cat ~/.cursor/tts/repo_root)" log -1 --format='%h %s'
```

The compared paths match `$C` when the process started after the trigger,
`stat` prints an earlier time (`setup.sh` recreates the tree without
restarting), and no `diff` prints. `node_modules` is unproven: a failed
install leaves the new lockfile beside old modules. Last is the restart
history, local time; the `Started (PID N)` before the newest was live before.

```bash
TZ=UTC stat -f %SB ~/.cursor/tts/tts-server
git archive "${C:?}" tts-server/src tts-server/package.json tts-server/pnpm-lock.yaml packages/protocol/src packages/mobile/dist | tar -x -C "$D"
diff -rq -x protocol "$D/tts-server/src" ~/.cursor/tts/tts-server/src
for f in package.json pnpm-lock.yaml; do diff -q "$D/tts-server/$f" ~/.cursor/tts/tts-server/$f; done
diff -rq "$D/packages/protocol/src" ~/.cursor/tts/tts-server/src/protocol
diff -rq "$D/packages/mobile/dist" ~/.cursor/tts/tts-server/mobile-dist
grep -ahs '^\[[^]]*\] tts-server: ' ~/.cursor/tts/logs/hook.log{.1,} | tail -6
```

Don't use `tts-server.sh status`: it deletes the pid file of a dead daemon.
