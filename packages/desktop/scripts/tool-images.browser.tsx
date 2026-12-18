import React from "react";
import { createRoot } from "react-dom/client";
import { SessionMessages } from "../src/renderer/messages/session/SessionMessages";
import { fixture, project, user } from "./session-items-fixture";
import type { Notice } from "@cjhyy/code-shell-session-client";

const root = createRoot(document.getElementById("mount")!);
let wire: Awaited<ReturnType<typeof fixture>>,
  epoch: string,
  early: Notice[] = [];
let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
const rpc = (method: string, params: unknown) => (globalThis as any).hostRead(method, params);
function deliver(events: Notice[]) {
  for (const event of events) wire.receiver.notice({ ...event, epoch });
}
export async function select(sessionId: string) {
  await wire.client.open(sessionId);
  if (sessionId === "history") deliver(early.splice(0));
}
export async function replace(id = "shot1") {
  const data = await rpc("takeover", { id });
  deliver(data.delivered);
  if (wire.client.current!.state.watermark !== data.watermark) throw Error("unsynchronized");
  return data;
}
let received = Promise.withResolvers<void>();
export function pendingPage() {
  return received.promise;
}
export function pause() {
  received = Promise.withResolvers<void>();
  gate = Promise.withResolvers<void>();
}
export function release() {
  gate?.resolve();
  gate = undefined;
}
export function detach() {
  root.unmount();
}
export async function mount() {
  const other = project([user("另一会话")], "other").open;
  wire = await fixture([], {
    "session-v2/sessions/open": (p) =>
      p.sessionId === "other" ? other : rpc("session-v2/sessions/open", p),
    "session-v2/sessions/changes": (p) =>
      p.sessionId === "other"
        ? { reset: false, turns: [], items: [], removed: [], next: other.watermark, more: false }
        : rpc("session-v2/sessions/changes", p),
    "session-v2/sessions/subscribe": async (p) => {
      if (p.sessionId === "other") return { epoch, subscriptionId: "other", watermark: p.since };
      const { reply, delivered } = await rpc("session-v2/sessions/subscribe", p);
      epoch = reply.epoch;
      early = delivered;
      return reply;
    },
    "session-v2/items/read": async (p) => {
      const wait = gate?.promise;
      const answer = await rpc("session-v2/items/read", p);
      if (wait && p.imagePage) received.resolve();
      await wait;
      return answer;
    },
  });
  root.render(<SessionMessages client={wire.client} />);
  await select("history");
}
let lastImage: string;
export function matchesLast(src: string) {
  return src === "data:image/png;base64," + lastImage;
}
export async function publish() {
  const image = (width: number, height: number, mime: string, label?: string) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    const bitmap = ctx.createImageData(width, height);
    let seed = 123;
    for (let i = 0; i < bitmap.data.length; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      bitmap.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
    }
    ctx.putImageData(bitmap, 0, 0);
    ctx.fillStyle = mime === "image/jpeg" ? "#2844ac" : "#006c6a";
    ctx.fillRect(0, 0, width, height / 4);
    ctx.font = "bold " + Math.floor(height / 6) + "px sans-serif";
    ctx.fillStyle = "white";
    ctx.fillText(label ?? (mime === "image/jpeg" ? "1   JPEG" : "2   PNG"), width / 12, height / 5);
    return canvas.toDataURL(mime).split(",")[1];
  };
  const many = Array.from({ length: 25 }, (_, i) => image(110 + i, 72, "image/png", String(i + 1)));
  lastImage = many[24]!;
  const data = await rpc("seed", {
    pair: [image(85, 60, "image/jpeg"), image(340, 230, "image/png")],
    many,
  });
  deliver(data.delivered);
  if (wire.client.current!.state.watermark !== data.watermark) throw Error("unsynchronized");
  return data;
}
