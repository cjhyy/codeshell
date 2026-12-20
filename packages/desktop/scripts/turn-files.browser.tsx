import React from "react";
import { createRoot } from "react-dom/client";
import type { Notice } from "@cjhyy/code-shell-session-client";
import type {
  SessionV3Result,
  SessionV3Params,
  SessionItemOf,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionMessages } from "../src/renderer/messages/session/SessionMessages";
import { fixture, project, user, type Opened } from "./session-items-fixture";

type Detail = "session-v2/items/read";
type Capture = {
  initial: Opened;
  current: Opened;
  recovery: SessionV3Result<"session-v2/sessions/changes">;
  rejoin: SessionV3Result<"session-v2/sessions/subscribe">;
  joined: Notice[];
  reply: SessionV3Result<"session-v2/sessions/subscribe">;
  steps: {
    row: SessionItemOf<"fileChange">;
    delivered: Notice[];
    watermark: number;
    details: { request: SessionV3Params<Detail>; reply: SessionV3Result<Detail> }[];
  }[];
};
const root = createRoot(document.getElementById("mount")!);
let wire: Awaited<ReturnType<typeof fixture>>,
  capture: Capture,
  index = 0;
let hold: ReturnType<typeof Promise.withResolvers<void>> | undefined;
export function pause() {
  hold = Promise.withResolvers<void>();
}
export function resume() {
  hold?.resolve();
  hold = undefined;
}
export function reads() {
  return wire.calls.filter((c) => c.method === "session-v2/items/read").length;
}
export async function select(id: string) {
  await wire.client.open(id);
  if (id === "files" && index === 2)
    for (const notice of capture.joined)
      wire.receiver.notice({ ...notice, epoch: capture.rejoin.epoch });
}
export async function mount(data: Capture) {
  capture = data;
  const other = project([user("另一会话")], "other").open;
  wire = await fixture([], {
    "session-v2/sessions/open": ({ sessionId }) =>
      sessionId === "other" ? other : index === 2 ? data.current : data.initial,
    "session-v2/sessions/changes": () => data.recovery,
    "session-v2/sessions/subscribe": ({ sessionId, since }) =>
      sessionId === "other"
        ? { epoch: data.reply.epoch, watermark: since, subscriptionId: "other" }
        : index === 2
          ? data.rejoin
          : data.reply,
    "session-v2/items/read": async (raw) => {
      const details = data.steps[index]!.details;
      const entry = details.find(
        (d) =>
          d.request.sessionId === raw.sessionId &&
          d.request.hostId === raw.hostId &&
          d.request.turnId === raw.turnId &&
          d.request.itemIds[0] === raw.itemIds[0] &&
          JSON.stringify(d.request.range) === JSON.stringify(raw.range) &&
          JSON.stringify(d.request.filePage) === JSON.stringify(raw.filePage),
      );
      if (!entry) throw Error("Unexpected detail request");
      await hold?.promise;
      return entry.reply;
    },
  });
  root.render(<SessionMessages client={wire.client} />);
  await select("files");
  return advance(0);
}
export function advance(step: number) {
  index = step;
  const { row, delivered, watermark } = capture.steps[step]!;
  for (const event of delivered)
    wire.receiver.notice({ ...event, epoch: (step === 3 ? capture.rejoin : capture.reply).epoch });
  const state = wire.client.current!.state;
  const shown = state.visibleItems.find(
    (item) =>
      item.type === "fileChange" && item.turnId === row.turnId && item.itemId === row.itemId,
  );
  if (state.watermark !== watermark || JSON.stringify(shown) !== JSON.stringify(row))
    throw Error(
      "Live view diverged from Host open " +
        JSON.stringify([
          step,
          state.watermark,
          watermark,
          shown?.updatedOrdinal,
          row.updatedOrdinal,
          wire.calls.map((c) => c.method),
        ]),
    );
  return [state.watermark, row.capturedAt, row.updatedOrdinal];
}
