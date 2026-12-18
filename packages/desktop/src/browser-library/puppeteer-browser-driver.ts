import type {
  BrowserBridge,
  BrowserContent,
  BrowserElement,
  BrowserExtract,
  BrowserIdentity,
  BrowserImageData,
  BrowserInspectOptions,
  BrowserInspectResult,
  BrowserReadOptions,
  BrowserResult,
  BrowserScrollState,
  BrowserPageDialog,
  BrowserSnapshot,
  BrowserTab,
  BrowserWaitCondition,
} from "@cjhyy/code-shell-core";
import {
  CONTENT_CHAR_CAP,
  EXTRACT_LINK_CAP,
  MAX_CONTENT_CHAR_CAP,
  MAX_IMAGE_DIM,
  READ_PAGE_STATE_EXPRESSION,
  encodeReadCursor,
  hashText,
  normalizePageText,
  parseReadCursor,
} from "./page-utils.js";
import type {
  ElementHandle,
  Frame,
  JSHandle,
  KeyInput,
  Page,
} from "puppeteer-core/lib/puppeteer/puppeteer-core-browser.js";
import {
  collectPageNodes,
  inspectInputTarget,
  manualFieldSelector,
  readFrameText,
} from "./dom-observation.js";
import { observeScrollProgress } from "./scroll-observation.js";
import { createPuppeteerInspector } from "./browser-inspector.js";
import {
  NAVIGATION_LOAD_TIMEOUT_MS,
  browserWaitTimeout,
  pageLoadComplete,
  pageLooksBlank,
  pageWaitCondition,
} from "./wait-condition.js";

/** Command+key editing shortcuts macOS would route through its Edit menu. */
const MAC_EDIT_COMMANDS: Record<string, string> = {
  a: "selectAll",
  c: "copy",
  x: "cut",
  v: "paste",
  z: "undo",
};

export interface PuppeteerScreenshotRequest {
  /** Viewport-relative CSS pixels; the host owns native scale/zoom conversion. */
  region?: { x: number; y: number; width: number; height: number };
  maxDim: number;
}

export interface PuppeteerBrowserDriverOptions {
  /** Host-provided priority policy for the current physical page input. */
  beforeInput?: (signal: AbortSignal) => Promise<void>;
  dialogs?: {
    readonly current?: BrowserPageDialog;
    interruptible<T>(operation: () => Promise<T>): Promise<T>;
    answer(ref: string, accept: boolean, text?: string): Promise<BrowserResult>;
  };
  inputSignal?: () => AbortSignal | undefined;
  onTextTarget?: (handle: ElementHandle<Element>) => Promise<void>;
  chooseUploadFile?: (origin: string, signal: AbortSignal) => Promise<string | undefined>;
  saveDownload?: (
    click: () => Promise<void>,
    signal: AbortSignal,
    href: string | undefined,
    required: boolean,
  ) => Promise<BrowserResult>;
  captureScreenshot?: (request: PuppeteerScreenshotRequest) => Promise<BrowserImageData>;
  documentNamespace?: string;
  actionTimeoutMs?: number;
  /** Navigate's wait for the window `load` event; lower it under a short transport timeout. */
  navigationLoadTimeoutMs?: number;
  identity?: BrowserIdentity;
  requestHumanTakeover?: () => Promise<BrowserResult>;
  isActive?: () => boolean;
  signal?: AbortSignal;
}

interface RefRecord {
  sensitive?: boolean;
  handle: ElementHandle<Element>;
  documentId: string;
  frame: Frame;
}

interface TextState {
  scroll: BrowserScrollState;
  contentSignature: string;
  wheelPoint?: { x: number; y: number };
}

const OBSERVATION_BUDGET_MS = 15_000;
const MAIN_FRAME_BUDGET_MS = 8_000;
const CHILD_FRAME_BUDGET_MS = 2_000;

/** Bound context acquisition too: protocolTimeout only starts after a CDP send. */
async function observeWithin<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
  disposeLate?: (value: T) => void,
): Promise<T> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const observed = operation.then((value) => {
    if (expired) disposeLate?.(value);
    return value;
  });
  try {
    return await Promise.race([
      observed,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            expired = true;
            reject(new DriverError("TIMEOUT", `${label} did not respond within ${timeoutMs}ms`));
          },
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let nextDriver = 0;

/**
 * One explicitly authorized Page. Puppeteer owns element geometry and input;
 * this adapter owns observation refs, progress and target/grant lifetime.
 * ElementHandles intentionally preserve node identity: a same-name replacement
 * never receives an action intended for an earlier observation.
 *
 * This module is shared by Electron and the Chrome service-worker bundle.
 * All core/Puppeteer imports here are type-only; no Node runtime is pulled in.
 */
export class PuppeteerBrowserDriver implements BrowserBridge {
  private readonly namespace: string;
  private generation = 1;
  private observation = 0;
  private refs = new Map<string, RefRecord>();
  private disposed = false;
  private readonly abort = new AbortController();
  /** Actions enqueued before the latest cancelPendingActions() are abandoned. */
  private cancelGeneration = 0;
  private cancelWaits = new AbortController();
  private tail: Promise<unknown> = Promise.resolve();
  private inspector?: ReturnType<typeof createPuppeteerInspector>;
  /** A timed-out frame may still be running its protocol request. Wait for it to settle before another read. */
  private readonly childReads = new WeakMap<Frame, object>();
  private readonly onDocumentChange = (frame: Frame) => {
    this.childReads.delete(frame);
    this.resetRefs();
  };
  private readonly onClose = () => this.dispose();
  private readonly onAbort = () => this.dispose();

  constructor(
    readonly page: Page,
    private readonly options: PuppeteerBrowserDriverOptions = {},
  ) {
    this.namespace = `${options.documentNamespace ?? "puppeteer"}:p${++nextDriver}`;
    page.on("framenavigated", this.onDocumentChange);
    page.on("framedetached", this.onDocumentChange);
    page.on("close", this.onClose);
    options.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (options.signal?.aborted) this.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    this.resetRefs();
    this.inspector?.dispose();
    this.page.off("framenavigated", this.onDocumentChange);
    this.page.off("framedetached", this.onDocumentChange);
    this.page.off("close", this.onClose);
    this.options.signal?.removeEventListener("abort", this.onAbort);
  }

  resetRefs(): void {
    this.generation++;
    this.releaseRefs();
  }

  /**
   * Abandon every action already queued or waiting (the run that requested it
   * was stopped): readiness waits end and no input is submitted. The page,
   * its refs and actions enqueued afterwards are unaffected.
   */
  cancelPendingActions(): void {
    this.cancelGeneration++;
    this.cancelWaits.abort();
    this.cancelWaits = new AbortController();
  }

  /** Compatibility with hosts resetting a transport lease; no CDP domains exist here. */
  resetDomains(): void {
    this.resetRefs();
  }

  currentPageInfo() {
    return { url: this.page.url(), documentId: this.documentId() };
  }

  async respondToDialog(ref: string, accept: boolean, text?: string): Promise<BrowserResult> {
    try {
      this.checkActive();
      const dialogs = this.options.dialogs;
      if (!dialogs || dialogs.current?.ref !== ref) return this.stale(ref);
      const input = this.options.inputSignal?.();
      const signal = input ? AbortSignal.any([this.abort.signal, input]) : this.abort.signal;
      await this.options.beforeInput?.(signal);
      signal.throwIfAborted();
      this.checkActive();
      return await dialogs.answer(ref, accept, text);
    } catch (error) {
      return this.failure(error);
    }
  }

  async snapshot(): Promise<BrowserSnapshot> {
    const dialogSnapshot = (dialog: BrowserPageDialog): BrowserSnapshot => ({
      url: this.page.url(),
      documentId: this.documentId(),
      elements: [],
      identity: this.options.identity,
      dialog,
    });
    const current = this.options.dialogs?.current;
    if (current && !this.disposed && this.options.isActive?.() !== false)
      return dialogSnapshot(current);
    return this.enqueue(async () => {
      try {
        this.checkActive();
        this.releaseRefs();
        const documentId = this.documentId();
        const snapshotId = `${this.namespace}:s${++this.observation}`;
        const collected = await this.collect("interactive", 250, snapshotId);
        const title = await this.title();
        this.checkDocument(documentId);
        const elements: BrowserElement[] = collected.map(({ ref, metadata }) => ({
          ref,
          role: metadata.role,
          name: metadata.name,
          sensitive: metadata.sensitive,
          requiresHumanInput: metadata.sensitive,
          value: metadata.value,
        }));
        return {
          url: this.page.url(),
          title,
          documentId,
          snapshotId,
          elements,
          identity: this.options.identity,
          ...(collected.warnings.length ? { warnings: collected.warnings } : {}),
        };
      } catch (error) {
        this.releaseRefs();
        return {
          ...this.failure(error),
          url: this.page.url(),
          elements: [],
          identity: this.options.identity,
        };
      }
    }).catch((error) => {
      const dialog = this.options.dialogs?.current;
      if (dialog && !this.disposed) return dialogSnapshot(dialog);
      return { ...this.failure(error), url: this.page.url(), elements: [] };
    });
  }

  click(ref: string): Promise<BrowserResult> {
    return this.options.saveDownload
      ? this.clickForDownload(ref, false)
      : this.actOnRef(ref, (handle) => handle.click(), "pointer");
  }

  upload(ref: string): Promise<BrowserResult> {
    const choose = this.options.chooseUploadFile;
    if (!choose) return Promise.resolve({ ok: false, detail: "File selection unavailable" });
    return this.actOnRef(ref, async (handle, signal) => {
      const before = this.documentId();
      const input = await handle.toElement("input");
      const checkInput = () =>
        input.evaluate(
          (element) => element.type === "file" && !element.disabled && element.isConnected,
        );
      if (!(await checkInput())) throw new DriverError("BLOCKED", "Select an enabled file input");
      const origin = new URL(handle.frame.url()).origin;
      if (origin === "null") throw new DriverError("BLOCKED", "File input has an opaque origin");
      signal.throwIfAborted();
      let stop!: () => void;
      const stopped = new Promise<never>((_resolve, reject) => {
        stop = () => reject(new DriverError("BLOCKED", "File selection stopped"));
        signal.addEventListener("abort", stop, { once: true });
      });
      const path = await Promise.race([choose(origin, signal), stopped]).finally(() =>
        signal.removeEventListener("abort", stop),
      );
      if (!path) throw new DriverError("BLOCKED", "File selection cancelled");
      this.checkDocument(before);
      if (!(await checkInput())) throw new DriverError("STALE_SNAPSHOT", "File input changed");
      this.checkDocument(before);
      await this.options.beforeInput?.(signal);
      this.checkDocument(before);
      signal.throwIfAborted();
      await this.checkInput(handle, signal, before);
      await input.uploadFile(path);
    });
  }

  download(ref: string): Promise<BrowserResult> {
    return this.clickForDownload(ref, true);
  }

  private async clickForDownload(ref: string, required: boolean): Promise<BrowserResult> {
    const save = this.options.saveDownload;
    if (!save) return { ok: false, detail: "Downloads unavailable" };
    let transfer: BrowserResult | undefined;
    const result = await this.actOnRef(ref, async (handle, signal) => {
      const href = await handle.evaluate((element) => {
        const link = element.closest("a[href]");
        return link instanceof HTMLAnchorElement && /^(https?:|blob:|data:)$/.test(link.protocol)
          ? link.href
          : undefined;
      });
      signal.throwIfAborted();
      const documentId = this.documentId();
      transfer = await save(
        async () => {
          await this.checkInput(handle, signal, documentId, "pointer");
          await handle.click();
        },
        signal,
        href,
        required,
      );
    });
    return result.ok && transfer ? { ...result, ...transfer } : result;
  }

  hover(ref: string): Promise<BrowserResult> {
    return this.actOnRef(ref, (handle) => handle.hover(), "pointer");
  }

  type(ref: string, text: string): Promise<BrowserResult> {
    return this.editText(ref, text, true);
  }

  insertText(ref: string, text: string): Promise<BrowserResult> {
    return this.editText(ref, text, false);
  }

  private editText(ref: string, text: string, replace: boolean): Promise<BrowserResult> {
    return this.actOnRef(ref, async (handle, signal) => {
      const documentId = this.documentId();
      const editable = await handle.evaluate((element) => {
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          return (
            !element.readOnly &&
            !element.disabled &&
            !(
              element instanceof HTMLInputElement &&
              [
                "button",
                "submit",
                "reset",
                "checkbox",
                "radio",
                "file",
                "hidden",
                "image",
                "range",
                "color",
              ].includes(element.type)
            )
          );
        }
        return element instanceof HTMLElement && element.isContentEditable;
      });
      if (!editable) throw new Error("the referenced element is not an editable text field");
      const nativeInput = await handle.evaluate(
        (element) =>
          element instanceof HTMLInputElement &&
          ["date", "datetime-local", "month", "time", "week"].includes(element.type),
      );
      await this.options.beforeInput?.(signal);
      await this.checkInput(handle, signal, documentId);
      await handle.focus();
      if (this.options.onTextTarget) {
        await this.options.onTextTarget(handle).catch(() => undefined);
        await this.options.beforeInput?.(signal);
      }
      await this.checkInput(handle, signal, documentId, "focus");
      if (nativeInput) {
        if (!replace) throw new Error("This control requires a whole field value");
        this.checkActive();
        // Puppeteer 23's Locator.fill uses DOM input/change for controls which
        // cannot accept typed text. Apply that strategy to the retained node.
        await handle.evaluate((element, value) => {
          const input = element as HTMLInputElement;
          input.value = value;
          if (input.value !== value) throw new Error("the input rejected this value format");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }, text);
        return;
      }
      if (replace) {
        await handle.evaluate((element) => {
          if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
            element.select();
          else element.ownerDocument.getSelection()?.selectAllChildren(element);
        });
        // Selection handlers can move focus or change the field kind.
        await this.checkInput(handle, signal, documentId, "focus");
      }
      // Keyboard supplies trusted editing events, including for contenteditable.
      if (text) await this.page.keyboard.sendCharacter(text);
      else if (replace) await this.page.keyboard.press("Backspace");
    });
  }

  selectOption(ref: string, value: string): Promise<BrowserResult> {
    return this.actOnRef(ref, async (handle, signal) => {
      const documentId = this.documentId();
      const selected = await handle.evaluate((element, desired) => {
        if (!(element instanceof HTMLSelectElement))
          throw new Error("ref is not a native select element");
        return Array.from(element.options).find(
          (option) => option.value === desired || option.textContent?.trim() === desired,
        )?.value;
      }, value);
      if (selected === undefined) throw new Error(`no option matched ${JSON.stringify(value)}`);
      await this.checkInput(handle, signal, documentId);
      await handle.select(selected);
    });
  }

  pressKey(key: string, ref?: string): Promise<BrowserResult> {
    return ref
      ? this.actOnRef(ref, async (handle, signal) => {
          const documentId = this.documentId();
          await handle.focus();
          await this.keySequence(key, signal, documentId, handle);
        })
      : this.resultAction((signal) => this.keySequence(key, signal, this.documentId()));
  }

  navigate(url: string): Promise<BrowserResult> {
    return this.enqueue(async (scope) => {
      const before = this.documentId();
      try {
        this.checkActive();
        await this.options.beforeInput?.(scope.signal);
        this.checkDocument(before);
        scope.check();
        await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
        this.checkActive();
        const loadState = await this.awaitLoad();
        this.checkActive();
        scope.check();
        return { ...this.success(before), loadState };
      } catch (error) {
        // Navigation is expected to replace the document. Preserve a failed
        // load's actual cause instead of treating that replacement as the error.
        const failure = this.failure(error);
        const documentId = this.documentId();
        if (before === documentId || failure.code === "TARGET_CLOSED" || failure.code === "BLOCKED")
          return failure;
        return {
          ...failure,
          documentId,
          documentChanged: true,
          detail: `${failure.detail}; the page or a frame navigated; observe the new document`,
        };
      }
    });
  }

  waitForLoad(timeoutMs?: number, condition?: BrowserWaitCondition): Promise<BrowserResult> {
    return this.resultAction(async () => {
      const timeout = browserWaitTimeout(timeoutMs);
      const deadline = Date.now() + timeout;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      this.abort.signal.addEventListener("abort", cancel, { once: true });
      try {
        const ready = await observeWithin(
          this.page.waitForFunction(
            pageWaitCondition,
            {
              polling: 100,
              timeout,
              signal: controller.signal,
            },
            condition,
          ),
          timeout,
          "page condition",
          (handle) => {
            void handle.dispose().catch(() => undefined);
          },
        );
        try {
          const value = await observeWithin<ReturnType<typeof pageWaitCondition>>(
            ready.jsonValue(),
            deadline - Date.now(),
            "wait result",
          );
          if (typeof value === "object" && value?.invalidSelector)
            throw new DriverError("FAILED", "invalid CSS selector for wait");
        } finally {
          void ready.dispose().catch(() => undefined);
        }
      } finally {
        controller.abort();
        this.abort.signal.removeEventListener("abort", cancel);
      }
    }).then((result) =>
      result.ok
        ? {
            ...result,
            detail:
              condition?.selector || condition?.text
                ? "Requested main-document condition met; take a fresh observation before acting"
                : "DOM ready; dynamic content may still be loading",
          }
        : result,
    );
  }

  scroll(dir: "up" | "down", amount?: number): Promise<BrowserResult> {
    return this.enqueue(async (scope) => {
      const beforeDocument = this.documentId();
      try {
        this.checkActive();
        const before = await this.textState();
        const requested = Number.isFinite(amount) && amount !== 0 ? Math.abs(amount!) : 600;
        const magnitude = Math.max(
          1,
          Math.min(requested, Math.max(1, before.scroll.viewportHeight)),
        );
        await this.options.beforeInput?.(scope.signal);
        this.checkDocument(beforeDocument);
        scope.check();
        await this.page.mouse.move(
          before.wheelPoint?.x ?? before.scroll.viewportWidth / 2,
          before.wheelPoint?.y ?? before.scroll.viewportHeight / 2,
        );
        const beforePixels =
          before.scroll.positionKnown === false ? await this.capture() : undefined;
        this.checkDocument(beforeDocument);
        await this.page.mouse.wheel({ deltaY: (dir === "down" ? 1 : -1) * magnitude });
        const { after, contentChanged, moved, extentChanged } = await observeScrollProgress(
          async () => {
            const after = await this.textState();
            const afterPixels = beforePixels ? await this.capture() : undefined;
            this.checkDocument(beforeDocument);
            return {
              after,
              contentChanged:
                before.contentSignature !== after.contentSignature ||
                !!(
                  beforePixels?.ok &&
                  afterPixels?.ok &&
                  beforePixels.base64 !== afterPixels.base64
                ),
              moved:
                Math.abs(before.scroll.x - after.scroll.x) > 0.5 ||
                Math.abs(before.scroll.y - after.scroll.y) > 0.5,
              extentChanged:
                before.scroll.maxX !== after.scroll.maxX ||
                before.scroll.maxY !== after.scroll.maxY,
            };
          },
          (state) => state.contentChanged || state.moved || state.extentChanged,
        );
        return {
          ok: moved || extentChanged || contentChanged,
          code: moved || extentChanged || contentChanged ? "OK" : "NO_PROGRESS",
          retryable: false,
          documentId: this.documentId(),
          documentChanged: false,
          scroll: after.scroll,
          contentChanged,
          ...(!moved && !extentChanged && !contentChanged
            ? { detail: "scroll produced no observable progress" }
            : {}),
        };
      } catch (error) {
        return this.failure(error, beforeDocument);
      }
    });
  }

  readContent(options: BrowserReadOptions = {}): Promise<BrowserContent> {
    return this.enqueue(async () => {
      const documentId = this.documentId();
      try {
        this.checkActive();
        const state = await observeWithin(this.textState(), MAIN_FRAME_BUDGET_MS, "page state");
        const content = await this.observeFrames((frame) =>
          frame.evaluate(readFrameText, manualFieldSelector),
        );
        const text = normalizePageText(content.values.join("\n"));
        const title = await this.title();
        this.checkDocument(documentId);
        const parsed = options.cursor ? parseReadCursor(options.cursor) : undefined;
        const offset = parsed?.offset ?? 0;
        if (
          (options.cursor && !parsed) ||
          (parsed && parsed.documentId !== documentId) ||
          offset < 0 ||
          offset > text.length
        ) {
          return {
            ok: false,
            code: "STALE_CURSOR",
            url: this.page.url(),
            documentId,
            title,
            text: "",
            detail:
              "read cursor is invalid or belongs to a previous document; read again without a cursor",
          };
        }
        const maxChars = Math.max(
          256,
          Math.min(
            MAX_CONTENT_CHAR_CAP,
            Number.isFinite(options.maxChars) ? Math.floor(options.maxChars!) : CONTENT_CHAR_CAP,
          ),
        );
        const end = Math.min(text.length, offset + maxChars);
        return {
          ok: true,
          code: "OK",
          url: this.page.url(),
          title,
          documentId,
          text: text.slice(offset, end),
          cursor: encodeReadCursor(documentId, offset),
          nextCursor: end < text.length ? encodeReadCursor(documentId, end) : undefined,
          done: end >= text.length,
          truncated: end < text.length,
          contentHash: hashText(text),
          scroll: state.scroll,
          ...(content.warnings.length ? { warnings: content.warnings } : {}),
        };
      } catch (error) {
        return { ...this.failure(error, documentId), url: this.page.url(), text: "" };
      }
    });
  }

  extractLinks(): Promise<BrowserExtract> {
    return this.enqueue(async () => {
      const documentId = this.documentId();
      try {
        this.checkActive();
        for (const [ref, record] of this.refs) {
          if (ref.startsWith(`${this.namespace}:m`)) {
            this.refs.delete(ref);
            void record.handle.dispose().catch(() => undefined);
          }
        }
        const collected = await this.collect(
          "media",
          EXTRACT_LINK_CAP * 3,
          `${this.namespace}:m${++this.observation}`,
        );
        const links: BrowserExtract["links"] = [];
        const images: BrowserExtract["images"] = [];
        const videos: BrowserExtract["videos"] = [];
        const seen = new Set<string>();
        for (const { ref, metadata } of collected) {
          const { kind, url, name } = metadata;
          if (!url || seen.has(`${kind}:${url}`)) continue;
          seen.add(`${kind}:${url}`);
          if (kind === "link" && links.length < EXTRACT_LINK_CAP) links.push({ text: name, url });
          if (kind === "image" && images.length < EXTRACT_LINK_CAP)
            images.push({ ref, alt: name, url });
          if (kind === "video" && videos.length < EXTRACT_LINK_CAP) videos.push({ url });
        }
        const title = await this.title();
        this.checkDocument(documentId);
        return {
          ok: true,
          url: this.page.url(),
          title,
          links,
          images,
          videos,
          truncated: collected.truncated,
          ...(collected.warnings.length ? { warnings: collected.warnings } : {}),
        };
      } catch (error) {
        return {
          ...this.failure(error, documentId),
          url: this.page.url(),
          links: [],
          images: [],
          videos: [],
        };
      }
    });
  }

  fetchImages(refs: string[]): Promise<BrowserImageData[]> {
    return this.enqueue(async () => {
      const results: BrowserImageData[] = [];
      for (const ref of refs) {
        try {
          const record = await this.resolve(ref);
          const data = await record.handle.evaluate((element, maxDim) => {
            if (
              !(element instanceof HTMLImageElement) ||
              !element.complete ||
              !element.naturalWidth
            )
              return null;
            try {
              const scale = Math.min(
                1,
                maxDim / Math.max(element.naturalWidth, element.naturalHeight),
              );
              const canvas = document.createElement("canvas");
              canvas.width = Math.max(1, Math.round(element.naturalWidth * scale));
              canvas.height = Math.max(1, Math.round(element.naturalHeight * scale));
              canvas.getContext("2d")!.drawImage(element, 0, 0, canvas.width, canvas.height);
              return canvas.toDataURL("image/png").split(",")[1] ?? null;
            } catch {
              return null;
            }
          }, MAX_IMAGE_DIM);
          this.checkDocument(record.documentId);
          const result = data
            ? { ok: true, ref, base64: data, mediaType: "image/png" }
            : { ...(await this.capture(record.handle)), ref };
          this.checkDocument(record.documentId);
          results.push(result);
        } catch (error) {
          results.push({ ok: false, ref, detail: message(error) });
        }
      }
      return results;
    });
  }

  screenshot(ref?: string): Promise<BrowserImageData> {
    return this.enqueue(async () => {
      const documentId = this.documentId();
      try {
        this.checkActive();
        if (Array.from(this.refs.values()).some((record) => record.sensitive))
          return { ok: false, ref, detail: "Screenshots are unavailable for sensitive fields." };
        const image = await observeWithin(
          (async () => this.capture(ref ? (await this.resolve(ref)).handle : undefined))(),
          4_000,
          "screenshot",
        );
        this.checkDocument(documentId);
        // A native capturer classifies its own pixels and must keep working
        // when page evaluation has stalled, so the DOM check is not for it.
        if (ref || !image.ok || this.options.captureScreenshot) return { ...image, ref };
        return { ...image, ref, blank: await this.looksBlank() };
      } catch (error) {
        return { ok: false, ref, detail: message(error) };
      }
    });
  }

  listTabs(): Promise<BrowserTab[]> {
    return this.enqueue(async () => {
      this.checkActive();
      return [
        {
          tabId: this.namespace,
          url: this.page.url(),
          title: (await this.title()) ?? "",
          active: true,
        },
      ];
    });
  }

  switchTab(tabId: string): Promise<BrowserResult> {
    return this.resultAction(async () => {
      if (tabId !== this.namespace)
        throw new DriverError("BLOCKED", "this driver can only use its explicitly authorized page");
      await this.page.bringToFront();
    });
  }

  requestHumanTakeover(): Promise<BrowserResult> {
    return this.enqueue(async () => {
      try {
        this.checkActive();
        return (
          (await this.options.requestHumanTakeover?.()) ?? {
            ok: false,
            code: "NEEDS_HUMAN",
            detail: "manual browser control is required",
          }
        );
      } catch (error) {
        return this.failure(error);
      }
    });
  }

  inspect(options: BrowserInspectOptions): Promise<BrowserInspectResult> {
    return this.enqueue(async () => {
      try {
        this.checkActive();
        this.inspector ??= createPuppeteerInspector(this.page);
        const result = await this.inspector.inspect(options);
        this.checkActive();
        return result;
      } catch (error) {
        return { ...this.failure(error), mode: options.mode };
      }
    });
  }

  private actOnRef(
    ref: string,
    action: (handle: ElementHandle<Element>, signal: AbortSignal) => Promise<unknown>,
    mode: "target" | "pointer" = "target",
  ): Promise<BrowserResult> {
    return this.enqueue(async (scope) => {
      const before = this.documentId();
      let record: RefRecord | undefined;
      try {
        scope.check();
        record = await this.resolve(ref);
        await this.ready(record.handle, scope.signal);
        await this.options.beforeInput?.(scope.signal);
        // Readiness can take seconds. Recheck right before submitting input.
        await this.checkInput(record.handle, scope.signal, before, mode);
        await action(record.handle, scope.signal);
        this.checkActive();
        return this.success(before);
      } catch (error) {
        if (scope.cancelled()) return this.cancelled();
        if (record && before === this.documentId() && !(await this.connected(record)))
          return this.stale(ref);
        return this.failure(error, before);
      }
    });
  }

  private resultAction(action: (signal: AbortSignal) => Promise<unknown>): Promise<BrowserResult> {
    return this.enqueue(async (scope) => {
      const before = this.documentId();
      try {
        this.checkActive();
        await this.options.beforeInput?.(scope.signal);
        this.checkDocument(before);
        scope.check();
        await action(scope.signal);
        this.checkActive();
        return this.success(before);
      } catch (error) {
        return this.failure(error, before);
      }
    });
  }

  private async ready(
    handle: ElementHandle<Element>,
    signal: AbortSignal = this.abort.signal,
  ): Promise<void> {
    const ready = await handle.frame.waitForFunction(
      (element) => {
        if (!element.isConnected) throw new Error("referenced node is detached");
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          !element.hasAttribute("disabled")
        );
      },
      { timeout: this.options.actionTimeoutMs ?? 12_000, signal },
      handle,
    );
    await ready.dispose();
    this.checkActive();
    await handle.scrollIntoView();
    // A child-frame box can be correct before the parent's scroll is painted.
    // Settle after the library scrolls, before it computes the input target.
    const stable = await handle.frame.waitForFunction(
      async (element) => {
        const first = element.getBoundingClientRect();
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        if (!element.isConnected) throw new Error("referenced node is detached");
        const second = element.getBoundingClientRect();
        return (
          first.x === second.x &&
          first.y === second.y &&
          first.width === second.width &&
          first.height === second.height
        );
      },
      { timeout: this.options.actionTimeoutMs ?? 12_000, signal },
      handle,
    );
    await stable.dispose();
  }

  private async checkInput(
    handle: ElementHandle<Element> | null,
    signal: AbortSignal,
    documentId: string,
    mode: "target" | "focus" | "pointer" = "target",
  ): Promise<void> {
    this.checkDocument(documentId);
    signal.throwIfAborted();
    const frame = handle?.frame ?? this.page.mainFrame();
    // A child may retain its own activeElement after focus moved to a parent.
    if (mode === "focus" && frame.parentFrame()) {
      const owner = await frame.frameElement();
      if (!owner) throw new DriverError("BLOCKED", "Cannot verify the focused frame.");
      try {
        await this.checkInput(owner, signal, documentId, "focus");
      } finally {
        await owner.dispose();
      }
    }
    const protectedNodes =
      mode === "target"
        ? []
        : Array.from(this.refs.values())
            .filter((record) => record.frame === frame && record.sensitive)
            .map((record) => record.handle);
    const state = handle
      ? await handle.evaluate(inspectInputTarget, manualFieldSelector, mode, ...protectedNodes)
      : await frame.evaluate(inspectInputTarget, null, manualFieldSelector, mode, ...protectedNodes);
    this.checkDocument(documentId);
    signal.throwIfAborted();
    if (state === "manual")
      throw new DriverError("NEEDS_HUMAN", "This field requires human input.");
    if (state === "stale") throw new DriverError("STALE_SNAPSHOT", "The referenced field changed.");
    if (state !== true) throw new DriverError("BLOCKED", "Cannot verify the input target.");
  }

  private async keySequence(
    combination: string,
    signal: AbortSignal,
    documentId: string,
    handle: ElementHandle<Element> | null = null,
  ): Promise<void> {
    const isMac = await this.page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
    const aliases: Record<string, string> = {
      ControlOrMeta: isMac ? "Meta" : "Control",
      CmdOrCtrl: isMac ? "Meta" : "Control",
      Cmd: "Meta",
      Command: "Meta",
      Ctrl: "Control",
      Esc: "Escape",
      Return: "Enter",
    };
    const keys = combination.split("+").map((key) => (aliases[key] ?? key) as KeyInput);
    const main = keys.at(-1)!;
    // CDP key events never reach the macOS menu that turns Command+key into an
    // editing command, so a dispatched Command+A selected nothing. Name it.
    const command =
      isMac && keys.length === 2 && keys[0] === "Meta"
        ? MAC_EDIT_COMMANDS[String(main).toLowerCase()]
        : undefined;
    const pressed: KeyInput[] = [];
    try {
      for (const modifier of keys.slice(0, -1)) {
        await this.checkInput(handle, signal, documentId, "focus");
        await this.page.keyboard.down(modifier);
        pressed.push(modifier);
      }
      await this.checkInput(handle, signal, documentId, "focus");
      await this.page.keyboard.press(main, command ? { commands: [command] } : undefined);
    } finally {
      for (const modifier of pressed.reverse())
        await this.page.keyboard.up(modifier).catch(() => undefined);
    }
  }

  private async collect(mode: "interactive" | "media", cap: number, prefix: string) {
    const output: Array<{
      ref: string;
      metadata: ReturnType<typeof collectPageNodes>["metadata"][number];
    }> & { truncated: boolean; warnings: string[] } = Object.assign([], {
      truncated: false,
      warnings: [] as string[],
    });
    const mediaLimits = { link: cap / 3, image: cap / 3, video: cap / 3 };
    const seenMedia: string[] = [];
    const documentId = this.documentId();
    const frames = await this.observeFrames(
      async (frame) => {
        if (output.length >= cap) return [];
        const result = await frame.evaluateHandle(collectPageNodes, {
          selector: manualFieldSelector,
          mode,
          cap: cap - output.length,
          mediaLimits: mode === "media" ? mediaLimits : undefined,
          seenMedia,
        });
        let nodes: JSHandle<ReturnType<typeof collectPageNodes>["nodes"]> | undefined;
        let metadataHandle: JSHandle<ReturnType<typeof collectPageNodes>["metadata"]> | undefined;
        const unclaimed = new Set<JSHandle>();
        const collected: Array<{
          handle: ElementHandle<Element>;
          metadata: ReturnType<typeof collectPageNodes>["metadata"][number];
        }> = [];
        let completed = false;
        try {
          nodes = await result.getProperty("nodes");
          metadataHandle = await result.getProperty("metadata");
          const metadata = await metadataHandle.jsonValue();
          const truncated = await result.evaluate((value) => value.truncated);
          const properties = await nodes.getProperties();
          for (const node of properties.values()) unclaimed.add(node);
          for (const [key, node] of properties) {
            const handle = node.asElement() as ElementHandle<Element> | null;
            if (!handle || !metadata[Number(key)]) continue;
            const item = metadata[Number(key)]!;
            collected.push({ handle, metadata: item });
          }
          this.checkDocument(documentId);
          completed = true;
          // No shared refs/budgets change until the frame operation meets its
          // deadline. A late child can only return handles to be disposed.
          return Object.assign(collected, { truncated });
        } finally {
          if (completed) for (const { handle } of collected) unclaimed.delete(handle);
          await Promise.all(
            [result, nodes, metadataHandle, ...unclaimed].map(async (handle) => {
              try {
                await handle?.dispose();
              } catch {
                // Release every acquired handle without replacing the observation error.
              }
            }),
          );
        }
      },
      (items) => {
        for (const { handle } of items) void handle.dispose().catch(() => undefined);
      },
      (items, frame) => {
        this.checkDocument(documentId);
        output.truncated ||= "truncated" in items && Boolean(items.truncated);
        for (const { handle, metadata } of items) {
          const ref = `${prefix}:e${output.length + 1}`;
          this.refs.set(ref, { handle, documentId, frame, sensitive: metadata.sensitive });
          output.push({ ref, metadata });
          if (metadata.kind) {
            mediaLimits[metadata.kind]--;
            seenMedia.push(`${metadata.kind}:${metadata.url}`);
          }
        }
      },
      () => output.length >= cap,
    );
    output.warnings = frames.warnings;
    return output;
  }

  /** A stalled auxiliary frame must not keep the page's serial queue occupied. */
  private async observeFrames<T>(
    read: (frame: Frame) => Promise<T>,
    disposeLate?: (value: T) => void,
    accept?: (value: T, frame: Frame) => void,
    stop?: () => boolean,
  ): Promise<{ values: T[]; warnings: string[] }> {
    const deadline = Date.now() + OBSERVATION_BUDGET_MS;
    const values: T[] = [];
    const warnings: string[] = [];
    const mainFrame = this.page.mainFrame();
    const frames = [mainFrame, ...this.page.frames().filter((frame) => frame !== mainFrame)];
    for (const [index, frame] of frames.entries()) {
      if (stop?.()) break;
      const isMain = frame === mainFrame;
      this.checkActive();
      if (Date.now() >= deadline) {
        warnings.push("remaining frames exceeded the observation budget");
        break;
      }
      const budget = Math.min(
        isMain ? MAIN_FRAME_BUDGET_MS : CHILD_FRAME_BUDGET_MS,
        deadline - Date.now(),
      );
      const label = isMain ? "main frame" : `child frame ${index}`;
      try {
        let value: T;
        if (isMain) {
          value = await observeWithin(read(frame), budget, label, disposeLate);
        } else {
          if (this.childReads.has(frame)) {
            warnings.push(`${label} has not finished its earlier observation`);
            continue;
          }
          const token = {};
          let expired = false;
          this.childReads.set(frame, token);
          const pending = (async () => {
            const element = await frame.frameElement();
            if (!element) return undefined;
            let visible: boolean;
            try {
              visible = await element.evaluate((node) => {
                const rect = node.getBoundingClientRect();
                const style = getComputedStyle(node);
                return (
                  rect.width > 0 &&
                  rect.height > 0 &&
                  style.display !== "none" &&
                  style.visibility !== "hidden"
                );
              });
            } finally {
              await element.dispose();
            }
            if (!visible || expired || this.disposed || this.childReads.get(frame) !== token)
              return undefined;
            return { value: await read(frame) };
          })();
          const clear = () => {
            if (this.childReads.get(frame) === token) this.childReads.delete(frame);
          };
          void pending.then(clear, clear);
          const observed = await observeWithin(pending, budget, label, (late) => {
            if (late) disposeLate?.(late.value);
          }).finally(() => {
            expired = true;
          });
          if (!observed) continue;
          value = observed.value;
        }
        try {
          this.checkActive();
          accept?.(value, frame);
        } catch (error) {
          disposeLate?.(value);
          throw error;
        }
        values.push(value);
      } catch (error) {
        this.checkActive();
        if (isMain) throw error;
        warnings.push(`${label}: ${message(error)}`);
      }
    }
    return { values, warnings };
  }

  private async resolve(ref: string): Promise<RefRecord> {
    this.checkActive();
    const record = this.refs.get(ref);
    if (!record || record.documentId !== this.documentId() || !(await this.connected(record))) {
      throw new DriverError(
        "STALE_SNAPSHOT",
        `unknown or detached ref ${ref}; take a new snapshot`,
      );
    }
    if (record.sensitive) throw new DriverError("NEEDS_HUMAN", "This field requires human input.");
    return record;
  }

  private async connected(record: RefRecord): Promise<boolean> {
    try {
      return (
        !record.frame.detached &&
        (await record.handle.evaluate(
          (element) => element.isConnected && element.ownerDocument === document,
        ))
      );
    } catch {
      return false;
    }
  }

  private async capture(handle?: ElementHandle<Element>): Promise<BrowserImageData> {
    this.checkActive();
    // Electron can capture the rendered viewport even when JS/DOM evaluation
    // stalls. Do not put that recovery path behind another page.evaluate().
    if (!handle && this.options.captureScreenshot)
      return this.options.captureScreenshot({ maxDim: MAX_IMAGE_DIM });
    if (handle) await handle.scrollIntoView();
    const viewport = await this.page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
      x: scrollX,
      y: scrollY,
      dpr: devicePixelRatio,
    }));
    let region: PuppeteerScreenshotRequest["region"];
    if (handle) {
      const box = await handle.boundingBox();
      if (!box) throw new Error("referenced element has no visible box");
      const x = Math.max(0, box.x),
        y = Math.max(0, box.y);
      region = {
        x,
        y,
        width: Math.min(viewport.width, box.x + box.width) - x,
        height: Math.min(viewport.height, box.y + box.height) - y,
      };
      if (region.width <= 0 || region.height <= 0)
        throw new Error("referenced element is outside the viewport");
    }
    this.checkActive();
    if (this.options.captureScreenshot) {
      return this.options.captureScreenshot({ region, maxDim: MAX_IMAGE_DIM });
    }
    const area = region ?? { x: 0, y: 0, width: viewport.width, height: viewport.height };
    const base64 = await this.page.screenshot({
      encoding: "base64",
      type: "jpeg",
      quality: 80,
      // The clip is already inside the viewport. Puppeteer 23's additional
      // viewport intersection drops clip.scale, so keep its clipping step off.
      captureBeyondViewport: true,
      clip: {
        ...area,
        x: area.x + viewport.x,
        y: area.y + viewport.y,
        scale: Math.min(1, MAX_IMAGE_DIM / (Math.max(area.width, area.height) * viewport.dpr)),
      },
    });
    return { ok: true, base64, mediaType: "image/jpeg" };
  }

  private async textState(): Promise<TextState> {
    this.checkActive();
    return this.page.evaluate(READ_PAGE_STATE_EXPRESSION) as Promise<TextState>;
  }

  private releaseRefs(): void {
    for (const { handle } of this.refs.values()) void handle.dispose().catch(() => undefined);
    this.refs.clear();
  }

  private documentId(): string {
    return `${this.namespace}:document:${this.generation}`;
  }
  private checkActive(): void {
    if (
      this.disposed ||
      this.page.isClosed() ||
      this.options.signal?.aborted ||
      this.options.inputSignal?.()?.aborted ||
      this.options.isActive?.() === false
    ) {
      throw new DriverError(
        this.page.isClosed() ? "TARGET_CLOSED" : "BLOCKED",
        "browser control lease has ended",
      );
    }
  }
  private checkDocument(before: string): void {
    this.checkActive();
    if (before !== this.documentId())
      throw new DriverError(
        "NAVIGATION",
        "the page or a frame navigated; observe the new document",
      );
  }
  private cancelled(): BrowserResult {
    return {
      ok: false,
      code: "BLOCKED",
      retryable: false,
      detail: "the run that requested this browser action was stopped",
    };
  }
  private stale(ref: string): BrowserResult {
    return {
      ok: false,
      code: "STALE_SNAPSHOT",
      retryable: true,
      staleRef: true,
      documentId: this.documentId(),
      detail: `ref ${ref} is no longer attached; take a new snapshot`,
    };
  }
  private failure(error: unknown, before?: string): BrowserResult {
    if (this.disposed || this.page.isClosed() || this.options.isActive?.() === false) {
      return {
        ok: false,
        code: this.page.isClosed() ? "TARGET_CLOSED" : "BLOCKED",
        retryable: false,
        detail: "browser control lease has ended",
      };
    }
    if (before && before !== this.documentId() && !this.disposed)
      return {
        ok: false,
        code: "NAVIGATION",
        retryable: true,
        documentChanged: true,
        documentId: this.documentId(),
        detail: "the page or a frame navigated; observe the new document",
      };
    const code =
      error instanceof DriverError
        ? error.code
        : /detached|not attached/i.test(message(error))
          ? "STALE_SNAPSHOT"
          : (error instanceof Error && error.name === "TimeoutError") ||
              /timeout|timed out/i.test(message(error))
            ? "TIMEOUT"
            : "FAILED";
    return {
      ok: false,
      code,
      retryable: code === "STALE_SNAPSHOT",
      staleRef: code === "STALE_SNAPSHOT" || undefined,
      documentId: this.documentId(),
      detail: message(error),
    };
  }
  /** Bounded wait for the window `load` event; anything else is "not confirmed". */
  private async awaitLoad(): Promise<"complete" | "loading"> {
    const timeout = this.options.navigationLoadTimeoutMs ?? NAVIGATION_LOAD_TIMEOUT_MS;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    this.abort.signal.addEventListener("abort", cancel, { once: true });
    try {
      const loaded = await observeWithin(
        this.page.waitForFunction(pageLoadComplete, {
          polling: 100,
          timeout,
          signal: controller.signal,
        }),
        timeout,
        "page load",
        (handle) => void handle.dispose().catch(() => undefined),
      );
      void loaded.dispose().catch(() => undefined);
      return "complete";
    } catch {
      return "loading";
    } finally {
      controller.abort();
      this.abort.signal.removeEventListener("abort", cancel);
    }
  }

  /** Best-effort DOM check for library captures, whose pixels are not inspected. */
  private async looksBlank(): Promise<boolean | undefined> {
    try {
      return await observeWithin(this.page.evaluate(pageLooksBlank), 1_000, "render check");
    } catch {
      return undefined;
    }
  }

  private success(before: string): BrowserResult {
    const documentId = this.documentId();
    return {
      ok: true,
      code: documentId === before ? "OK" : "NAVIGATION",
      documentId,
      documentChanged: documentId !== before,
    };
  }
  private async title(): Promise<string | undefined> {
    try {
      return await observeWithin(this.page.title(), 2_000, "page title");
    } catch {
      return undefined;
    }
  }
  private enqueue<T>(action: (scope: ActionScope) => Promise<T>): Promise<T> {
    const generation = this.cancelGeneration;
    const input = this.options.inputSignal?.();
    const signals = [this.abort.signal, this.cancelWaits.signal];
    if (input) signals.push(input);
    const signal = AbortSignal.any(signals);
    const cancelled = () => this.cancelGeneration !== generation || input?.aborted === true;
    const scope: ActionScope = {
      signal,
      cancelled,
      check: () => {
        if (cancelled()) throw new DriverError("BLOCKED", "browser action was cancelled");
      },
    };
    const dialogs = this.options.dialogs;
    const run = () => {
      if (dialogs) scope.check();
      return action(scope);
    };
    const queue = () => {
      const pending = this.tail.then(run, run);
      this.tail = pending.catch(() => undefined);
      return pending;
    };
    return dialogs ? dialogs.interruptible(queue) : queue();
  }
}

interface ActionScope {
  /** Aborts when the driver is disposed or this action is cancelled. */
  signal: AbortSignal;
  cancelled(): boolean;
  check(): void;
}

class DriverError extends Error {
  constructor(
    readonly code: NonNullable<BrowserResult["code"]>,
    detail: string,
  ) {
    super(detail);
  }
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
