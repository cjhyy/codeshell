import React from "react";
import { createRoot } from "react-dom/client";
import { SessionMessages } from "../src/renderer/messages/session/SessionMessages";
import { fixture, project, user } from "./session-items-fixture";
import type { Notice } from "@cjhyy/code-shell-session-client";

const root = createRoot(document.getElementById("mount")!);
let wire: Awaited<ReturnType<typeof fixture>>,
  epoch: string,
  early: Notice[] = [];
import { desktopBrowserActions } from "../src/renderer/messages/session/browserActions";
import { I18nProvider } from "../src/renderer/i18n/I18nProvider";
import { saveUILanguage } from "../src/renderer/uiLanguage";
const peer = desktopBrowserActions("host");
const calls: string[][] = [];
const states = new Map<string, string>();
let hold = Promise.withResolvers<void>();
let paused = false;
let revoked = false;
export function log() {
  return calls;
}
export function pause() {
  paused = true;
  hold = Promise.withResolvers<void>();
}
export function release() {
  paused = false;
  hold.resolve();
}
export function revoke() {
  revoked = true;
}
export function language(lang: "zh" | "en") {
  saveUILanguage(lang);
}
export function drop() {
  wire.client.disconnect();
}
export function detach() {
  root.unmount();
  wire.client.dispose();
}
export async function publish(which: string) {
  const { watermark, delivered } = await rpc("publish", which);
  deliver(delivered);
  if (wire.client.current!.state.watermark !== watermark) throw Error("unsynchronized");
  return watermark;
}
function install() {
  const canvas = document.createElement("canvas");
  canvas.width = 300;
  canvas.height = 70;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#146968";
  ctx.fillRect(0, 0, 300, 70);
  ctx.fillStyle = "white";
  ctx.font = "20px sans-serif";
  ctx.fillText("Offline page", 24, 40);
  (window as any).codeshell = {
    async browserActivity(session: string, ids: string[]) {
      calls.push(["page", session, ...ids]);
      if (paused) await hold.promise;
      return { thumbnail: canvas.toDataURL("image/jpeg").split(",")[1] };
    },
    async browserTakeover(session: string, id: string, action: string) {
      const index = Number(id.slice(-2));
      calls.push([action, session, String(index)]);
      if (revoked) throw Error("revoked");
      if (index === 3) return null;
      if (action === "cancel" || action === "return")
        states.set(id, action === "cancel" ? "cancelled" : "returned");
      const reply = {
        id: index === 4 ? "wrong" : id,
        reason: "verification",
        state: states.get(id) ?? "waiting",
      };
      if (paused && (index === 5 || action !== "status")) await hold.promise;
      return reply;
    },
  };
}
const rpc = (method: string, params: unknown) => (globalThis as any).hostRead(method, params);
function deliver(events: Notice[]) {
  for (const event of events) wire.receiver.notice({ ...event, epoch });
}
export async function select(sessionId: string) {
  await wire.client.open(sessionId);
  if (sessionId === "history") deliver(early.splice(0));
}
export async function mount() {
  const other = project([user("另一会话")], "other").open;
  wire = await fixture([], {
    "session-v2/items/read": (p) => rpc("session-v2/items/read", p),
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
  });
  install();
  root.render(
    <I18nProvider>
      <SessionMessages client={wire.client} actions={{ browser: peer }} />
    </I18nProvider>,
  );
  await select("history");
}
