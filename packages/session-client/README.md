# Session v3 client

`@cjhyy/code-shell-session-client` is a private, ESM-only workspace. Build Core declarations and this package with `bun run build`. Only the public Session protocol types cross the package boundary. There is no persistent storage.

```ts
import { SessionClient } from "@cjhyy/code-shell-session-client";

const client = new SessionClient({ profile: "mobile", clock });
const stop = client.observe(render);
await client.connect(physicalTransport, accessDomain);
const directory = await client.directory([projectId]);
const view = await client.open(sessionId);
view.setAnchor({ turnId });
const page = await view.expand(turnId);
if (page.nextCursor) await view.listItems({ turnId, cursor: page.nextCursor });
const { part, next } = await view.readRange(turnId, itemId, {
  field: "result",
  offset: 0,
  length: 262144,
});
stop();
client.dispose();
```

Supply a clock whose `schedule(ms, callback)` returns a cancellation function. Supply one `SessionTransport` per physical port or socket. Its typed `request` returns the validated RPC result or rejects with a numeric `code`. Its `listen` binds before initialize, returns a detach function and routes lifecycle events, v3 notifications, access revocation and stream resync. Forward an envelope epoch when available. The adapter owns transport acknowledgements. Reconnect with a new transport and the same access domain only for unchanged credentials, principal and workspace grants. Call `unbind` when that authority ends.

Read `current.state` immediately after starting `open` for cached data and loading state. Treat snapshots as immutable. One foreground selection switches with `open`. Use `watch` for additional open sessions and `close(id)` to release them. Await requests and handle failures, including retired reads after a switch. Render from normalized state, retaining `turnId` and `parentItemId`. Use the returned list cursors unchanged. Use `state.hasOlder` and `state.hasNewer` to check the two edges. Call `view.older()` or `view.newer()` after setting the visible anchor. The client handles inclusive reverse cursors and any overlap with retained rows. A real end returns an empty page without a request. `evicted` records past memory pressure and does not indicate a direction. Pass the returned range `next` unchanged until absent. Only `view.action(currentItem)` yields a current waiter. Recheck at interaction time.

Desktop and Hub request 10 full turns. Mobile starts with 20 summaries. Use `state.visibleItems` for the current expansion and `state.items` for normalized data. Inspect the actual `itemsView` of each turn. Call `listItems` to fill a downgraded page and `readItems` for details. Expansion is local to the open view. Recovery uses the protocol's unfiltered changes. Without push, foreground views poll changes every 1.5 seconds and request one unloaded turn via open to check waiters.

The in-memory cache keeps up to eight sessions including open views. Active watches stay pinned until closed. The default per-session history budget is 80 turns and 4 MiB of serialized rows. Set `historyTurns` and `historyBytes` to tune these soft limits. Only a contiguous window is kept. Under a small byte limit the client can drop bodies and mark the turn `notLoaded`. A pinned anchor and its adjacent row, or a single large item, may exceed these soft limits. For a direct seek to a disjoint window with `listTurns`, clear the prior anchor via `setAnchor()` first.

A directory with multiple projects uses one global subscription. Use `rows(projectId)`, `more` and `next` on the handle. Close it when finished. Project list versions, row receipts, and global push sequences are independent. Conflicting global updates buffered during a list may cause one extra read of that project page. Directory removal invalidates the current view and cached state. Call `open` again to establish visibility. Explicit access revocation blocks reuse in that access domain. A denied project is removed from the handle while other projects continue.

A settings receipt confirms only `settings` and `effective`. A full row can still advance other fields at an earlier project version. The API returns the original Host receipt even on an idempotent replay. Read current values from the view. When an opening session races a conflicting row, or a write conflicts with a snapshot outside the directory, the client can verify that session with one `notLoaded` turn. This check never advances the history watermark or replaces the original waiters. A transient failure of the check prevents reuse of that snapshot until refreshed.

Settings, metadata and input methods take the protocol payload including Host and operation identity. Keep the same input and identifiers on an explicit retry. The client checks uncertain receipts before submitting again. Render `state.optimistic` alongside real items. No automatic retry submits user input.

Run package tests with `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/session-client/src`. On macOS, after building, run `node scripts/replay-session-client.mjs <installed-RN-project> <Hermes-SDK> <ignored-output-directory>`. The SDK directory contains `include/{jsi,hermes}` and `hermesvm.framework`. Use matching React Native, Expo Metro and hermesc versions from the mobile lock and select installed Chromium via `PLAYWRIGHT_BROWSERS_PATH` or `CHROME_PATH`. The runner uses the same captured §9.1 data and checks in Chromium and Metro's iOS bundle on a native Hermes JSI runtime. The clock and transport are simulated. No app or device is launched.

## Local terminal and CLI rooms

A terminal connects to the in-process Host with `connectLocalSession(host.port)`. Calling `submitInput(input)` returns two promises. `acceptance` reports the matching engine acknowledgement, an explicit rejection before handoff, or an unknown outcome. Await `completion` for the final response, including errors. `run` is a shortcut for callers that need only completion. Closing the client does not retry a pending command. Shut down the local Host when the terminal exits.

Use one `SessionRooms` instance per mobile socket. Inject `sessionRoomWire` from Core and call `connect` with the negotiated room capability after authentication. Keep room queue controls tied to the displayed epoch and revision. `RoomRecovery` accepts a scheduler that returns a cancellation function. Reconnect it with the new socket generation and close it on disconnect. A failed writer check never submits input or changes who owns the room.
