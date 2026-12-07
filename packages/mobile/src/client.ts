/**
 * The one RoomClient for the mobile SPA. Module singleton so components
 * share it without prop-drilling; main.tsx wires subscriptions and calls
 * start() LAST (events are not replayed — every subscription must exist
 * before the EventSource opens).
 */
import type { Command, CommandResult } from "@room/protocol";
import { RoomClient, SseTransport } from "@room/room-client";

export const client = new RoomClient(new SseTransport(), {
  source: "mobile",
});

/**
 * Bounded settlement for a request whose UI must settle (bug 6): the
 * room-client transport already times out at 10s, but we race an 11s upper
 * bound so the caller is GUARANTEED to settle even if the transport somehow
 * doesn't reject (e.g. a wedged daemon that accepts the socket but never
 * responds). The transport's own 10s TransportError normally wins first.
 */
const REQUEST_TIMEOUT_MS = 11_000;

export function requestWithTimeout(cmd: Command): Promise<CommandResult> {
  return Promise.race([
    client.request(cmd),
    new Promise<CommandResult>((_, reject) =>
      setTimeout(() => reject(new Error("request-timeout")), REQUEST_TIMEOUT_MS),
    ),
  ]);
}
