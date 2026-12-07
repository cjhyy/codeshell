import type { BrowserSnapshot } from "@cjhyy/code-shell-core";
import type { WebContents } from "electron";
import { guestRecordForId } from "../browser-driver/active-guest.js";
import { builtInTabClaimBackend } from "./built-in-handoff.js";
import type { BrowserRuntimeLike } from "./runtime.js";
import type { TakeoverTarget } from "./takeover.js";

export function captureTakeoverTarget(
  contents: WebContents,
  show: TakeoverTarget["show"],
  resume: TakeoverTarget["resume"],
  dispose: TakeoverTarget["dispose"],
): TakeoverTarget {
  return {
    title: contents.getTitle(),
    url: contents.getURL(),
    show,
    resume,
    dispose,
    preview: async () => {
      const image = await contents.capturePage();
      if (image.isEmpty()) return;
      const size = image.getSize();
      const scale = Math.min(1, 320 / size.width, 200 / size.height);
      return image
        .resize({
          width: Math.max(1, Math.round(size.width * scale)),
          height: Math.max(1, Math.round(size.height * scale)),
        })
        .toJPEG(55)
        .toString("base64");
    },
    closed: (listener) => {
      if (contents.isDestroyed()) {
        listener();
        return () => {};
      }
      contents.once("destroyed", listener);
      contents.once("render-process-gone", listener);
      return () => {
        contents.removeListener("destroyed", listener);
        contents.removeListener("render-process-gone", listener);
      };
    },
  };
}

export async function openTakeoverTarget(
  sessionId: string,
  ownerId: string,
  runtime: BrowserRuntimeLike,
  child: boolean,
  signal: AbortSignal,
): Promise<TakeoverTarget> {
  signal.throwIfAborted();
  const claim = !child && builtInTabClaimBackend.status(sessionId);
  if (claim && claim.granted && claim.guestId !== undefined) {
    const record = guestRecordForId(claim.guestId);
    if (!record) throw new Error("The selected browser tab closed.");
    const dispatch = async (action: "requestTakeover" | "resumeControl" | "snapshot") => {
      signal.throwIfAborted();
      if (builtInTabClaimBackend.status(sessionId).guestId !== record.guestId)
        throw new Error("The selected browser tab changed.");
      const raw = await builtInTabClaimBackend.dispatch(sessionId, { action });
      if (!raw) throw new Error("The selected browser tab closed.");
      const value = JSON.parse(raw);
      if (value.ok === false || (action === "snapshot" && !Array.isArray(value.elements)))
        throw new Error(value.detail ?? "The selected browser tab is unavailable.");
      return value;
    };
    await dispatch("requestTakeover");
    const show = async () => {
      const { BrowserWindow } = await import("electron");
      const parent = record.guest.hostWebContents;
      const win = parent && BrowserWindow.fromWebContents(parent);
      if (!win || win.isDestroyed()) throw new Error("The window containing the tab closed.");
      win.show();
      win.focus();
      parent.send("browser:reveal-guest", {
        sessionId,
        bucket: record.bucket,
        guestId: record.guestId,
      });
    };
    const resume = async () => {
      await dispatch("resumeControl");
      return (await dispatch("snapshot")) as BrowserSnapshot;
    };
    const target = captureTakeoverTarget(record.guest, show, resume, () => {});
    const closed = target.closed;
    // Selecting another tab or stopping the selection ends the handoff like closing the tab.
    target.closed = (listener) => {
      const stopTab = closed(listener);
      const stopSelection = builtInTabClaimBackend.onSelectionEnded(
        sessionId,
        record.guestId,
        listener,
      );
      return () => {
        stopTab();
        stopSelection();
      };
    };
    return target;
  }
  // Never fall through from a revoked panel selection to a new background window.
  if (!child && builtInTabClaimBackend.selectionEnded(sessionId))
    throw new Error("The selected browser tab is no longer available.");
  const lease = await runtime.acquire({
    ownerId,
    profileId: sessionId,
    visibility: "full",
    title: "CodeShell Browser Runtime — 需要你接管",
  });
  try {
    signal.throwIfAborted();
    await lease.show();
    signal.throwIfAborted();
    const target = lease.takeoverContents?.();
    if (!target || target.isDestroyed()) throw new Error("The browser window closed.");
    return captureTakeoverTarget(
      target,
      async () => {
        const { BrowserWindow } = await import("electron");
        const win = BrowserWindow.fromWebContents(target);
        if (!win || win.isDestroyed()) throw new Error("The browser window closed.");
        win.show();
        win.focus();
      },
      async () => {
        signal.throwIfAborted();
        const result = await lease.bridge.resumeControl?.();
        if (!result?.ok) throw new Error(result?.detail ?? "Could not return the browser.");
        return lease.bridge.snapshot();
      },
      () => lease.release(),
    );
  } catch (error) {
    lease.release();
    throw error;
  }
}
