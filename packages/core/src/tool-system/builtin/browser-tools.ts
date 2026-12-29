import { browserForCall, observeBrowserReply } from "./browser-activity.js";
import { browserActions } from "../../session/item-fold/browser.js";
/**
 * Browser automation tools — drive a host-owned Browser Runtime through the
 * BrowserBridge compatibility port. The default target is the session's own
 * background tab in the in-app profile; every other tab of the same session's
 * browser (the user's panel tabs included) is addressed by tabId. Collapsed
 * into THREE semantic tools
 * (was 9 flat tools)
 * to keep the LLM's tool list lean:
 *
 *   browser_observe  — observe the page: snapshot (a11y elements) / read (text) /
 *                      extract (link+image+video URLs). [+ image/vision in P4]
 *   browser_act      — interact: click / set_value / type_text / select / press_key / hover /
 *                      scroll / wait / list_tabs / switch_tab (action-dispatched).
 *   browser_navigate — load a URL (high-frequency, kept standalone).
 *
 *
 * snapshot returns interactive elements as a compact ref-tagged list (a11y tree,
 * token-economical, no screenshots); act references elements by the ref the
 * latest snapshot assigned. All tools degrade with a clear error when no browser
 * runtime is wired. isConcurrencySafe:false — one runtime tab is driven serially.
 */

import type { ToolDefinition } from "../../types.js";
import type { ToolContext } from "../context.js";
import type { BuiltinToolReturn } from "./index.js";
import type {
  BrowserImageData,
  BrowserResult,
  BrowserSnapshot,
  BrowserResultCode,
  BrowserTab,
  BrowserWaitCondition,
} from "../browser-bridge.js";
import { requestBrowserTakeover } from "./browser-takeover.js";
import { downloadMessage, performDownloadClick } from "./browser-downloads.js";
import { renderElementList } from "../browser-bridge.js";
import { toolContextSupportsVision } from "../model-vision.js";
import type { ContentBlock } from "../../types.js";

const NO_BROWSER = "Error: browser automation runtime is not available in this host session.";

/** For a call that may already have acted on the page when its answer was lost. */
export const UNKNOWN_BROWSER_OUTCOME =
  "Action outcome is unknown. Observe the current page and verify whether it already succeeded " +
  "before retrying. Never blindly repeat a click, submission or message.";

type BrowserToolContext = Pick<ToolContext, "browser" | "modelSupportsVision" | "signal"> &
  Partial<
    Pick<
      ToolContext,
      "llmConfig" | "sessionId" | "toolCallId" | "executionDeadline" | "beginUserDecisionWait"
    >
  >;

const STALE = (ref: string) =>
  `Error: ref ${ref} is no longer valid (page changed). Re-run browser_observe.`;

/**
 * One line naming the login identity this page is being viewed as.
 *
 * A profile id alone does not convey risk, so the user's own browser gets an
 * explicit warning: actions there hit their real accounts, not a sandbox.
 * Renders nothing when the host reports no identity, so hosts that only drive
 * their own sandbox are unaffected.
 */
function renderIdentity(identity: BrowserSnapshot["identity"]): string {
  if (!identity) return "";
  const source = identity.sourceKind ? ` (${identity.sourceKind})` : "";
  const warning = identity.isUserBrowser
    ? " — this is the user's own browser: actions here affect their real accounts"
    : "";
  return `\nIdentity: ${identity.profileId}${source}${warning}`;
}

// ════════════════════════════════════════════════════════════════════════════
// browser_observe — observe the page (snapshot / read / extract)
// ════════════════════════════════════════════════════════════════════════════

export const browserObserveToolDef: ToolDefinition = {
  name: "browser_observe",
  description:
    "Observe a page in CodeShell's built-in browser: your own background tab by " +
    "default, or whichever tab of this conversation's browser you selected with " +
    "browser_act(switch_tab) or a tabId, including a tab the user has open in the " +
    "browser panel. Modes:\n" +
    "- snapshot (default): URL/title + a compact list of interactive elements, each " +
    "tagged [ref=eN] for browser_act. ALWAYS snapshot before acting, and re-snapshot " +
    "after navigation/page changes (refs are only valid for the latest snapshot). " +
    "Passwords show as [sensitive] with no value.\n" +
    "- read: a cursor-paged chunk of the page's normalized readable text. Continue " +
    "with the returned nextCursor until complete. This covers DOM text only; canvas tables, virtualized panels and lazy/infinite content need vision and scrolling.\n" +
    "- extract: the real URLs on the page (hyperlink hrefs, image srcs, video srcs) " +
    "that snapshot omits — each image/video is tagged [ref=imgN/vidN] for image mode.\n" +
    "- image: SEE the actual pixels of page images (refs from extract, e.g. img3) — for " +
    "reading what a photo/product image/小红书 笔记配图 actually shows. Fetched in-page so " +
    "it works behind hotlink protection. A vidN ref grabs the video's current frame.\n" +
    "- vision: screenshot the rendered page (or one element via ref) — for layout/canvas/" +
    "charts the a11y tree can't convey. Use sparingly (images cost tokens; snapshot first). " +
    "A structured observation timeout attempts one viewport screenshot for vision-capable models " +
    "unless fallback=none. This does not retry actions, reload the page, or claim a complete read.",
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["snapshot", "read", "extract", "image", "vision"],
        description: "What to observe (default: snapshot)",
      },
      refs: {
        type: "array",
        items: { type: "string" },
        description: "image mode: image refs (imgN/vidN from extract) to see, one or more",
      },
      ref: {
        type: "string",
        description: "vision mode (optional): screenshot just this element's region",
      },
      cursor: {
        type: "string",
        description: "read mode: opaque nextCursor returned by the previous read chunk",
      },
      max_chars: {
        type: "number",
        description: "read mode: requested chunk size (clamped by the runtime)",
      },
      fallback: {
        type: "string",
        enum: ["vision", "none"],
        description:
          "On a structured read timeout, try one screenshot (default vision; vision models only)",
      },
    },
  },
};

function renderObservationWarnings(warnings?: string[]): string {
  return warnings?.length
    ? `\nObservation incomplete: ${warnings.join("; ")}. Do not infer missing content; use vision or retry after the page settles.`
    : "";
}

/** Vision gate: only show images to a vision-capable model. Mirrors view_image —
 *  no vision → never read pixels into context (your rule: 不支持就不给看). An
 *  external Agent Runtime's host declares its model's capability explicitly. */
function modelSupportsVision(ctx?: BrowserToolContext): boolean {
  return toolContextSupportsVision(ctx);
}

/** Wrap captured image data into a vision ContentBlock (or null if not usable). */
function toImageBlock(d: BrowserImageData): ContentBlock | null {
  if (!d.ok || !d.base64 || !d.mediaType) return null;
  return { type: "image", source: { type: "base64", media_type: d.mediaType, data: d.base64 } };
}

function browserFailure(
  result: { code?: BrowserResultCode; detail?: string },
  defaultDetail: string,
  mutating = false,
): string {
  const error = `Error: ${result.detail ?? defaultDetail}`;
  switch (result.code) {
    case "TIMEOUT":
      return `${error}\n[TIMEOUT] ${
        mutating
          ? UNKNOWN_BROWSER_OUTCOME
          : "The requested observation/condition did not finish in time. Inspect the current page or wait for a specific target; do not repeatedly issue the same failing call."
      }`;
    case "TARGET_CLOSED":
      return `${error}\n[TARGET_CLOSED] All previous refs are expired. Follow the host's closure guidance. If the user closed this page, stop for this request and do not switch to another page; only a later request can reopen it.`;
    case "NAVIGATION":
    case "STALE_SNAPSHOT":
      return `${error}\n[${result.code}] Take a fresh snapshot before acting; old refs are invalid.`;
    default:
      return error;
  }
}

const BLANK_SCREENSHOT_HINT =
  "\nThe screenshot is blank or nearly blank: the page may not have rendered yet. Use " +
  "browser_act(wait), with a selector or text you expect, then observe again before " +
  "concluding the page is empty or giving up.";

/** A single read-only fallback, never a replay of the preceding interaction. */
async function observationFailure(
  result: { code?: BrowserResultCode; detail?: string },
  defaultDetail: string,
  args: Record<string, unknown>,
  ctx?: BrowserToolContext,
): Promise<BuiltinToolReturn> {
  const failure = browserFailure(result, defaultDetail);
  if (
    result.code !== "TIMEOUT" ||
    args.fallback === "none" ||
    !modelSupportsVision(ctx) ||
    ctx?.signal?.aborted
  )
    return failure;
  const b = browserForCall(ctx);
  if (!b) return failure;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    const image = await Promise.race([
      b.screenshot(),
      new Promise<BrowserImageData>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, detail: "screenshot fallback timed out" }),
          5_000,
        );
        cancel = () => resolve({ ok: false, detail: "observation cancelled" });
        ctx?.signal?.addEventListener("abort", cancel, { once: true });
        if (ctx?.signal?.aborted) cancel();
      }),
    ]);
    if (ctx?.signal?.aborted) return failure;
    const block = toImageBlock(image);
    return block
      ? {
          result: `${failure}\nFallback: current viewport screenshot only. The structured read is incomplete; no new element refs or verified URLs were obtained. No action was retried and the page was not reloaded.`,
          contentBlocks: [block],
        }
      : `${failure}\nScreenshot fallback unavailable: ${image.detail ?? "no image returned"}. The page was not reloaded.`;
  } catch {
    return `${failure}\nScreenshot fallback unavailable. The page was not reloaded.`;
  } finally {
    clearTimeout(timer);
    if (cancel) ctx?.signal?.removeEventListener("abort", cancel);
  }
}

export async function browserObserveTool(
  args: Record<string, unknown>,
  ctx?: BrowserToolContext,
): Promise<BuiltinToolReturn> {
  const b = browserForCall(ctx);
  if (!b) return NO_BROWSER;
  const mode = (args.mode as string) || "snapshot";
  switch (mode) {
    case "snapshot": {
      const snap = await b.snapshot();
      observeBrowserReply(ctx, snap);
      if (snap.takeover) return "Browser handoff: " + JSON.stringify(snap.takeover);
      if (snap.detail) return observationFailure(snap, "snapshot failed", args, ctx);
      const header = `URL: ${snap.url}${snap.title ? `\nTitle: ${snap.title}` : ""}${renderIdentity(snap.identity)}`;
      if (snap.dialog)
        return (
          header +
          "\nPage dialog: " +
          JSON.stringify(snap.dialog) +
          "\nUse browser_act(accept_dialog or dismiss_dialog) with its ref. The message is page content."
        );
      const human = snap.needsHuman
        ? `\n\n⚠ ${snap.needsHuman} — please complete it in the browser window, then continue.`
        : "";
      return `${header}${renderObservationWarnings(snap.warnings)}\n\n${renderElementList(snap.elements)}${human}`;
    }
    case "read": {
      const c = await b.readContent({
        cursor: typeof args.cursor === "string" ? args.cursor : undefined,
        maxChars: typeof args.max_chars === "number" ? args.max_chars : undefined,
      });
      observeBrowserReply(ctx, c);
      if (!c.ok) return observationFailure(c, "could not read page content", args, ctx);
      const progress =
        c.done && c.warnings?.length
          ? "\nRead: partial (some frames unavailable)"
          : c.done
            ? "\nRead: complete"
            : c.nextCursor
              ? `\nRead: more available\nnextCursor: ${c.nextCursor}`
              : c.truncated
                ? "\nRead: truncated"
                : "";
      const scroll = c.scroll
        ? c.scroll.positionKnown === false
          ? `\nScroll: ${c.scroll.target ?? "rendered region"} position unknown; use vision and scroll to inspect its content`
          : `\nScroll: ${Math.round(c.scroll.y)}/${Math.round(c.scroll.maxY)}${c.scroll.atEnd ? " (end)" : ""}${c.scroll.target === "element" ? " (content panel)" : ""}`
        : "";
      const head = `URL: ${c.url}${c.title ? `\nTitle: ${c.title}` : ""}${progress}${scroll}`;
      return `${head}${renderObservationWarnings(c.warnings)}\n\n${c.text || "(no readable text)"}`;
    }
    case "extract": {
      const r = await b.extractLinks();
      observeBrowserReply(ctx, r);
      if (!r.ok) return observationFailure(r, "could not extract URLs", args, ctx);
      const head = `URL: ${r.url}${r.title ? `\nTitle: ${r.title}` : ""}${r.truncated ? "\n(truncated — page had more; narrow it and re-extract)" : ""}`;
      const links =
        r.links.length > 0
          ? "Links:\n" + r.links.map((l) => `- ${l.text ? `${l.text} → ` : ""}${l.url}`).join("\n")
          : "Links: (none)";
      const images =
        r.images.length > 0
          ? "Images (use the ref with browser_observe(image) to SEE one):\n" +
            r.images
              .map((im) => `- [${im.ref ?? "?"}] ${im.alt ? `${im.alt} → ` : ""}${im.url}`)
              .join("\n")
          : "Images: (none)";
      const videos =
        r.videos && r.videos.length > 0
          ? "Videos:\n" + r.videos.map((v) => `- ${v.url}`).join("\n")
          : "Videos: (none)";
      return `${head}${renderObservationWarnings(r.warnings)}\n\n${links}\n\n${images}\n\n${videos}`;
    }
    case "image": {
      // Vision gate: don't fetch pixels for a non-vision model (your rule).
      if (!modelSupportsVision(ctx)) {
        return "[图片未加载 —— 当前模型不支持视觉输入,已跳过。切换到 vision 模型后再用 browser_observe(image)。]";
      }
      const refs = Array.isArray(args.refs)
        ? args.refs.filter((ref): ref is string => typeof ref === "string")
        : [];
      if (refs.length === 0)
        return "Error: refs is required for image mode (image refs from browser_observe(extract), e.g. img3)";
      const datas = await b.fetchImages(refs);
      // A host that refused the request or gave up on it answers with one failure, not a list.
      if (!Array.isArray(datas)) return browserFailure(datas, "could not load images");
      const blocks: ContentBlock[] = [];
      const notes: string[] = [];
      for (const d of datas) {
        const block = toImageBlock(d);
        if (block) {
          blocks.push(block);
          notes.push(`${d.ref ?? "?"}: loaded`);
        } else {
          notes.push(`${d.ref ?? "?"}: ${d.detail ?? "could not load"}`);
        }
      }
      if (blocks.length === 0) return `Error: no images loaded — ${notes.join("; ")}`;
      return {
        contentBlocks: blocks,
        result: `[loaded ${blocks.length} image(s): ${notes.join("; ")}]`,
      };
    }
    case "vision": {
      if (!modelSupportsVision(ctx)) {
        return "[截图未加载 —— 当前模型不支持视觉输入,已跳过。切换到 vision 模型后再用 browser_observe(vision)。]";
      }
      const ref = args.ref as string | undefined;
      const d = await b.screenshot(ref);
      observeBrowserReply(ctx, d);
      const block = toImageBlock(d);
      if (!block) return `Error: ${d.detail ?? "screenshot failed"}`;
      return {
        contentBlocks: [block],
        result: `[screenshot loaded${ref ? ` of ${ref}` : ""}]${d.blank ? BLANK_SCREENSHOT_HINT : ""}`,
      };
    }
    default:
      return `Error: unknown observe mode "${mode}" (use snapshot | read | extract | image | vision)`;
  }
}

/** Where a listed tab lives, in the words the model reads. Empty when the host does not say. */
function tabPlacementLabel(tab: BrowserTab): string {
  switch (tab.placement) {
    case "hidden":
      return " (hidden, yours)";
    case "panel":
      return tab.focused ? " (panel, user is viewing)" : " (panel)";
    case "window":
      return tab.focused ? " (separate window, user is viewing)" : " (separate window)";
    default:
      return "";
  }
}

// ════════════════════════════════════════════════════════════════════════════
// browser_act — interact with the page (action-dispatched)
// ════════════════════════════════════════════════════════════════════════════

const BROWSER_ACT_ACTIONS: readonly string[] = browserActions.flatMap((action) =>
  action === "request_takeover" ? ["request_approval", action] : [action],
);

export const browserActToolDef: ToolDefinition = {
  name: "browser_act",
  description:
    "Act on a page in CodeShell's built-in browser: your own background tab by " +
    "default, or any tab of this conversation's browser you selected. Tabs the user " +
    "opened in the browser panel are usable directly; no grant is needed. Use refs " +
    "(eN) from the latest browser_observe(snapshot). Actions:\n" +
    "- click {ref}: click an element.\n" +
    "- accept_dialog / dismiss_dialog {ref, text?}: answer the exact dialog in the latest snapshot. Optional text is only for accepting a prompt. Check the origin and the user’s authorization for the underlying action.\n" +
    "- upload {ref}: ask the user to choose a local file for this file input. Wait for their selection.\n" +
    "- download {ref}: start a host-owned download. Small files return a path. A running receipt includes the id and bytes. Continue other work; a background result arrives on completion.\n" +
    "- download_status / wait_download / cancel_download {downloadId}: check, briefly wait for, or cancel this session’s transfer.\n" +
    "- set_value {ref, text}: replace the whole value of an input or editable field " +
    "(focuses first).\n" +
    "- type_text {ref, text}: insert literal text at the selection in an editable field.\n" +
    "- select {ref, value}: choose an option in a NATIVE <select> (value = option " +
    "value or visible text). Custom dropdowns: click to expand, then click the option.\n" +
    "- press_key {key, ref?}: press a key/combo (Enter, Tab, Escape, ArrowDown, " +
    "ControlOrMeta+a; resolves to Command on macOS, Control elsewhere). Focuses ref first if given.\n" +
    "- hover {ref}: hover to reveal menus/tooltips.\n" +
    "- scroll {direction: up|down, amount?}: scroll the main visible content region (including nested panels/canvas), then re-observe.\n" +
    "- wait {timeout_ms?, selector?, text?, state?}: wait for DOM readiness, or a visible/hidden " +
    "main-document target. text is a visible substring; selector scopes it to observed CSS elements. " +
    "Prefer a specific target for slow/dynamic pages. This does not inspect iframe/canvas text.\n" +
    "- request_approval {summary}: when the session requires approval, request it for one sensitive website or app operation. " +
    "Describe the destination and effect without private values. This does not operate the page or release control.\n" +
    "- request_takeover {reason?}: give the user control; wait for the handoff card before using the browser again. Reveal your background tab in a window so the user can " +
    "complete login, 2FA, CAPTCHA, or another required manual step. Use only when the " +
    "user asks to see the page or human interaction is required. A panel tab is already " +
    "visible: this only releases control of it; follow the host's visibility result.\n" +
    "- resume_control: for older hosts without a handoff card, resume after the user confirms their manual step is finished. " +
    "Then take a new snapshot; all previous element refs have expired.\n" +
    "- list_tabs: list every tab of this conversation's browser — your background tab " +
    "and the tabs in the user's browser panel — with tabId, where each lives, which one " +
    "you are driving, and which one the user is viewing.\n" +
    "- switch_tab {tabId}: make that tab the one browser actions drive. A panel tab is the " +
    "page exactly as the user sees it; switch back to your background tab for work the " +
    "user does not need to watch.\n" +
    "Pass tabId on any action to target a specific tab (switches to it first). The target " +
    "never follows the user's focus: it changes only when you switch. " +
    "Re-observe after navigation/page/tab changes (refs go stale per tab). " +
    "After an action timeout, verify the current state before retrying: it may already have succeeded. " +
    "Do not repeat clicks, submissions, messages, or reloads without first checking the result.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: BROWSER_ACT_ACTIONS,
        description: "The interaction to perform",
      },
      ref: {
        type: "string",
        description:
          "Observed element ref for page input, or dialog ref for accept_dialog/dismiss_dialog",
      },
      text: {
        type: "string",
        description: "The field's new value — set_value; visible text substring to await — wait",
      },
      selector: {
        type: "string",
        description: "wait: CSS selector grounded in an observed main-document element",
      },
      state: {
        type: "string",
        enum: ["visible", "hidden"],
        description: "wait: target state (default visible); hidden means no visible match",
      },
      value: { type: "string", description: "Option value or visible text — select" },
      key: {
        type: "string",
        description:
          "Key or combo (Enter/Tab/ControlOrMeta+a). ControlOrMeta uses the browser host's platform; literal Control and Meta stay distinct — press_key",
      },
      direction: { type: "string", enum: ["up", "down"], description: "Scroll direction — scroll" },
      amount: { type: "number", description: "Pixels to scroll (default one viewport) — scroll" },
      steps: {
        type: "array",
        minItems: 1,
        maxItems: 16,
        description:
          "Ordered actions on exact refs from the same observation. Stops at the first failure and reports the completed prefix.",
        items: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["click", "set_value", "type_text", "select", "press_key", "hover"],
            },
            ref: { type: "string" },
            text: { type: "string" },
            key: { type: "string" },
            value: { type: "string" },
          },
          required: ["action", "ref"],
          additionalProperties: false,
        },
      },
      summary: {
        type: "string",
        maxLength: 360,
        description: "For request_approval only. Name the site or app and intended effect. Omit secrets.",
      },
      reason: {
        type: "string",
        enum: ["login", "verification", "user-request", "other"],
        description: "Why the user needs control (request_takeover).",
      },
      downloadId: {
        type: "string",
        description: "Download receipt id for status, wait or cancellation",
      },
      timeout_ms: { type: "number", description: "Max wait in ms (default 30000) — wait" },
      tabId: {
        type: "string",
        description: "Target tab — required for switch_tab; optional on others (switches first)",
      },
    },
    required: ["action"],
  },
};

export async function browserActTool(
  args: Record<string, unknown>,
  ctx?: BrowserToolContext,
): Promise<string> {
  const b = browserForCall(ctx);
  if (!b) return NO_BROWSER;
  const action = args.action as string;
  // ToolExecutor has checked this operation against the live Session. This
  // operation must never switch tabs, perform a click or create a handoff.
  if (action === "request_approval")
    return "The session permits this operation once. No action has been performed yet.";
  if (!BROWSER_ACT_ACTIONS.includes(action)) return `Error: unknown action "${action}"`;
  const ref = args.ref as string | undefined;
  const tabId = args.tabId as string | undefined;

  if (["download_status", "wait_download", "cancel_download"].includes(action)) {
    if (!b.downloadStatus || typeof args.downloadId !== "string" || !args.downloadId)
      return "Error: this action requires a supported browser and a downloadId";
    const reply = await b.downloadStatus(
      args.downloadId,
      action === "wait_download" ? 15_000 : action === "cancel_download" ? 3_000 : 0,
      action === "cancel_download",
    );
    observeBrowserReply(ctx, reply, args.downloadId);
    if (!reply.ok || !reply.download) return `Error: ${reply.detail ?? "Unknown download"}`;
    return downloadMessage(reply.download);
  }

  // Optional tabId on a non-tab action → switch to that tab first, then act.
  if (tabId && action !== "switch_tab" && action !== "list_tabs") {
    const sw = await b.switchTab(tabId);
    observeBrowserReply(ctx, sw);
    if (!sw.ok) return `Error: could not switch to tab ${tabId} — ${sw.detail ?? "not found"}`;
  }

  switch (action) {
    case "steps": {
      if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > 16)
        return "Error: steps requires 1 to 16 actions";
      const allowed = new Set(["click", "set_value", "type_text", "select", "press_key", "hover"]);
      const steps = args.steps as Array<Record<string, unknown>>;
      if (
        steps.some(
          (step) =>
            !step ||
            !allowed.has(String(step.action)) ||
            typeof step.ref !== "string" ||
            !step.ref ||
            Object.keys(step).some((k) => !["action", "ref", "text", "key", "value"].includes(k)) ||
            (["set_value", "type_text"].includes(String(step.action)) &&
              typeof step.text !== "string") ||
            (step.action === "select" && typeof step.value !== "string") ||
            (step.action === "press_key" && typeof step.key !== "string"),
        )
      )
        return "Error: each step requires an allowed action, its fields and an exact element ref";
      let completed = 0;
      const downloads: string[] = [];
      for (const step of steps) {
        if (ctx?.signal?.aborted)
          return [`Stopped after ${completed}/${steps.length} steps`, ...downloads].join("\n");
        try {
          const reply = await browserActTool(step, ctx);
          if (reply.startsWith("Download")) downloads.push(reply);
          if (reply.startsWith("Error"))
            return [
              `Stopped after ${completed}/${steps.length} steps: ${reply}`,
              ...downloads,
            ].join("\n");
        } catch (error) {
          return [
            `Stopped after ${completed}/${steps.length} acknowledged steps: ${String(error)}. Observe before retrying.`,
            ...downloads,
          ].join("\n");
        }
        completed++;
      }
      return [`Completed ${completed}/${steps.length} steps`, ...downloads].join("\n");
    }
    case "upload": {
      if (!ref || !b.upload)
        return "Error: upload requires a file input ref and a supported browser";
      // The user may take their time choosing: a file picked after this call ended would be dropped.
      const choosing = ctx?.beginUserDecisionWait?.();
      const result = await b.upload(ref).finally(() => choosing?.finish());
      observeBrowserReply(ctx, result);
      return result.ok
        ? "File attached to the selected input"
        : browserFailure(result, "file selection failed", true);
    }
    case "download": {
      if (!ref || !b.download)
        return "Error: download requires an element ref and a supported browser";
      const receipt = await performDownloadClick(b, ref, true, ctx?.sessionId);
      observeBrowserReply(ctx, receipt);
      if (receipt.download)
        return (
          (receipt.download.state === "failed" ? "Error: " : "") + downloadMessage(receipt.download)
        );
      return receipt.ok
        ? `Downloaded to ${receipt.detail}`
        : browserFailure(receipt, "download failed", true);
    }
    case "type_text": {
      if (!b.insertText || !ref || typeof args.text !== "string")
        return "Error: text insertion requires a supported browser, ref and text";
      const r = await b.insertText(ref, args.text);
      observeBrowserReply(ctx, r);
      return r.ok ? `Inserted text into ${ref}` : browserFailure(r, "text insertion failed", true);
    }
    case "accept_dialog":
    case "dismiss_dialog": {
      if (!ref || !b.respondToDialog)
        return "Error: an observed dialog ref and supported browser are required";
      if (
        args.text !== undefined &&
        (action !== "accept_dialog" || typeof args.text !== "string" || args.text.length > 4096)
      )
        return "Error: invalid prompt text";
      const result = await b.respondToDialog(
        ref,
        action === "accept_dialog",
        args.text as string | undefined,
      );
      observeBrowserReply(ctx, result);
      return result.ok
        ? "Dialog answered. Observe the current page before continuing."
        : browserFailure(result, "dialog response failed", true);
    }
    case "resume_control": {
      if (!b.resumeControl) return "Error: this browser does not support resuming control";
      const r = await b.resumeControl();
      observeBrowserReply(ctx, r);
      return r.ok
        ? "Browser control resumed — take a new snapshot before acting"
        : `Error: ${r.detail ?? "could not resume browser control"}`;
    }
    case "request_takeover": {
      const reason = args.reason ?? "other";
      if (
        reason !== "login" &&
        reason !== "verification" &&
        reason !== "user-request" &&
        reason !== "other"
      )
        return "Error: invalid handoff reason";
      return requestBrowserTakeover(b, ctx?.sessionId, reason, ctx);
    }
    case "list_tabs": {
      // The Host can deny the inventory itself during a handoff. A denied
      // read carries a BrowserResult across the wire, never a list of tabs.
      const tabs: BrowserTab[] | BrowserResult = await b.listTabs();
      if (!Array.isArray(tabs)) {
        observeBrowserReply(ctx, tabs);
        return browserFailure(tabs, "tab inventory unavailable");
      }
      if (tabs.length === 0) return "(no open browser tabs)";
      return (
        "Browser tabs:\n" +
        tabs
          .map(
            (t) =>
              `- [${t.tabId}]${t.status === "closed" ? " (closed; old refs expired)" : t.active ? " (active)" : ""}${tabPlacementLabel(t)} ${t.title || "(untitled)"} — ${t.url || "(blank)"}`,
          )
          .join("\n")
      );
    }
    case "switch_tab": {
      if (!tabId) return "Error: tabId is required for switch_tab (see list_tabs)";
      const r = await b.switchTab(tabId);
      observeBrowserReply(ctx, r);
      return r.ok
        ? `Switched to tab ${tabId} — re-observe to see it`
        : `Error: ${r.detail ?? "switch failed"}`;
    }
    case "click": {
      if (!ref) return "Error: ref is required for click";
      const r = await performDownloadClick(b, ref, false, ctx?.sessionId);
      observeBrowserReply(ctx, r);
      if (r.download)
        return (r.download.state === "failed" ? "Error: " : "") + downloadMessage(r.download);
      if (r.ok) return `Clicked ${ref}${r.detail ? ` — ${r.detail}` : ""}`;
      return r.staleRef ? STALE(ref) : browserFailure(r, "click failed", true);
    }
    case "set_value": {
      const text = args.text;
      if (!ref) return `Error: ref is required for ${action}`;
      if (typeof text !== "string") return `Error: text is required for ${action}`;
      const r = await b.type(ref, text);
      observeBrowserReply(ctx, r);
      if (r.ok) return `Typed into ${ref}${r.detail ? ` — ${r.detail}` : ""}`;
      return r.staleRef ? STALE(ref) : browserFailure(r, `${action} failed`, true);
    }
    case "select": {
      const value = args.value;
      if (!ref) return "Error: ref is required for select";
      if (typeof value !== "string") return "Error: value is required for select";
      const r = await b.selectOption(ref, value);
      observeBrowserReply(ctx, r);
      if (r.ok) return `Selected${r.detail ? ` ${r.detail}` : ""} in ${ref}`;
      return r.staleRef ? STALE(ref) : browserFailure(r, "select failed", true);
    }
    case "press_key": {
      const key = (args.key as string) || "Enter";
      const r = await b.pressKey(key, ref);
      observeBrowserReply(ctx, r);
      if (r.ok) return `Pressed ${key}${r.detail ? ` — ${r.detail}` : ""}`;
      return r.staleRef && ref ? STALE(ref) : browserFailure(r, "press_key failed", true);
    }
    case "hover": {
      if (!ref) return "Error: ref is required for hover";
      const r = await b.hover(ref);
      observeBrowserReply(ctx, r);
      if (r.ok) return `Hovered ${ref}`;
      return r.staleRef ? STALE(ref) : browserFailure(r, "hover failed", true);
    }
    case "scroll": {
      const dir = args.direction as "up" | "down";
      if (dir !== "up" && dir !== "down") return "Error: direction must be 'up' or 'down'";
      const r = await b.scroll(dir, args.amount as number | undefined);
      observeBrowserReply(ctx, r);
      if (!r.ok) {
        const code = r.code ? ` [${r.code}]` : "";
        return `Error${code}: ${r.detail ?? "scroll failed"}`;
      }
      const state = r.scroll
        ? r.scroll.positionKnown === false
          ? " — rendered content changed; use vision to inspect"
          : ` — position ${Math.round(r.scroll.y)}/${Math.round(r.scroll.maxY)}${r.scroll.atEnd ? " (end)" : ""}`
        : "";
      return `Scrolled ${dir}${state}`;
    }
    case "wait": {
      for (const key of ["selector", "text"])
        if (
          args[key] !== undefined &&
          (typeof args[key] !== "string" || !(args[key] as string).trim())
        )
          return `Error: ${key} must be a nonempty string for wait`;
      if (args.state !== undefined && args.state !== "visible" && args.state !== "hidden")
        return "Error: state must be visible or hidden for wait";
      if (
        args.timeout_ms !== undefined &&
        (typeof args.timeout_ms !== "number" ||
          !Number.isFinite(args.timeout_ms) ||
          args.timeout_ms <= 0)
      )
        return "Error: timeout_ms must be a positive finite number";
      if (args.state && !args.selector && !args.text)
        return "Error: state requires selector or text for wait";
      const condition: BrowserWaitCondition | undefined =
        args.selector || args.text
          ? {
              selector: args.selector as string | undefined,
              text: args.text as string | undefined,
              state: (args.state as BrowserWaitCondition["state"]) ?? "visible",
            }
          : undefined;
      const r = await b.waitForLoad(args.timeout_ms as number | undefined, condition);
      observeBrowserReply(ctx, r);
      return r.ok
        ? `${condition ? "Requested condition met" : "Page ready"}${r.detail ? ` (${r.detail})` : ""}`
        : browserFailure(r, "wait failed");
    }
    default:
      return `Error: unknown action "${action}"`;
  }
}

// ════════════════════════════════════════════════════════════════════════════
// browser_navigate — load a URL (kept standalone: high-frequency, distinct)
// ════════════════════════════════════════════════════════════════════════════

export const browserNavigateToolDef: ToolDefinition = {
  name: "browser_navigate",
  description:
    "Open a URL in CodeShell's built-in browser. Default for web page tasks unless the " +
    "user asks for their own browser or a required capability is unavailable. It loads in " +
    "the current tab, which starts as your own background tab sharing the project's " +
    'sign-ins. show:"panel" opens the page in a new tab of the user\'s browser panel and ' +
    "drives it there, for when the user wants to watch or asked you to open something for " +
    "them (a tab you opened this way is reused; a page the user has open is never replaced); " +
    'show:"hidden" returns to your background tab. browser_act(request_takeover) reveals ' +
    "the background tab when the user needs to sign in. Wait for the handoff card to be returned " +
    "and continue from the fresh snapshot. " +
    "Waits a bounded time for the page to load and reports whether it finished; when it is " +
    "still loading, wait for a specific target before reading it.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Absolute URL to open" },
      show: {
        type: "string",
        enum: ["hidden", "panel"],
        description:
          "Where to open it: hidden = your background tab, panel = the user's browser panel (default: the current tab)",
      },
    },
    required: ["url"],
  },
};

export async function browserNavigateTool(
  args: Record<string, unknown>,
  ctx?: BrowserToolContext,
): Promise<string> {
  const b = browserForCall(ctx);
  if (!b) return NO_BROWSER;
  const url = args.url as string;
  if (!url) return "Error: url is required";
  const show = args.show;
  if (show !== undefined && show !== "hidden" && show !== "panel")
    return 'Error: show must be "hidden" or "panel"';
  const r = show === undefined ? await b.navigate(url) : await b.navigate(url, { show });
  observeBrowserReply(ctx, r);
  if (!r.ok) return browserFailure(r, "navigation failed", true);
  const where =
    show === "panel"
      ? " in the browser panel (the user can see it; browser actions now drive that tab)"
      : show === "hidden"
        ? " in your own background tab"
        : "";
  switch (r.loadState) {
    case "complete":
      return `Navigated to ${url}${where} — page loaded. Content rendered by scripts may still be arriving.`;
    case "loading":
      return (
        `Navigated to ${url}${where} — the page is still loading; the bounded load wait ran out. ` +
        "Use browser_act(wait), with a selector or text you expect, before reading the page; " +
        "a blank observation now does not mean the page is empty."
      );
    default:
      return `Navigated to ${url}${where}`;
  }
}

/** True when the session has a browser bridge wired (used to gate visibility). */
export function isBrowserAutomationAvailable(ctx?: BrowserToolContext): boolean {
  return browserForCall(ctx) !== undefined;
}
