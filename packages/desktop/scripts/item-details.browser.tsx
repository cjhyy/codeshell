import React from "react";
import { createRoot } from "react-dom/client";
import type { Notice } from "@cjhyy/code-shell-session-client";
import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import { SessionMessages } from "../src/renderer/messages/session/SessionMessages";
import { fixture, project, user, type Opened } from "./session-items-fixture";

type Detail = "session-v2/items/read";
type Batch = { reply: SessionV3Result<"session-v2/sessions/subscribe">; notices: Notice[] };
type Capture = {
  initial: Opened;
  current: Opened;
  first: Batch;
  rejoin: Batch;
  steps: { watermark: number; delivered: Notice[] }[];
  recovery: SessionV3Result<"session-v2/sessions/changes">;
  details: { request: SessionV3Params<Detail>; reply: SessionV3Result<Detail> }[];
};
const root = createRoot(document.getElementById("mount")!);
let wire: Awaited<ReturnType<typeof fixture>>,
  capture: Capture,
  finished = false;
let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
export function pause() {
  gate = Promise.withResolvers<void>();
}
export function release() {
  gate?.resolve();
  gate = undefined;
}
export function reads() {
  return wire.calls
    .filter((c) => c.method === "session-v2/items/read")
    .map((c) => [c.params.itemIds[0], c.params.range.field, c.params.range.offset]);
}
function deliver(notices: Notice[], batch: Batch) {
  for (const event of notices) wire.receiver.notice({ ...event, epoch: batch.reply.epoch });
}
export async function select(id: string) {
  await wire.client.open(id);
  if (id === "history") {
    const batch = finished ? capture.rejoin : capture.first;
    deliver(batch.notices, batch);
  }
}
export async function mount(data: Capture) {
  capture = data;
  const other = project([user("另一会话")], "other").open;
  wire = await fixture([], {
    "session-v2/sessions/open": ({ sessionId }) =>
      sessionId === "other" ? other : finished ? data.current : data.initial,
    "session-v2/sessions/changes": () => data.recovery,
    "session-v2/sessions/subscribe": ({ sessionId, since }) =>
      sessionId === "other"
        ? { epoch: data.first.reply.epoch, watermark: since, subscriptionId: "other" }
        : (finished ? data.rejoin : data.first).reply,
    "session-v2/items/read": async (raw) => {
      const entry = data.details.find(
        ({ request: p }) =>
          p.hostId === raw.hostId &&
          p.sessionId === raw.sessionId &&
          p.turnId === raw.turnId &&
          p.itemIds[0] === raw.itemIds[0] &&
          p.range?.field === raw.range.field &&
          p.range?.path === raw.range.path &&
          p.range?.offset === raw.range.offset &&
          p.range?.length === raw.range.length,
      );
      if (!entry) throw Error("Unrecorded address");
      await gate?.promise;
      return entry.reply;
    },
  });
  root.render(<SessionMessages client={wire.client} />);
  await select("history");
}
export function advance(index: number) {
  const step = capture.steps[index]!;
  deliver(step.delivered, capture.first);
  const state = wire.client.current!.state;
  if (state.watermark !== step.watermark) throw Error("Host and client disagree on watermark");
  finished = index === capture.steps.length - 1;
  if (finished) {
    const ids = state.visibleItems.map((i) => JSON.stringify([i.turnId, i.parentItemId, i.itemId]));
    const expected = capture.current.turns.flatMap((t) => t.items ?? []);
    if (new Set(ids).size !== expected.length || ids.length !== expected.length)
      throw Error("Lost or duplicate item");
    for (const row of expected)
      if (
        !state.visibleItems.some(
          (i) =>
            i.turnId === row.turnId &&
            i.itemId === row.itemId &&
            i.updatedOrdinal === row.updatedOrdinal,
        )
      )
        throw Error("Wrong item revision");
  }
  return state.watermark;
}
