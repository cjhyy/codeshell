import { describe, expect, mock, test } from "bun:test";
import {
  browserObserveTool,
  browserActTool,
  browserActToolDef,
  browserNavigateTool,
  isBrowserAutomationAvailable,
} from "./browser-tools.js";
import type { BrowserBridge } from "../browser-bridge.js";
import type { ToolContext } from "../context.js";
import { browserActionBridge } from "../../protocol/browser-action.js";

function ctxWith(bridge?: Partial<BrowserBridge>): ToolContext {
  return { browser: bridge as BrowserBridge | undefined } as unknown as ToolContext;
}

/** ctx whose model is vision-capable (Anthropic claude) so image/vision modes run. */
function ctxVision(bridge?: Partial<BrowserBridge>): ToolContext {
  return {
    browser: bridge as BrowserBridge | undefined,
    llmConfig: { provider: "anthropic", providerKind: "anthropic", model: "claude-sonnet-4-6" },
  } as unknown as ToolContext;
}

describe("browser tools — host without a browser bridge", () => {
  test("every tool degrades with a clear error, never throws", async () => {
    const ctx = ctxWith(undefined);
    for (const out of [
      await browserObserveTool({}, ctx),
      await browserObserveTool({ mode: "read" }, ctx),
      await browserObserveTool({ mode: "extract" }, ctx),
      await browserActTool({ action: "click", ref: "e1" }, ctx),
      await browserActTool({ action: "set_value", ref: "e1", text: "x" }, ctx),
      await browserActTool({ action: "select", ref: "e1", value: "a" }, ctx),
      await browserActTool({ action: "press_key", key: "Enter" }, ctx),
      await browserActTool({ action: "hover", ref: "e1" }, ctx),
      await browserActTool({ action: "scroll", direction: "down" }, ctx),
      await browserActTool({ action: "wait" }, ctx),
      await browserNavigateTool({ url: "https://x.com" }, ctx),
    ]) {
      expect(out).toContain("not available");
    }
    expect(isBrowserAutomationAvailable(ctx)).toBe(false);
  });
});
describe("browser_observe", () => {
  test.each([
    ["openai/gpt-6.1-sol", true, true],
    ["future/unknown-model", true, true],
    ["openai/gpt-5.6-sol", false, false],
    ["openai/gpt-5.6-sol", undefined, true],
    ["future/unknown-model", undefined, false],
  ] as const)(
    "image, vision and timeout fallback use current model capability for %s",
    async (model, configured, allowed) => {
      for (const mode of ["image", "vision", "snapshot"]) {
        const screenshot = mock(async () => ({ ok: true, base64: "QUJD", mediaType: "image/png" }));
        const fetchImages = mock(async () => [
          { ok: true, base64: "QUJD", mediaType: "image/png", ref: "img1" },
        ]);
        const ctx = {
          ...ctxWith({
            screenshot,
            fetchImages,
            snapshot: async () => ({
              code: "TIMEOUT" as const,
              detail: "timed out",
              url: "",
              elements: [],
            }),
          }),
          llmConfig: {
            provider: "openrouter",
            providerKind: "openrouter",
            model,
            supportsVision: configured,
          },
        } as ToolContext;
        const out = await browserObserveTool({ mode, refs: ["img1"] }, ctx);
        expect(typeof out).toBe(allowed ? "object" : "string");
        expect(fetchImages).toHaveBeenCalledTimes(allowed && mode === "image" ? 1 : 0);
        expect(screenshot).toHaveBeenCalledTimes(allowed && mode !== "image" ? 1 : 0);
      }
    },
  );

  test("model replacement and same-model capability updates affect the next observation", async () => {
    const screenshot = mock(async () => ({ ok: true, base64: "QUJD", mediaType: "image/png" }));
    const ctx = {
      ...ctxWith({ screenshot }),
      llmConfig: {
        provider: "openrouter",
        model: "openai/gpt-6.1-sol",
        supportsVision: true,
      },
    } as ToolContext;
    expect(typeof (await browserObserveTool({ mode: "vision" }, ctx))).toBe("object");
    ctx.llmConfig = { provider: "openrouter", model: "openai/gpt-5.6-sol", supportsVision: false };
    expect(await browserObserveTool({ mode: "vision" }, ctx)).toContain("不支持视觉");
    ctx.llmConfig = { ...ctx.llmConfig, supportsVision: true };
    expect(typeof (await browserObserveTool({ mode: "vision" }, ctx))).toBe("object");
    expect(screenshot).toHaveBeenCalledTimes(2);
  });

  test.each(["snapshot", "read", "extract"])(
    "%s timeout falls back once without replaying actions",
    async (mode) => {
      const failed = {
        ok: false,
        code: "TIMEOUT" as const,
        detail: "page did not respond",
        url: "https://example.test",
        elements: [],
        text: "",
        links: [],
        images: [],
        videos: [],
      };
      const screenshot = mock(async () => ({ ok: true, base64: "QUJD", mediaType: "image/png" }));
      const snapshot = mock(async () => failed);
      const navigate = mock(async () => ({ ok: true }));
      const out = await browserObserveTool(
        { mode },
        ctxVision({
          snapshot,
          readContent: async () => failed,
          extractLinks: async () => failed,
          screenshot,
          navigate,
        }),
      );
      expect(typeof out).toBe("object");
      if (typeof out === "object") {
        expect(out.result).toContain("structured read is incomplete");
        expect(out.result).toContain("No action was retried");
        expect(out.contentBlocks).toHaveLength(1);
      }
      expect(screenshot).toHaveBeenCalledTimes(1);
      expect(navigate).not.toHaveBeenCalled();
      if (mode === "snapshot") expect(snapshot).toHaveBeenCalledTimes(1);
    },
  );

  test("fallback respects vision, opt-out, cancellation and policy/target failures", async () => {
    const screenshot = mock(async () => ({ ok: true, base64: "QUJD", mediaType: "image/png" }));
    for (const code of ["BLOCKED", "NEEDS_HUMAN", "TARGET_CLOSED", "FAILED"] as const) {
      await browserObserveTool(
        {},
        ctxVision({
          screenshot,
          snapshot: async () => ({ code, detail: "unavailable", url: "", elements: [] }),
        }),
      );
    }
    const snapshot = async () => ({
      code: "TIMEOUT" as const,
      detail: "timed out",
      url: "",
      elements: [],
    });
    await browserObserveTool({}, ctxWith({ screenshot, snapshot }));
    await browserObserveTool({ fallback: "none" }, ctxVision({ screenshot, snapshot }));
    await browserObserveTool(
      {},
      { ...ctxVision({ screenshot, snapshot }), signal: AbortSignal.abort() },
    );
    expect(screenshot).not.toHaveBeenCalled();
  });

  test("fallback failure preserves the original timeout without retry loops", async () => {
    const screenshot = mock(async () => {
      throw new Error("capture failed");
    });
    const out = await browserObserveTool(
      {},
      ctxVision({
        snapshot: async () => ({
          code: "TIMEOUT",
          detail: "original timeout",
          url: "",
          elements: [],
        }),
        screenshot,
      }),
    );
    expect(out).toContain("original timeout");
    expect(out).toContain("Screenshot fallback unavailable");
    expect(screenshot).toHaveBeenCalledTimes(1);
  });

  test("a hung screenshot fallback has its own deadline", async () => {
    const screenshot = mock(() => new Promise<never>(() => {}));
    const started = Date.now();
    const out = await browserObserveTool(
      {},
      ctxVision({
        snapshot: async () => ({
          code: "TIMEOUT",
          detail: "original timeout",
          url: "",
          elements: [],
        }),
        screenshot,
      }),
    );
    expect(out).toContain("screenshot fallback timed out");
    expect(Date.now() - started).toBeLessThan(6500);
    expect(screenshot).toHaveBeenCalledTimes(1);
  }, 7000);

  test("cancelling a pending fallback returns promptly and discards late images", async () => {
    const controller = new AbortController();
    const screenshot = mock(() => {
      controller.abort();
      return new Promise<never>(() => {});
    });
    const out = await browserObserveTool(
      {},
      {
        ...ctxVision({
          snapshot: async () => ({
            code: "TIMEOUT",
            detail: "original timeout",
            url: "",
            elements: [],
          }),
          screenshot,
        }),
        signal: controller.signal,
      },
    );
    expect(typeof out).toBe("string");
    expect(out).toContain("original timeout");
    expect(screenshot).toHaveBeenCalledTimes(1);
  });
  test("partial frame observations preserve usable content without claiming a complete read", async () => {
    const warnings = ["child frame 1 did not respond within 2000ms"];
    const ctx = ctxWith({
      snapshot: async () => ({
        url: "https://example.com",
        elements: [{ ref: "e1", role: "button", name: "Visible action" }],
        warnings,
      }),
      readContent: async () => ({
        ok: true,
        url: "https://example.com",
        text: "Visible content",
        done: true,
        warnings,
      }),
      extractLinks: async () => ({
        ok: true,
        url: "https://example.com",
        links: [],
        images: [],
        videos: [],
        warnings,
      }),
    });
    for (const mode of ["snapshot", "read", "extract"]) {
      const out = await browserObserveTool({ mode }, ctx);
      expect(out).toContain("Observation incomplete");
      expect(out).toContain("child frame 1");
      expect(out).not.toContain("Read: complete");
    }
    expect(await browserObserveTool({ mode: "snapshot" }, ctx)).toContain("Visible action");
    expect(await browserObserveTool({ mode: "read" }, ctx)).toContain("Visible content");
  });

  test("canvas read does not equate complete DOM text with the end of its contents", async () => {
    const out = await browserObserveTool(
      { mode: "read" },
      ctxWith({
        readContent: async () => ({
          ok: true,
          url: "https://example.com",
          text: "Table toolbar",
          done: true,
          scroll: {
            x: 0,
            y: 0,
            maxX: 0,
            maxY: 0,
            viewportWidth: 800,
            viewportHeight: 600,
            atTop: false,
            atEnd: false,
            target: "canvas",
            positionKnown: false,
          },
        }),
      }),
    );
    expect(out).toContain("canvas position unknown");
    expect(out).toContain("use vision and scroll");
    expect(out).not.toContain("0/0 (end)");
  });
  test("snapshot renders url/title + element list; surfaces needsHuman", async () => {
    const ctx = ctxWith({
      snapshot: async () => ({
        url: "https://shop.example/login",
        title: "登录",
        elements: [
          { ref: "e1", role: "textbox", name: "账号" },
          { ref: "e2", role: "textbox", name: "password", sensitive: true },
        ],
        needsHuman: "login required",
      }),
    });
    const out = await browserObserveTool({}, ctx); // default mode = snapshot
    expect(out).toContain("https://shop.example/login");
    expect(out).toContain("e1");
    expect(out).toContain("[sensitive]");
    expect(out).toContain("login required");
  });

  test("manual input is a field instruction, not a page handoff", async () => {
    const out = await browserObserveTool(
      {},
      ctxWith({
        snapshot: async () => ({
          url: "about:blank",
          elements: [
            { ref: "e1", role: "textbox", name: "Name" },
            {
              ref: "e2",
              role: "textbox",
              name: "Code",
              requiresHumanInput: true,
              value: "fixture-private",
            },
          ],
        }),
      }),
    );
    expect(out).toContain('[ref=e1] textbox "Name"');
    expect(out).toContain('[ref=e2] textbox "Code" [sensitive] [human input required]');
    expect(out).not.toContain("fixture-private");
    expect(out).not.toContain("please complete it in the browser window");
  });

  test("snapshot reports operational failures without asking for human takeover", async () => {
    const ctx = ctxWith({
      snapshot: async () => ({
        url: "",
        elements: [],
        detail: "background browser target limit reached",
      }),
    });
    const out = await browserObserveTool({}, ctx);
    expect(out).toBe("Error: background browser target limit reached");
    expect(out).not.toContain("please complete");
  });

  test("read returns cleaned page text", async () => {
    const ctx = ctxWith({
      readContent: async () => ({
        ok: true,
        url: "u",
        title: "t",
        text: "article body",
        truncated: false,
      }),
    });
    expect(await browserObserveTool({ mode: "read" }, ctx)).toContain("article body");
  });

  test("read forwards the opaque cursor and exposes deterministic continuation", async () => {
    let received: unknown;
    const ctx = ctxWith({
      readContent: async (options) => {
        received = options;
        return {
          ok: true,
          url: "u",
          text: "next chunk",
          cursor: "cursor-1",
          nextCursor: "cursor-2",
          done: false,
          contentHash: "hash",
        };
      },
    });

    const out = await browserObserveTool(
      { mode: "read", cursor: "cursor-1", max_chars: 4000 },
      ctx,
    );

    expect(received).toEqual({ cursor: "cursor-1", maxChars: 4000 });
    expect(out).toContain("nextCursor: cursor-2");
    expect(out).toContain("next chunk");
  });

  test("extract lists links/images/videos", async () => {
    const ctx = ctxWith({
      extractLinks: async () => ({
        ok: true,
        url: "u",
        links: [{ text: "home", url: "https://x/home" }],
        images: [{ url: "https://x/a.png", alt: "a" }],
        videos: [{ url: "https://x/v.mp4" }],
      }),
    });
    const out = await browserObserveTool({ mode: "extract" }, ctx);
    expect(out).toContain("https://x/home");
    expect(out).toContain("https://x/a.png");
    expect(out).toContain("https://x/v.mp4");
  });

  test("unknown mode errors", async () => {
    const ctx = ctxWith({ snapshot: async () => ({ url: "u", elements: [] }) });
    expect(await browserObserveTool({ mode: "bogus" }, ctx)).toContain("unknown observe mode");
  });

  test("image: non-vision model is refused, never fetches pixels", async () => {
    let fetched = false;
    const ctx = ctxWith({
      fetchImages: async () => {
        fetched = true;
        return [];
      },
    }); // no llmConfig → non-vision
    const out = await browserObserveTool({ mode: "image", refs: ["img1"] }, ctx);
    expect(out).toContain("不支持视觉");
    expect(fetched).toBe(false); // gate prevents fetching
  });

  test("image: vision model returns image content blocks", async () => {
    const ctx = ctxVision({
      fetchImages: async (refs) =>
        refs.map((ref) => ({ ok: true, base64: "QUJD", mediaType: "image/jpeg", ref })),
    });
    const out = await browserObserveTool({ mode: "image", refs: ["img1", "img2"] }, ctx);
    expect(typeof out).toBe("object");
    if (typeof out === "object" && "contentBlocks" in out) {
      expect(out.contentBlocks).toHaveLength(2);
      expect(out.contentBlocks![0]).toMatchObject({
        type: "image",
        source: { type: "base64", media_type: "image/jpeg" },
      });
    }
  });

  test("image: refs that name no image are left out of the request", async () => {
    const fetchImages = mock(async (refs: string[]) =>
      refs.map((ref) => ({ ok: true, base64: "QUJD", mediaType: "image/jpeg", ref })),
    );
    const ctx = ctxVision({ fetchImages });
    await browserObserveTool({ mode: "image", refs: ["img1", 2, null] }, ctx);
    expect(fetchImages).toHaveBeenCalledWith(["img1"]);
  });

  test("image: requires refs", async () => {
    const ctx = ctxVision({ fetchImages: async () => [] });
    expect(await browserObserveTool({ mode: "image" }, ctx)).toContain("refs is required");
  });

  test("image: all-fail reports details", async () => {
    const ctx = ctxVision({
      fetchImages: async () => [{ ok: false, ref: "img1", detail: "fetch 403" }],
    });
    const out = await browserObserveTool({ mode: "image", refs: ["img1"] }, ctx);
    expect(out).toContain("no images loaded");
    expect(out).toContain("403");
  });

  test("vision: non-vision model refused", async () => {
    const ctx = ctxWith({
      screenshot: async () => ({ ok: true, base64: "x", mediaType: "image/jpeg" }),
    });
    expect(await browserObserveTool({ mode: "vision" }, ctx)).toContain("不支持视觉");
  });

  test("vision: vision model returns a screenshot block", async () => {
    const ctx = ctxVision({
      screenshot: async () => ({ ok: true, base64: "QUJD", mediaType: "image/jpeg" }),
    });
    const out = await browserObserveTool({ mode: "vision" }, ctx);
    expect(typeof out).toBe("object");
    if (typeof out === "object" && "contentBlocks" in out)
      expect(out.contentBlocks![0]).toMatchObject({ type: "image" });
  });
});

describe("slow-page actions", () => {
  test("a request for images or tabs that ended without a list says why", async () => {
    const ended = { ok: false, code: "TIMEOUT", detail: "the request ended" };
    const ctx = ctxVision(browserActionBridge(async <T>() => ended as T));
    for (const out of [
      await browserObserveTool({ mode: "image", refs: ["img1"] }, ctx),
      await browserActTool({ action: "list_tabs" }, ctx),
    ])
      expect(out).toStartWith("Error: the request ended\n[TIMEOUT]");
  });

  test("targeted wait forwards the condition and cannot claim the whole page is ready", async () => {
    const waitForLoad = mock(async () => ({ ok: true }));
    const out = await browserActTool(
      { action: "wait", text: "Loaded", selector: "#results", state: "visible", timeout_ms: 1000 },
      ctxWith({ waitForLoad }),
    );
    expect(waitForLoad).toHaveBeenCalledWith(1000, {
      selector: "#results",
      text: "Loaded",
      state: "visible",
    });
    expect(out).toContain("Requested condition met");
    expect(out).not.toContain("Page ready");
  });

  test("invalid waits never reach the driver", async () => {
    const waitForLoad = mock(async () => ({ ok: true }));
    for (const args of [
      { text: " " },
      { selector: 123 },
      { state: "hidden" },
      { text: "ready", state: "invalid" },
      { timeout_ms: 0 },
      { timeout_ms: NaN },
    ]) {
      expect(
        await browserActTool({ action: "wait", ...args }, ctxWith({ waitForLoad })),
      ).toStartWith("Error:");
    }
    expect(waitForLoad).not.toHaveBeenCalled();
  });

  test.each(["click", "set_value", "select", "press_key", "hover"])(
    "%s timeout does not repeat an uncertain write",
    async (action) => {
      const write = mock(async () => ({
        ok: false,
        code: "TIMEOUT" as const,
        detail: "input timed out",
      }));
      const out = await browserActTool(
        { action, ref: "e1", text: "hello", value: "one", key: "Enter" },
        ctxWith({ click: write, type: write, selectOption: write, pressKey: write, hover: write }),
      );
      expect(out).toContain("Action outcome is unknown");
      expect(out).toContain("verify whether it already succeeded");
      expect(write).toHaveBeenCalledTimes(1);
    },
  );
});

describe("browser_act", () => {
  test("a stop between batch steps reports the completed prefix and sends no further input", async () => {
    const stop = new AbortController();
    const calls: string[] = [];
    const ctx = ctxWith({
      click: async (ref) => {
        calls.push(ref);
        stop.abort();
        return { ok: true };
      },
    });
    const result = await browserActTool(
      {
        action: "steps",
        steps: [
          { action: "click", ref: "a" },
          { action: "click", ref: "b" },
        ],
      },
      { ...ctx, signal: stop.signal },
    );
    expect(result).toContain("1/2");
    expect(calls).toEqual(["a"]);
  });
  test("click ok / stale", async () => {
    expect(
      await browserActTool(
        { action: "click", ref: "e3" },
        ctxWith({ click: async () => ({ ok: true }) }),
      ),
    ).toContain("Clicked e3");
    const stale = await browserActTool(
      { action: "click", ref: "e9" },
      ctxWith({ click: async () => ({ ok: false, staleRef: true }) }),
    );
    expect(stale).toContain("no longer valid");
  });

  test("set_value validates ref + text", async () => {
    const ctx = ctxWith({ type: async () => ({ ok: true }) });
    expect(await browserActTool({ action: "set_value", text: "hi" }, ctx)).toContain("ref is required");
    expect(await browserActTool({ action: "set_value", ref: "e1" }, ctx)).toContain("text is required");
    expect(await browserActTool({ action: "set_value", ref: "e1", text: "hi" }, ctx)).toContain(
      "Typed into e1",
    );
  });

  test("publishes and accepts canonical edit actions without executing the retired type alias", async () => {
    const actions = (browserActToolDef.inputSchema.properties as Record<
      string, { enum?: string[] }
    >).action.enum;
    expect(actions).toContain("set_value");
    expect(actions).toContain("type_text");
    expect(actions).not.toContain("type");
    const type = mock(async (_ref: string, _text: string) => ({ ok: true }));
    const insertText = mock(async (_ref: string, _text: string) => ({ ok: true }));
    const switchTab = mock(async () => ({ ok: true }));
    const ctx = ctxWith({ type, insertText, switchTab });
    expect(await browserActTool({ action: "type", tabId: "another", ref: "e1", text: "old" }, ctx))
      .toContain("unknown action");
    expect(switchTab).not.toHaveBeenCalled();
    expect(type).not.toHaveBeenCalled();
    expect(await browserActTool({ action: "set_value", ref: "e1", text: "" }, ctx))
      .toBe("Typed into e1");
    expect(await browserActTool({ action: "type_text", ref: "e2", text: "literal" }, ctx))
      .toBe("Inserted text into e2");
    expect(type.mock.calls).toEqual([["e1", ""]]);
    expect(insertText.mock.calls).toEqual([["e2", "literal"]]);
  });

  test("includes a successful driver's detail in the tool result", async () => {
    const note = "focus moved to the next field";
    const ctx = ctxWith({
      click: async () => ({ ok: true, detail: note }),
      type: async () => ({ ok: true, detail: note }),
      pressKey: async () => ({ ok: true, detail: note }),
    });
    expect(await browserActTool({ action: "click", ref: "e1" }, ctx)).toBe(`Clicked e1 — ${note}`);
    expect(await browserActTool({ action: "set_value", ref: "e1", text: "x" }, ctx)).toBe(
      `Typed into e1 — ${note}`,
    );
    expect(await browserActTool({ action: "press_key", ref: "e1" }, ctx)).toBe(
      `Pressed Enter — ${note}`,
    );
  });

  test("select reports match / passes value", async () => {
    const ctx = ctxWith({
      selectOption: async (_ref, v) => ({ ok: true, detail: `selected "${v}"` }),
    });
    expect(await browserActTool({ action: "select", ref: "e1", value: "中国" }, ctx)).toContain(
      "中国",
    );
  });

  test("press_key defaults to Enter", async () => {
    let got = "";
    const ctx = ctxWith({
      pressKey: async (k) => {
        got = k;
        return { ok: true };
      },
    });
    expect(await browserActTool({ action: "press_key" }, ctx)).toContain("Pressed Enter");
    expect(got).toBe("Enter");
  });

  test("hover ok", async () => {
    expect(
      await browserActTool(
        { action: "hover", ref: "e2" },
        ctxWith({ hover: async () => ({ ok: true }) }),
      ),
    ).toContain("Hovered e2");
  });

  test("scroll validates direction", async () => {
    const ctx = ctxWith({ scroll: async () => ({ ok: true }) });
    expect(await browserActTool({ action: "scroll", direction: "sideways" }, ctx)).toContain(
      "must be 'up' or 'down'",
    );
    expect(await browserActTool({ action: "scroll", direction: "down" }, ctx)).toContain(
      "Scrolled down",
    );
  });

  test("scroll surfaces structured NO_PROGRESS instead of claiming success", async () => {
    const out = await browserActTool(
      { action: "scroll", direction: "down" },
      ctxWith({
        scroll: async () => ({
          ok: false,
          code: "NO_PROGRESS",
          retryable: false,
          detail: "already at the end of the page",
        }),
      }),
    );
    expect(out).toContain("[NO_PROGRESS]");
    expect(out).toContain("already at the end");
  });

  test("wait ready", async () => {
    expect(
      await browserActTool(
        { action: "wait", timeout_ms: 5000 },
        ctxWith({ waitForLoad: async () => ({ ok: true }) }),
      ),
    ).toContain("Page ready");
  });

  test("unknown action errors", async () => {
    expect(await browserActTool({ action: "teleport" }, ctxWith({}))).toContain("unknown action");
  });

  test("list_tabs renders open tabs with active marker", async () => {
    const ctx = ctxWith({
      listTabs: async () => [
        { tabId: "1", url: "https://a.com", title: "A", active: false },
        { tabId: "2", url: "https://b.com", title: "B", active: true },
      ],
    });
    const out = await browserActTool({ action: "list_tabs" }, ctx);
    expect(out).toContain("[1]");
    expect(out).toContain("[2] (active)");
    expect(out).toContain("https://b.com");
  });

  test("list_tabs says where each tab lives and which one the user is viewing", async () => {
    const ctx = ctxWith({
      listTabs: async () => [
        { tabId: "background", url: "", title: "", active: true, placement: "hidden" },
        {
          tabId: "7",
          url: "https://a.com",
          title: "A",
          active: false,
          placement: "panel",
          focused: true,
        },
        { tabId: "8", url: "https://b.com", title: "B", active: false, placement: "panel" },
        { tabId: "9", url: "https://c.com", title: "C", active: false, placement: "window" },
      ],
    });
    const out = await browserActTool({ action: "list_tabs" }, ctx);
    expect(out).toContain("[background] (active) (hidden, yours)");
    expect(out).toContain("[7] (panel, user is viewing) A — https://a.com");
    expect(out).toContain("[8] (panel) B — https://b.com");
    expect(out).toContain("[9] (separate window) C — https://c.com");
  });

  test("set_value writes the whole field through the browser bridge", async () => {
    const calls: Array<[string, string]> = [];
    const ctx = ctxWith({
      type: async (ref, text) => {
        calls.push([ref, text]);
        return { ok: true };
      },
    });
    expect(await browserActTool({ action: "set_value", ref: "e3", text: "hello" }, ctx)).toBe(
      "Typed into e3",
    );
    expect(calls).toEqual([["e3", "hello"]]);
    expect(await browserActTool({ action: "set_value", text: "x" }, ctx)).toContain(
      "ref is required",
    );
  });

  test("switch_tab requires tabId / reports success", async () => {
    const ctx = ctxWith({ switchTab: async () => ({ ok: true }) });
    expect(await browserActTool({ action: "switch_tab" }, ctx)).toContain("tabId is required");
    expect(await browserActTool({ action: "switch_tab", tabId: "3" }, ctx)).toContain(
      "Switched to tab 3",
    );
  });

  test("a reclaimed target is listed as closed and its stale action never executes", async () => {
    let clicked = false;
    const ctx = ctxWith({
      listTabs: async () => [
        {
          tabId: "5",
          url: "https://example.com/sheet",
          title: "Sheet",
          active: false,
          status: "closed",
        },
      ],
      switchTab: async () => ({
        ok: false,
        code: "TARGET_CLOSED",
        detail:
          "Target closed after inactivity. Use browser_navigate to reopen https://example.com/sheet and re-observe.",
      }),
      click: async () => {
        clicked = true;
        return { ok: true };
      },
    });
    expect(await browserActTool({ action: "list_tabs" }, ctx)).toContain(
      "closed; old refs expired",
    );
    expect(await browserActTool({ action: "click", ref: "e1", tabId: "5" }, ctx)).toContain(
      "Use browser_navigate",
    );
    expect(clicked).toBe(false);
  });

  test("tabId on a normal action switches first, then acts", async () => {
    const order: string[] = [];
    const ctx = ctxWith({
      switchTab: async (id) => {
        order.push(`switch:${id}`);
        return { ok: true };
      },
      click: async () => {
        order.push("click");
        return { ok: true };
      },
    });
    await browserActTool({ action: "click", ref: "e1", tabId: "5" }, ctx);
    expect(order).toEqual(["switch:5", "click"]);
  });

  test("tabId switch failure aborts the action", async () => {
    let clicked = false;
    const ctx = ctxWith({
      switchTab: async () => ({ ok: false, detail: "not found" }),
      click: async () => {
        clicked = true;
        return { ok: true };
      },
    });
    const out = await browserActTool({ action: "click", ref: "e1", tabId: "9" }, ctx);
    expect(out).toContain("could not switch to tab 9");
    expect(clicked).toBe(false);
  });
});

describe("browser_navigate", () => {
  test("navigates / requires url", async () => {
    const ctx = ctxWith({ navigate: async () => ({ ok: true }) });
    expect(await browserNavigateTool({}, ctx)).toContain("url is required");
    expect(await browserNavigateTool({ url: "https://x.com" }, ctx)).toBe(
      "Navigated to https://x.com",
    );
  });

  test("show selects where the page opens and rejects an unknown place", async () => {
    const seen: unknown[] = [];
    const ctx = ctxWith({
      navigate: async (_url, options) => {
        seen.push(options);
        return { ok: true };
      },
    });
    expect(await browserNavigateTool({ url: "https://x.com" }, ctx)).toBe(
      "Navigated to https://x.com",
    );
    expect(await browserNavigateTool({ url: "https://x.com", show: "panel" }, ctx)).toContain(
      "in the browser panel",
    );
    expect(await browserNavigateTool({ url: "https://x.com", show: "hidden" }, ctx)).toContain(
      "in your own background tab",
    );
    expect(seen).toEqual([undefined, { show: "panel" }, { show: "hidden" }]);
    expect(await browserNavigateTool({ url: "https://x.com", show: "tv" }, ctx)).toContain(
      "show must be",
    );
    expect(seen).toHaveLength(3);
  });

  test("reports the load state the driver observed", async () => {
    const loaded = await browserNavigateTool(
      { url: "https://x.com" },
      ctxWith({ navigate: async () => ({ ok: true, loadState: "complete" }) }),
    );
    expect(loaded).toContain("page loaded");
    expect(loaded).not.toContain("still loading");

    const loading = await browserNavigateTool(
      { url: "https://x.com" },
      ctxWith({ navigate: async () => ({ ok: true, loadState: "loading" }) }),
    );
    expect(loading).toContain("still loading");
    expect(loading).toContain("browser_act(wait)");
    expect(loading).not.toContain("page loaded");
  });

  test("a failed navigation is never reported as loaded", async () => {
    const out = await browserNavigateTool(
      { url: "https://x.com" },
      ctxWith({ navigate: async () => ({ ok: false, detail: "net::ERR_FAILED" }) }),
    );
    expect(out).toBe("Error: net::ERR_FAILED");
  });

  test("a navigation that timed out asks for a look at the page before retrying", async () => {
    const out = await browserNavigateTool(
      { url: "https://x.com" },
      ctxWith({ navigate: async () => ({ ok: false, code: "TIMEOUT", detail: "timed out" }) }),
    );
    expect(out).toStartWith("Error: timed out\n[TIMEOUT] Action outcome is unknown");
  });
});

describe("browser_observe vision — blank frame", () => {
  const image = { ok: true, base64: "AAAA", mediaType: "image/jpeg" };

  test("a blank viewport screenshot carries a wait hint, and still returns the image", async () => {
    const out = await browserObserveTool(
      { mode: "vision" },
      ctxVision({ screenshot: async () => ({ ...image, blank: true }) }),
    );
    expect(typeof out).toBe("object");
    const { result, contentBlocks } = out as { result: string; contentBlocks: unknown[] };
    expect(contentBlocks).toHaveLength(1);
    expect(result).toContain("[screenshot loaded]");
    expect(result).toContain("may not have rendered yet");
    expect(result).toContain("browser_act(wait)");
  });

  test("a rendered or unclassified screenshot has no hint", async () => {
    for (const blank of [false, undefined]) {
      const out = await browserObserveTool(
        { mode: "vision" },
        ctxVision({ screenshot: async () => ({ ...image, blank }) }),
      );
      expect((out as { result: string }).result).toBe("[screenshot loaded]");
    }
  });
});

describe("browser_act request_takeover", () => {
  test("reveals the exact runtime-owned page", async () => {
    let requested = 0;
    const ctx = ctxWith({
      requestHumanTakeover: async () => {
        requested += 1;
        return { ok: true, code: "NEEDS_HUMAN", detail: "same page shown" };
      },
    });

    const out = await browserActTool({ action: "request_takeover" }, ctx);

    expect(requested).toBe(1);
    expect(out).toContain("Browser control handed to the user");
    expect(out).toContain("same page shown");
  });

  test("does not claim a granted panel was revealed when only control was released", async () => {
    const detail =
      "Control of the granted BrowserPanel tab is released. Panel visibility is unchanged.";
    const out = await browserActTool(
      { action: "request_takeover" },
      ctxWith({ requestHumanTakeover: async () => ({ ok: true, detail }) }),
    );
    expect(out).toContain(detail);
    expect(out).not.toContain("is visible");
  });

  test("fails clearly when the host cannot reveal the runtime", async () => {
    const out = await browserActTool({ action: "request_takeover" }, ctxWith({}));
    expect(out).toContain("cannot reveal");
  });
});

test("a retired panel access action cannot select a tab through the optional tabId", async () => {
  const switchTab = mock(async () => ({ ok: true }));
  const out = await browserActTool(
    { action: "request_panel_access", tabId: "observed" },
    ctxWith({ switchTab }),
  );
  expect(out).toContain("unknown action");
  expect(switchTab).not.toHaveBeenCalled();
});

test("listing and selecting a panel tab uses the observed id and surfaces refusal", async () => {
  const switchTab = mock(async (tabId) =>
    tabId === "panel-tab"
      ? { ok: true }
      : { ok: false, detail: "The selected tab is no longer available" },
  );
  const ctx = ctxWith({
    listTabs: async () => [
      { tabId: "panel-tab", title: "Synthetic", url: "", active: false, placement: "panel", focused: true },
    ],
    switchTab,
  });
  expect(await browserActTool({ action: "list_tabs" }, ctx)).toContain("[panel-tab]");
  expect(switchTab).not.toHaveBeenCalled();
  expect(await browserActTool({ action: "switch_tab", tabId: "panel-tab" }, ctx)).toContain("re-observe");
  expect(await browserActTool({ action: "switch_tab", tabId: "gone" }, ctx)).toBe(
    "Error: The selected tab is no longer available",
  );
  expect(switchTab.mock.calls).toEqual([["panel-tab"], ["gone"]]);
});

describe("closed browser target guidance", () => {
  test("preserves the host's stop instruction without directing the model to another target", async () => {
    const detail =
      "The task window was closed. Stop browser actions until the user explicitly asks to reopen it.";
    const ctx = ctxWith({
      snapshot: async () => ({ code: "TARGET_CLOSED", detail, url: "", elements: [] }),
      listTabs: async () => [
        {
          tabId: "closed",
          url: "https://example.test",
          title: "Closed",
          active: false,
          status: "closed",
        },
      ],
    });
    const observation = await browserObserveTool({}, ctx);
    expect(observation).toContain(detail);
    expect(observation).not.toContain("choose a valid target");
    expect(observation).not.toContain("Reopen the intended URL only if needed");
    expect(await browserActTool({ action: "list_tabs" }, ctx)).not.toContain("navigate to reopen");
  });
});

describe("browser identity is visible to the model", () => {
  test("snapshot reports which browser identity the page is being viewed as", async () => {
    // The model previously could not see, let alone choose, whose login it was
    // browsing with. That is merely awkward for the built-in sandbox and
    // becomes a safety problem once an external browser can be attached: a
    // click in a throwaway partition and a click in the user's real Chrome
    // have very different consequences.
    const ctx = ctxWith({
      snapshot: async () => ({
        url: "https://github.com/settings",
        title: "Settings",
        elements: [{ ref: "e1", role: "button", name: "Delete" }],
        identity: { profileId: "p:my-project", sourceKind: "builtin-panel" },
      }),
    });
    const out = await browserObserveTool({}, ctx);
    expect(out).toContain("p:my-project");
  });

  test("browsing the user's own browser is called out, not just labelled", async () => {
    // A profile id alone does not tell the model that actions here are real.
    const ctx = ctxWith({
      snapshot: async () => ({
        url: "https://mail.example/inbox",
        elements: [],
        identity: {
          profileId: "u:personal",
          sourceKind: "attached-chrome",
          isUserBrowser: true,
        },
      }),
    });
    const out = await browserObserveTool({}, ctx);
    expect(out).toMatch(/user'?s own browser|real browser|真实浏览器/i);
  });

  test("a bridge that reports no identity still renders normally", async () => {
    // Older/simpler bridges (and every current test double) omit it.
    const ctx = ctxWith({
      snapshot: async () => ({ url: "https://x.example/", elements: [] }),
    });
    const out = await browserObserveTool({}, ctx);
    expect(out).toContain("https://x.example/");
    expect(out).not.toContain("undefined");
    expect(out).not.toContain("Identity");
  });
});

test("page dialogs are observed as page data and answered only with an explicit ref", async () => {
  const respondToDialog = mock(async () => ({ ok: true }));
  const ctx = ctxWith({
    snapshot: async () => ({
      url: "https://fixture.test",
      elements: [],
      dialog: {
        ref: "dialog-1",
        type: "confirm",
        message: "Fixture text",
        origin: "https://fixture.test",
      },
    }),
    respondToDialog,
  });
  expect(await browserObserveTool({}, ctx)).toContain('"ref":"dialog-1"');
  expect(respondToDialog).not.toHaveBeenCalled();
  expect(await browserActTool({ action: "accept_dialog" }, ctx)).toContain("Error");
  expect(
    await browserActTool({ action: "dismiss_dialog", ref: "dialog-1", text: "no" }, ctx),
  ).toContain("Error");
  expect(respondToDialog).not.toHaveBeenCalled();
  expect(await browserActTool({ action: "dismiss_dialog", ref: "dialog-1" }, ctx)).toContain(
    "Dialog answered",
  );
  expect(respondToDialog).toHaveBeenCalledWith("dialog-1", false, undefined);
});
