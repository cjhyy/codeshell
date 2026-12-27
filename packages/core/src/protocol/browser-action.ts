import { z } from "zod";
import type {
  BrowserBridge,
  BrowserCallLifetime,
  BrowserInspectOptions,
  BrowserWaitCondition,
} from "../tool-system/browser-bridge.js";

/** A schema entry for every key of T, so a key added to T does not compile until it is listed. */
type EveryField<T> = { [K in keyof T]-?: z.ZodType<T[K]> };

/**
 * A browser request on its way from the process that runs an agent to the one
 * that owns the browser. This schema types the sender and checks the receiver,
 * which forwards the checked object whole: there is no second field list that
 * could fall behind.
 */
const browserActionRequest = z.strictObject({
  action: z.enum([
    "snapshot",
    "click",
    "type",
    "navigate",
    "scroll",
    "readContent",
    "extractLinks",
    "waitForLoad",
    "hover",
    "selectOption",
    "upload",
    "download",
    "downloadStatus",
    "insertText",
    "respondToDialog",
    "pressKey",
    "fetchImages",
    "screenshot",
    "listTabs",
    "switchTab",
    "takeoverStatus",
    "requestTakeover",
    "resumeControl",
    "inspect",
  ]),
  /** Tool call shown next to the action. Display only, so an oversized id is dropped, not refused. */
  activityId: z.string().max(256).optional().catch(undefined),
  /** Epoch milliseconds after which nobody awaits the action, so it must not start or send input. */
  expiresAt: z.number().optional(),
  ref: z.string().optional(),
  text: z.string().optional(),
  url: z.string().optional(),
  show: z.enum(["hidden", "panel"]).optional(),
  dir: z.enum(["up", "down"]).optional(),
  amount: z.number().optional(),
  timeoutMs: z.number().optional(),
  condition: z
    .strictObject({
      selector: z.string().optional(),
      text: z.string().optional(),
      state: z.enum(["visible", "hidden"]).optional(),
    } satisfies EveryField<BrowserWaitCondition>)
    .optional(),
  /** readContent: opaque continuation from a previous read. */
  cursor: z.string().optional(),
  /** readContent: requested text chunk size (the driver clamps it). */
  maxChars: z.number().optional(),
  /** selectOption: option value or text to choose. */
  value: z.string().optional(),
  /** pressKey: key name or combination ("Enter", "Tab", "Control+a"). */
  key: z.string().optional(),
  /** fetchImages: image refs (img1/vid1…) to fetch pixels for. */
  refs: z.array(z.string()).optional(),
  tabId: z.string().optional(),
  /** respondToDialog: accept or dismiss. */
  accept: z.boolean().optional(),
  inspect: z
    .strictObject({
      mode: z.enum(["dom", "console", "network", "performance", "stop"]),
      selector: z.string().optional(),
      maxEntries: z.number().optional(),
    } satisfies EveryField<BrowserInspectOptions>)
    .optional(),
  downloadId: z.string().optional(),
  cancelDownload: z.boolean().optional(),
  takeoverId: z.string().optional(),
  reason: z.enum(["login", "verification", "user-request", "other"]).optional(),
  cancelTakeover: z.boolean().optional(),
});

export type BrowserActionRequest = z.infer<typeof browserActionRequest>;

/** Check a received request as a whole. `invalid` names the first field that does not fit. */
export function parseBrowserActionRequest(
  value: unknown,
):
  | { request: BrowserActionRequest; invalid?: undefined }
  | { request?: undefined; invalid: string } {
  const parsed = browserActionRequest.safeParse(value);
  if (parsed.success) return { request: parsed.data };
  const [issue] = parsed.error.issues;
  return { invalid: [issue?.path.join("."), issue?.message].filter(Boolean).join(": ") };
}

/** For an action whose tool call sets no limit of its own. */
const DEFAULT_ACTION_MS = 5 * 60_000;

/**
 * Encode the BrowserBridge contract over a host-owned, target-scoped transport.
 * When the signal aborts, `send` must tell the host that nobody awaits the action.
 */
export function browserActionBridge(
  send: <T>(request: BrowserActionRequest, signal?: AbortSignal) => Promise<T>,
  activityId?: string,
  options?: { schedulerOwnsHandoff: true },
  lifetime?: BrowserCallLifetime,
): BrowserBridge {
  /** For a handoff or download, which is followed after the tool call that started it. */
  const follow = <T>(request: BrowserActionRequest) =>
    send<T>(activityId ? { ...request, activityId } : request);
  const call = <T>(request: BrowserActionRequest) =>
    send<T>(
      {
        ...request,
        ...(activityId && { activityId }),
        expiresAt: lifetime?.deadline?.() ?? Date.now() + DEFAULT_ACTION_MS,
      },
      lifetime?.signal,
    );
  return {
    forActivity: (id, lifetime) => browserActionBridge(send, id, options, lifetime),
    requestHumanTakeover: (takeoverId, reason) =>
      call({ action: "requestTakeover", takeoverId, reason }),
    takeoverStatus: options?.schedulerOwnsHandoff
      ? undefined
      : (takeoverId, timeoutMs, cancelTakeover) =>
          follow({ action: "takeoverStatus", takeoverId, timeoutMs, cancelTakeover }),
    resumeControl: () => call({ action: "resumeControl" }),
    inspect: (inspect) => call({ action: "inspect", inspect }),
    snapshot: () => call({ action: "snapshot" }),
    click: (ref, downloadId) => call({ action: "click", ref, ...(downloadId && { downloadId }) }),
    type: (ref, text) => call({ action: "type", ref, text }),
    upload: (ref) => call({ action: "upload", ref }),
    download: (ref, downloadId) =>
      call({ action: "download", ref, ...(downloadId && { downloadId }) }),
    downloadStatus: (downloadId, timeoutMs, cancelDownload) =>
      follow({ action: "downloadStatus", downloadId, timeoutMs, cancelDownload }),
    insertText: (ref, text) => call({ action: "insertText", ref, text }),
    navigate: (url, options) => call({ action: "navigate", url, ...options }),
    scroll: (dir, amount) => call({ action: "scroll", dir, amount }),
    readContent: (options) => call({ action: "readContent", ...options }),
    extractLinks: () => call({ action: "extractLinks" }),
    waitForLoad: (timeoutMs, condition) => call({ action: "waitForLoad", timeoutMs, condition }),
    hover: (ref) => call({ action: "hover", ref }),
    selectOption: (ref, value) => call({ action: "selectOption", ref, value }),
    respondToDialog: (ref, accept, text) => call({ action: "respondToDialog", ref, accept, text }),
    pressKey: (key, ref) => call({ action: "pressKey", key, ref }),
    fetchImages: (refs) => call({ action: "fetchImages", refs }),
    screenshot: (ref) => call({ action: "screenshot", ref }),
    listTabs: () => call({ action: "listTabs" }),
    switchTab: (tabId) => call({ action: "switchTab", tabId }),
  };
}
