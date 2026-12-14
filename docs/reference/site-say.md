# Site read-aloud: POST /say

A local tool or page asks the room to read text aloud (#204). Each site gets one card in the phone's Active tab, marked SITE. Turn on Autoplay for that card and its new messages stream to the phone with no tap. With Autoplay off, the card raises its hand and you play the message from the card.

## Call it

```js
await fetch("http://127.0.0.1:4785/say", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ site: "Recipe Box", text: "Step 3: fold in the butter." }),
});
```

From another tailnet device, use the Mac's tailnet address (`mobile_url.sh` prints it) in place of `127.0.0.1`.

| field | | |
| --- | --- | --- |
| `text` | required | Up to 4,800 chars; longer gets 413. |
| `site` | optional | The card's name. Defaults to the page's Origin host (`localhost:5173`). Required when there is no Origin, for example from curl. |
| `title` | optional | Shown above the message in the chat view. |
| `rewrite` | optional | `true` runs the Gemini character rewrite. By default the text is read as written, cleaned for speech and cut at the fallback cap (about 1,200 chars). |

Replies: 202 `{ ok, sessionId, site, queued, live, muted }`, or 200 `{ deduped: true }` when the same site sent the same text in the last 60 s.

## Who may call it

- This Mac directly, over loopback (`127.0.0.1` or `localhost`), with no token. This works on `/say` only.
- A tailnet device signed in as the owner's Tailscale user, the same rule the phone uses.
- A browser page only from `localhost`, `127.0.0.1`, a tailnet IP, or a host under the tailnet's MagicDNS suffix. Any other Origin gets 403, including `null` (file:// pages and sandboxed frames). Serve a tool over http, even `python3 -m http.server`, rather than opening the file.

## Limits

Every accepted call bills one synthesis.

- 6 calls a minute per site, 20 a minute across all sites (429 past that).
- Body capped at 64 KiB.
- Muted cards queue without speaking.

A card stays while Autoplay is on or a message waits, and for 24 h after its last message.
