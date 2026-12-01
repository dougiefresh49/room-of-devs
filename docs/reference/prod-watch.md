# Prod-watch commands for the room daemon

The exact commands behind the prod-watch slot in AGENTS.md ("Surfaces and
verification"). The fleet `prod-watch` skill owns the loop, the verdicts and
the deadlines. The service is the room daemon and the mobile SPA it serves.
Only Doug uses it; there is no production environment. Audio and the phone's
Tailscale path are outside the watch.

Run from the repo checkout, in zsh or bash, with both set:

- `C`: the commit under watch.
- `S`: the trigger time in UTC, `YYYY-MM-DD HH:MM:SS`. For the baseline, set
  it 15 minutes earlier.

The commands bill nothing and change no runtime state. They read the mobile
token from its file into a header; keep it out of URLs and output.

## Log source

`hook.log` rotates to `hook.log.1` past 5 MB, so read both. Daemon lines are
stamped UTC and shell-script lines local time, in one format, so the filter
reads only daemon tags. Trouble is any line it prints that the baseline
lacks. `commands: clear_failed` is benign.

```bash
cat ~/.cursor/tts/logs/hook.log.1 ~/.cursor/tts/logs/hook.log 2>/dev/null | awk -v s="[$S" '$0 >= s && /^\[[^]]*\] (server|gemini|elevenlabs|audio|dynamic|live|state|state-watch|panel-ws|mobile-http|commands|interpreter|hid|lineage): [^:]*([Ee]rror|[Ff]ailed|[Ii]nvalid|WARNING)/'
```

`server.log` is the daemon's stdout and stderr, with no timestamps. This
counts crash and bad-config lines since the last good boot; expect `0`.

```bash
awk '/^tts-server watching:/{n=0} /^(Node\.js v|FATAL ERROR|config\.json: )/{n++} END{print n+0}' ~/.cursor/tts/logs/server.log
```

## Health endpoint

Port 4785 is the default `mobile_port`. Expect 200, `boot` within 5 seconds
of the process start time under "Deploy platform", and `failedCount` no
higher than before the restart. The body has the boot time and no build
hash. A 401 means the token file changed after boot, not that the daemon is
down. Keep the `jq` filter: the full body holds session text.

```bash
auth() { printf 'Cookie: mobile_token=%s' "$(tr -d '[:space:]' < ~/.cursor/tts/mobile_token)"; }
auth | curl -fsS -m 5 -w '%{stderr}%{http_code}\n' -H @- http://127.0.0.1:4785/snapshot | jq -c '{boot: (.epoch/1000|floor|strflocaltime("%F %T")), protocolVersion, failedCount}'
```

## User path

`GET /`, the page the phone opens. Expect 200 and `same`: the served page
names the same hashed bundles as `$C`. curl runs no page code, so it never
acts as the phone. `auth` is defined above.

```bash
auth | curl -fsS -m 5 -w '%{stderr}%{http_code}\n' -H @- http://127.0.0.1:4785/ | diff - <(git show "$C:packages/mobile/dist/index.html") && echo same
```

## Deploy platform

A restart copies the checkout named in `~/.cursor/tts/repo_root` as it
stands, without pulling, so a checkout behind `origin/main` rolls the daemon
back. Before one, record the first command's output (the previous identity)
and check that the second prints `$C`.

```bash
ps -o pid,lstart,command -p "$(cat ~/.cursor/tts/.tts-server.pid)"
git -C "$(cat ~/.cursor/tts/repo_root)" log -1 --format='%h %s'
```

`$C` is serving when the process started after the trigger, `stat` prints a
time before that start (`setup.sh` recreates the tree without restarting the
daemon), and the three `diff`s print nothing. That covers the daemon and
mobile layers only. The last command is the restart history in local time;
the `Started (PID N)` before the newest is what was live before.

```bash
stat -f %SB ~/.cursor/tts/tts-server
D=$(mktemp -d) && git archive "$C" tts-server/src packages/protocol/src packages/mobile/dist | tar -x -C "$D"
diff -rq -x protocol "$D/tts-server/src" ~/.cursor/tts/tts-server/src
diff -rq "$D/packages/protocol/src" ~/.cursor/tts/tts-server/src/protocol
diff -rq "$D/packages/mobile/dist" ~/.cursor/tts/tts-server/mobile-dist
cat ~/.cursor/tts/logs/hook.log.1 ~/.cursor/tts/logs/hook.log 2>/dev/null | grep -a '\] tts-server: ' | tail -6
```

Use this `ps` line, not `tts-server.sh status`: `status` deletes the pid file
when the daemon is down.
