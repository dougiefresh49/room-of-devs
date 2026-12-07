# Room of Devs for Android Auto

A standard Media3 media app. Open **Room** in Android Auto to see one tile per
project with live sessions, open a project for its album-style list of threads
(the second line reads Working, Done or Error), tap a thread to hear its
update, and use Queue or steering-wheel track buttons for its saved messages.
There is no reply or automatic new-update playback in this version.

## Build

Use JDK 17 and Android SDK 35 (build tools 35.0.0). Dependencies are pinned to
Media3 1.6.1, compatible with the installed SDK 35. The build needs no emulator;
to look at the car screen on the Mac, see "Test the car UI on the Mac" below.

```sh
export JAVA_HOME="$(brew --prefix openjdk@17)/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
cd android
./gradlew assembleDebug testDebugUnitTest
./gradlew assembleRelease
```

Debug APK: `app/build/outputs/apk/debug/app-debug.apk`.
Without signing environment variables, release produces
`app/build/outputs/apk/release/app-release-unsigned.apk`.
`versionCode` is `git rev-list --count HEAD` (fallback 1), and `versionName` is
`0.1.<versionCode>`. Build after committing for the final revision count.

For signed release builds, set `ANDROID_KEYSTORE_PATH`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD`.
The key stays outside the repository. Debug and release use different signing
keys; uninstall a debug build before installing a signed release. Signed
releases using the same key install over each other.

`.github/workflows/android-release.yml` uses the existing Android signing
secrets. Every merge to `main` that changes `android/**` (or that workflow)
builds a signed `RoomOfDevs.apk`, tags it `android-v0.1.<versionCode>`, and
publishes it as the repository's latest release, with no human step. Merges
that don't touch Android cut no release. Pushing an `android-v*` tag by hand
also attaches the APK to that tag's release. Dispatching the workflow on `main`
or a branch builds a signed artifact only; a dispatch on a tag older than this
change runs that tag's old workflow, which re-attaches its APK.

The newest APK is always at
[releases/latest](https://github.com/dougiefresh49/room-of-devs/releases/latest)
(direct download:
<https://github.com/dougiefresh49/room-of-devs/releases/latest/download/RoomOfDevs.apk>).
The rolling `android-dev` prerelease is no longer updated.

## Install and connect

1. Install the signed APK from the
   [latest release](https://github.com/dougiefresh49/room-of-devs/releases/latest), or use
   `adb install -r app/build/outputs/apk/debug/app-debug.apk` for a local build.
2. Turn on Tailscale on the phone, signed into the same Tailscale account as
   the Mac. The Mac and daemon must be reachable.
3. Launch Room of Devs. Paste the room URL printed by
   `~/.cursor/tts/scripts/mobile_url.sh` (`http://<tailnet IP>:4785/`, no
   token) and tap Connect. Alternatively share that URL from Chrome to Room of
   Devs, then tap Connect. An older URL with `?t=...` still works; the app
   drops the token.
4. Check for `Connected: N threads`. The room URL is stored in private
   SharedPreferences with application backup disabled. The APK contains no
   owner hostname, IP, or token. HTTP is supported for the Tailscale address.

5. In Android Auto settings, tap Version about ten times to enable developer
   settings. In the menu's Developer settings, turn on Unknown sources.
6. Connect the phone to the car and select Room of Devs as the media source.

Changing the setup connection stops the current player and reconnects the room.
If the service was not running, reconnect Android Auto after setup.

### How the app authenticates

A phone sends no credential. The daemon asks Tailscale who owns the calling
tailnet address (`tailscale whois`) and admits it when that user is the Mac's
own Tailscale user, so every device on the owner's login gets in and the family
devices on the same tailnet are refused. Removing a phone from the tailnet
revokes it. Tagged devices and the Mac's own tailnet address are never admitted
this way: containers and emulators on the Mac reach the room from that address.
The static mobile token counts only on a loopback request from the Mac itself,
so the app keeps a `?t=` token only for a loopback room URL (the emulator check
below). Phone browsers paired with T3 Code can still get in with T3's session
cookie.

## Test the car UI on the Mac

An agent can open the Room tab, tap a tile, and screenshot the car screen with
no phone and no sign-in through the Android Automotive OS (AAOS) emulator. Its
media center browses `RoomMediaService` directly, so it shows the same browse
tree Android Auto gets. It is not Android Auto projection: spacing, grid hints
and the colored status words can render differently in the car. The DHU route
further down shows real Android Auto but needs the owner once (a Google
sign-in).

Tap project tiles only, never a thread row. Tiles are browse only and free. A
row reads Done whether its tap replays a saved clip (free) or grants a waiting
update (`hand_raised`, which bills Gemini and ElevenLabs), so the screen can't
tell you which one a tap would do.

Every command below runs from `android/`, with this environment:

```sh
export JAVA_HOME="$(brew --prefix openjdk@17)/libexec/openjdk.jdk/Contents/Home"
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
ui() { adb shell 'uiautomator dump /sdcard/ui.xml >/dev/null && cat /sdcard/ui.xml'; }
tap_text() {  # tap the center of the first on-screen node whose text is exactly $1
  ui | grep -Eo "text=\"$1\"[^>]*bounds=\"[^\"]*\"" | head -1 | grep -Eo '[0-9]+' | tail -4 \
    | paste -sd' ' - | { read x1 y1 x2 y2; [ -n "$y2" ] || { echo "no node: $1" >&2; return 1; }
                        adb shell input tap $(( (x1+x2)/2 )) $(( (y1+y2)/2 )); }
}
```

`tap_text` taps by label because the Connect button moved about 50 pixels
between two fresh AVDs of the same image. Build the debug APK first ("Build"
above).

### AAOS emulator setup (once)

`sdkmanager` comes from the SDK's `cmdline-tools` package (Android Studio's SDK
Manager installs it, or `brew install --cask android-commandlinetools`).

```sh
yes | sdkmanager --licenses
sdkmanager "platform-tools" "emulator" "system-images;android-34-ext9;android-automotive;arm64-v8a"
echo no | avdmanager create avd -n room_aaos \
  -k "system-images;android-34-ext9;android-automotive;arm64-v8a" -d automotive_1024p_landscape
```

Tested with emulator 37.3.10 and system image revision 6 on an arm64 Mac.

### Run a check

Boot it headless and install the debug build:

```sh
emulator -avd room_aaos -port 5560 -no-audio -no-boot-anim -no-snapshot-save -no-window &
export ANDROID_SERIAL=emulator-5560
adb wait-for-device
until [ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; do sleep 3; done
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Connect the app to the daemon. The emulator's traffic would leave from the
Mac's own tailnet address, which the daemon refuses, so forward the room port
over adb and use the loopback URL with the token. The URL goes through a
variable so the token never prints:

```sh
adb reverse tcp:4785 tcp:4785
URL="$(~/.cursor/tts/scripts/mobile_url.sh --local)"
adb shell am start -a android.intent.action.SEND -t text/plain \
  --es android.intent.extra.TEXT "'$URL'" -n com.dougiefresh49.roomofdevs/.SetupActivity
sleep 3
tap_text CONNECT
sleep 5
ui | grep -Eo 'Connected: [0-9]+ threads'
```

The connection survives `adb install -r` of another debug build; a fresh
emulator boot needs the `adb reverse` again. Don't screenshot the setup screen:
it shows the token.

Open the Room tab, screenshot it, list the tile titles, tap one, and screenshot
again. The image has two displays, so `screencap` needs the main display's id:

```sh
adb shell am force-stop com.android.car.media
adb shell am start -a android.car.intent.action.MEDIA_TEMPLATE \
  --es android.car.intent.extra.MEDIA_COMPONENT com.dougiefresh49.roomofdevs/.RoomMediaService
sleep 6
D="$(adb shell dumpsys SurfaceFlinger --display-id | awk 'NR==1{print $2}')"
adb exec-out screencap -d "$D" -p > /tmp/room-grid.png
ui | grep -Eo 'text="[^"]+"'   # tile titles, each followed by its subtitle
tap_text scratch                # a project tile title from that list
sleep 4
adb exec-out screencap -d "$D" -p > /tmp/room-tile.png
```

The `force-stop` makes the media center rebind, so a newly installed build
shows up. Stop the emulator with `adb emu kill`.

### Android Auto in the DHU (needs the owner once)

Google's Desktop Head Unit (`extras;google;auto` 2.0) renders the Android Auto
screen in a Mac window, fed by the Android Auto app's head unit server on a
phone or emulator. Every Google Play phone image tried (API 34, 35 and 36,
arm64) ships Android Auto only as a stub (`1.2.5xxxxx-stub`) whose settings
open the Play Store sign-in, so the full app needs a Google account. These steps
ran up to that point:

```sh
sdkmanager "extras;google;auto" "system-images;android-35;google_apis_playstore;arm64-v8a"
echo no | avdmanager create avd -n room_auto \
  -k "system-images;android-35;google_apis_playstore;arm64-v8a" -d pixel_7
emulator -avd room_auto -port 5554 -no-audio -no-boot-anim -no-snapshot-save &
export ANDROID_SERIAL=emulator-5554
adb wait-for-device
until [ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; do sleep 3; done
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb reverse tcp:4785 tcp:4785
URL="$(~/.cursor/tts/scripts/mobile_url.sh --local)"
adb shell am start -a android.intent.action.SEND -t text/plain \
  --es android.intent.extra.TEXT "'$URL'" -n com.dougiefresh49.roomofdevs/.SetupActivity
sleep 3
tap_text CONNECT
adb shell am start -n \
  com.google.android.projection.gearhead/com.google.android.apps.auto.components.app.stubapp.StubSettingsActivity
```

**Owner only:** on the Play Store screen the last command opens, sign in and
update Android Auto. Not yet done by anyone, so the rest is unverified: in
Android Auto settings tap Version about ten times, then in the overflow menu
choose Start head unit server, and in Developer settings turn on Unknown
sources. Then:

```sh
adb forward tcp:5277 tcp:5277
"$ANDROID_HOME/extras/google/auto/desktop-head-unit" --adb
```

Against the stub, the DHU prints `connected.` and then `Failed to read from
transport - disconnect. Exiting...`. Its console reads stdin; its help strings
list `screenshot <file>`, a touch `tap <x> <y>`, `day`, `night` and `quit`, none
of which could run here without a session. It has no flag to mute audio, so
media plays on the Mac's speakers.

## Playback contract

A tile with `state=hand_raised` starts one
`POST /action` with `{"type":"grant","sessionId":"...","output":"phone"}`.
Duplicate taps for that thread share the outstanding request. POST retries and
redirects are disabled. A failure becomes a player error; another explicit tap
is required. Player reopen, seek, or retry only reuses the original request's
result and cannot dispatch another grant.

The player buffers while the app checks snapshots from the connected SSE feed,
falling back to authenticated `GET /snapshot` when SSE is disconnected. Both use
the same `(epoch, rev)` gate. A fresh GET establishes the pre-tap baseline. It waits up to 25 seconds for a new,
non-ended phone frame for that session (excluding the pre-tap frame and acks),
then up to 120 seconds for synthesis to finish. It streams that exact file via
`GET /replay-audio/<file>` with Range support. This deliberately waits for the
final file, instead of using the phone SPA's progressive `/live-audio/` path.
The service sends `{"type":"phone_done","file":"..."}` once the matching
phone clip finishes. Every clip pauses at its own end (`pauseAtEndOfMediaItems`),
so finishing the picked message ends playback; the service acks from a player
message at each clip's end that carries the clip's own ID (so a Pause or Queue
pick in the clip's last instant can't drop it) and from the end pause or
`STATE_ENDED` as a fallback, never twice for one file.

Idle or working tiles without pending updates use `GET /replay-list`, filtered
by session ID and ordered newest first. No grant is sent. The selected clip
plays alone. Saved replays sit behind it in Queue, newest first, and play only
when picked there or reached with the track buttons; Play after a clip ends
starts that clip over. Unsynthesized messages are
never added to Queue. Empty history shows `Nothing to play yet`.

Dismiss sends `dismiss_queue` for the selected thread. Slower toggles local
ExoPlayer speed between 1.0 and 0.85. Next hand selects the oldest other raised
thread and uses the same single-dispatch path. No next hand is an unsuccessful
custom command, with no grant.

One SSE connection exists while a client is bound to the service. The feed
starts from `onConnect` (and any browse), not `onPostConnect`: Media3 never
calls `onPostConnect` for legacy `MediaBrowserCompat` clients, and Android Auto
is one, which is why tiles once froze until the phone was replugged. It stops in
`onUnbind`, when the last client unbinds (the car unplugged), because Media3
never prunes legacy browsers from `connectedControllers`. Reconnects use
bounded backoff.

The browse tree (`BrowseTree.kt`, pure and unit-tested) is root, then `room`
(a grid, one `project:<name>` tile per project with live sessions, subtitle
like `1 working · 2 done`, art from the project's most common character), then
each project's `thread:<sessionId>` rows as a list (title is the T3 thread
title, else `label || name`; second line is `Working`, `Done` in green or
`Error` in red when `failed` is set). Threads without a project group under
their character, else `Other`. Projects and rows order by most recent activity.
On every snapshot the service diffs the tree and calls `notifyChildrenChanged`
for each parent whose rows or summaries changed (a thread flipping working to
done notifies its project and the grid). The status colors are
`ForegroundColorSpan`s; AAOS's media center renders them, Android Auto
projection may show the plain word. Avatar paths match mobile,
`/avatars/tmnt/<lowercase-character>/idle.png`, with the same default-art
fallback. Cached PNGs are keyed per character (no status badges, so the host's
per-URI artwork cache never goes stale) and served through a read-only
`content://` provider. The app holds no credential, so none can reach the
media metadata or artwork URLs sent to Android Auto.

## Daemon and verification

The existing `/replay-list` endpoint already includes filenames and session IDs,
so no HTTP route was added. The only daemon change fills optional `AgentView.project`
from the registered session cwd basename. It reads the registry once per snapshot
build and launches no subprocess. Missing registry/cwd yields null.

The orchestrator must deploy the daemon change with the normal daemon restart.
This lane does not edit or deploy the installed runtime, per its brief. Older
daemons remain usable: the app falls back to the character subtitle.

Tests read the real protocol snapshot fixture and cover URL parsing, ordering,
status words, project grouping and the changed-parent diff, stale-frame gating,
duplicate taps, finalization waits, empty history, and POST failure/redirect
behavior using a local mock HTTP server. No development
test grants against the running daemon or calls Gemini/ElevenLabs.

**Known routing caveat:** every open mobile browser with output set to phone can
also pick up the car's grant. Before listening in the car, close those browser
tabs or set them to Mac output. The app does not change daemon routing.

**Unverified until the owner drives:** Android Auto discovery, grid and list
presentation (the host may ignore the content-style hints), the colored status
words, tiles refreshing in place after a thread finishes, content-provider
artwork, custom-button placement, Queue and steering-wheel controls,
car-speaker playback, and Maps split-screen behavior. Signing with the repository's private release key and
the GitHub workflow require a real CI run. No DHU, emulator, or paid synthesis
was used during implementation.

API references: [MediaLibraryService](https://developer.android.com/media/media3/session/serve-content)
and [background playback](https://developer.android.com/media/media3/session/background-playback).
