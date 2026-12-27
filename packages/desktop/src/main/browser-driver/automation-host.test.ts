import { PageDialogs } from "./page-dialogs.js";
import { describe, expect, test, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserBridge, BrowserElement } from "@cjhyy/code-shell-core";
import { createHtmlPreview, releaseHtmlPreviewOwner } from "../html-preview-protocol.js";
import {
  dispatchBrowserBridgeAction,
  handleBrowserAction,
  releaseGuest,
  type AutomationDeps,
} from "./automation-host";
import { captureElectronPage } from "./electron-screenshot.js";
import type { WebContents } from "electron";

// The host caches drivers by guest id; keep tests independent.
beforeEach(() => {
  releaseGuest(1);
  releaseGuest(2);
});

const guestElements = new WeakMap<WebContents, Array<Omit<BrowserElement, "ref">>>();

/** Minimal Electron target; browser behavior comes from the BrowserBridge seam. */
function fakeGuest(
  opts: {
    id?: number;
    url?: string;
    elements?: Array<Omit<BrowserElement, "ref">>;
    destroyed?: boolean;
    capturePage?: WebContents["capturePage"];
  } = {},
): WebContents {
  const guest = {
    id: opts.id ?? 1,
    once: () => undefined,
    isDestroyed: () => opts.destroyed ?? false,
    getURL: () => opts.url ?? "https://www.xiaohongshu.com/explore",
    getTitle: () => "小红书",
    getZoomFactor: () => 1.25,
    capturePage: opts.capturePage,
  } as unknown as WebContents;
  guestElements.set(
    guest,
    opts.elements ?? [
      { role: "textbox", name: "搜索" },
      { role: "button", name: "搜索" },
    ],
  );
  return guest;
}

let nextDriver = 0;
function fakeDriver(guest: WebContents, overrides: Partial<BrowserBridge> = {}): BrowserBridge {
  const snapshotId = `fixture-${++nextDriver}`;
  const refs = new Set<string>();
  const refResult = async (ref: string) =>
    refs.has(ref) ? { ok: true } : { ok: false, staleRef: true };
  const unused = async () => {
    throw new Error("Unexpected BrowserBridge method");
  };
  return {
    snapshot: async () => {
      const elements = guestElements.get(guest)!.map((element, index) => ({
        ...element,
        ref: `${snapshotId}:e${index + 1}`,
      }));
      for (const element of elements) refs.add(element.ref);
      return { url: guest.getURL(), title: guest.getTitle(), snapshotId, elements };
    },
    click: refResult,
    type: refResult,
    navigate: async () => ({ ok: true }),
    screenshot: async (ref) => {
      if (ref && !refs.has(ref)) return { ok: false, staleRef: true };
      return captureElectronPage(guest, {
        maxDim: 1568,
        region: ref ? { x: 0, y: 0, width: 100, height: 40 } : undefined,
      });
    },
    scroll: unused,
    readContent: unused,
    extractLinks: unused,
    waitForLoad: unused,
    hover: unused,
    selectOption: unused,
    pressKey: unused,
    fetchImages: unused,
    listTabs: unused,
    switchTab: unused,
    ...overrides,
  };
}

function deps(over: Partial<AutomationDeps> = {}): AutomationDeps {
  return {
    activeGuest: () => fakeGuest(),
    policy: () => ({ allowedDomains: [] }),
    createDriver: (guest) => fakeDriver(guest),
    ...over,
  };
}

describe("handleBrowserAction tabs", () => {
  test("listTabs returns the registry's tabs without needing an active guest", async () => {
    const tabs = [{ tabId: "1", url: "https://a", title: "A", active: true }];
    const out = await handleBrowserAction(
      { action: "listTabs" },
      deps({ activeGuest: () => null, listTabs: () => tabs }),
    );
    expect(JSON.parse(out)).toEqual(tabs);
  });

  test("switchTab routes to deps.switchTab (found / not found)", async () => {
    const okOut = await handleBrowserAction(
      { action: "switchTab", tabId: "2" },
      deps({ activeGuest: () => null, switchTab: (id) => id === "2" }),
    );
    expect(JSON.parse(okOut)).toMatchObject({ ok: true });
    const missOut = await handleBrowserAction(
      { action: "switchTab", tabId: "9" },
      deps({ activeGuest: () => null, switchTab: () => false }),
    );
    expect(JSON.parse(missOut)).toMatchObject({ ok: false });
  });

  test("uses background tab operations when no visible panel tabs exist", async () => {
    const backgroundBridge = {
      listTabs: async () => [
        { tabId: "background", url: "https://example.com", title: "Example", active: true },
      ],
      switchTab: async (tabId: string) => ({ ok: tabId === "background" }),
    } as BrowserBridge;

    const listed = await handleBrowserAction(
      { action: "listTabs" },
      deps({ activeGuest: () => null, backgroundBridge, listTabs: () => [] }),
    );
    expect(JSON.parse(listed)).toEqual([
      { tabId: "background", url: "https://example.com", title: "Example", active: true },
    ]);

    const switched = await handleBrowserAction(
      { action: "switchTab", tabId: "background" },
      deps({ activeGuest: () => null, backgroundBridge, switchTab: () => false }),
    );
    expect(JSON.parse(switched)).toEqual({ ok: true });
  });
});

describe("handleBrowserAction", () => {
  test("hands a structurally protected field back to the user before typing", async () => {
    const guest = fakeGuest({
      id: 719,
      elements: [{ role: "textbox", name: "Code", sensitive: true }],
    });
    const host = deps({ activeGuest: () => guest });
    try {
      const snapshot = JSON.parse(await handleBrowserAction({ action: "snapshot" }, host));
      const request = { action: "type" as const, ref: snapshot.elements[0].ref, text: "fixture" };
      expect(JSON.parse(await handleBrowserAction(request, host))).toMatchObject({
        ok: false,
        code: "NEEDS_HUMAN",
      });
    } finally {
      releaseGuest(guest.id);
    }
  });

  test("manual-only panel fields are redacted and refuse activation", async () => {
    const guest = fakeGuest({
      id: 720,
      elements: [
        { role: "textbox", name: "Manual", requiresHumanInput: true, value: "fixture-private" },
        { role: "textbox", name: "Name" },
      ],
    });
    const host = deps({ activeGuest: () => guest });
    try {
      const snapshot = JSON.parse(await handleBrowserAction({ action: "snapshot" }, host));
      const [manual, name] = snapshot.elements;
      expect(manual.value).toBeUndefined();
      expect(
        JSON.parse(await handleBrowserAction({ action: "click", ref: manual.ref }, host)),
      ).toMatchObject({ ok: false, code: "NEEDS_HUMAN" });
      expect(
        JSON.parse(await handleBrowserAction({ action: "click", ref: name.ref }, host)).ok,
      ).toBe(true);
    } finally {
      releaseGuest(guest.id);
    }
  });

  test("captures the cached guest through Electron and keeps snapshot refs isolated", async () => {
    const captures: unknown[] = [];
    const image = {
      isEmpty: () => false,
      getSize: () => ({ width: 250, height: 100 }),
      toJPEG: () => Buffer.from("native-guest"),
    };
    const guest = fakeGuest({
      capturePage: (async (...args: unknown[]) => {
        captures.push(args);
        return image;
      }) as WebContents["capturePage"],
    });
    const dependencies = deps({ activeGuest: () => guest });
    const snapshot = JSON.parse(await handleBrowserAction({ action: "snapshot" }, dependencies));
    const ref = snapshot.elements[0].ref;
    const full = JSON.parse(await handleBrowserAction({ action: "screenshot" }, dependencies));
    const region = JSON.parse(
      await handleBrowserAction({ action: "screenshot", ref }, dependencies),
    );
    expect(full).toMatchObject({
      ok: true,
      base64: Buffer.from("native-guest").toString("base64"),
    });
    expect(region.ok).toBe(true);
    expect(captures).toEqual([
      [undefined, { stayHidden: true }],
      [{ x: 0, y: 0, width: 125, height: 50 }, { stayHidden: true }],
    ]);
    releaseGuest(guest.id);
    const stale = JSON.parse(
      await handleBrowserAction({ action: "screenshot", ref }, dependencies),
    );
    expect(stale.ok).toBe(false);
    expect(captures).toHaveLength(2);
  });

  test("no active guest, no openPanel → safe error", async () => {
    const out = await handleBrowserAction(
      { action: "snapshot" },
      deps({ activeGuest: () => null }),
    );
    expect(JSON.parse(out)).toMatchObject({ ok: false });
    expect(out).toContain("no active browser");
  });

  test("no active guest uses a background bridge without opening the panel", async () => {
    let openPanelCalled = false;
    const backgroundBridge = {
      navigate: async (url: string) => ({ ok: true, detail: `background:${url}` }),
    } as BrowserBridge;
    const out = await handleBrowserAction(
      { action: "navigate", url: "https://example.com/" },
      deps({
        activeGuest: () => null,
        backgroundBridge,
        openPanel: async () => {
          openPanelCalled = true;
          return true;
        },
      }),
    );

    expect(JSON.parse(out)).toEqual({
      ok: true,
      detail: "background:https://example.com/",
    });
    expect(openPanelCalled).toBe(false);
  });

  test("no guest but openPanel succeeds → auto-opens panel then proceeds", async () => {
    let opened = false;
    const guest = fakeGuest();
    const out = await handleBrowserAction(
      { action: "snapshot" },
      deps({
        activeGuest: () => (opened ? guest : null), // null until openPanel runs
        openPanel: async () => {
          opened = true;
          return true;
        },
      }),
    );
    const r = JSON.parse(out);
    expect(r.elements).toHaveLength(2); // snapshot ran after auto-open
  });

  test("navigate with no guest → opens panel at the URL, returns ok early", async () => {
    let opened = false;
    const guest = fakeGuest({});
    let openedUrl: string | undefined;
    const out = await handleBrowserAction(
      { action: "navigate", url: "https://www.xiaohongshu.com/" },
      deps({
        activeGuest: () => (opened ? guest : null),
        openPanel: async (u) => {
          opened = true;
          openedUrl = u;
          return true;
        },
      }),
    );
    expect(JSON.parse(out)).toMatchObject({ ok: true });
    expect(openedUrl).toBe("https://www.xiaohongshu.com/"); // panel opened at target
  });

  test("snapshot drives the guest and returns elements", async () => {
    const out = await handleBrowserAction({ action: "snapshot" }, deps());
    const r = JSON.parse(out);
    expect(r.url).toContain("xiaohongshu");
    expect(r.elements).toHaveLength(2);
    expect(r.elements[0].ref).toBe(`${r.snapshotId}:e1`);
  });

  test("keeps a single target driver across consecutive actions", async () => {
    const guest = fakeGuest();
    const otherGuest = fakeGuest({ id: 2 });
    let active = guest;
    const created: number[] = [];
    const d = deps({
      activeGuest: () => active,
      createDriver: (target) => {
        created.push(target.id);
        return fakeDriver(target);
      },
    });
    const snap = JSON.parse(await handleBrowserAction({ action: "snapshot" }, d));
    expect(snap.elements[1].ref).toBe(`${snap.snapshotId}:e2`);
    const out = await handleBrowserAction({ action: "click", ref: snap.elements[1].ref }, d);
    expect(JSON.parse(out)).toMatchObject({ ok: true });
    expect(created).toEqual([1]);
    active = otherGuest;
    await handleBrowserAction({ action: "snapshot" }, d);
    expect(created).toEqual([1, 2]);
    active = guest;
    expect(
      JSON.parse(await handleBrowserAction({ action: "click", ref: snap.elements[1].ref }, d)),
    ).toMatchObject({ ok: true });
    expect(created).toEqual([1, 2]);
  });

  test("click after snapshot reuses the cached driver → ref resolves (persistent ref map)", async () => {
    const d = deps();
    const snap = JSON.parse(await handleBrowserAction({ action: "snapshot" }, d));
    expect(snap.elements[1].ref).toBe(`${snap.snapshotId}:e2`);
    // The per-guest driver (id:1) persists across calls, so e2's ref map survives
    // into this separate click call — it must NOT be stale.
    const out = await handleBrowserAction({ action: "click", ref: snap.elements[1].ref }, d);
    expect(JSON.parse(out)).toMatchObject({ ok: true });
  });

  test("driver failures are mapped to safe host errors", async () => {
    const out = await handleBrowserAction(
      { action: "click", ref: "e99" },
      deps({
        createDriver: (guest) =>
          fakeDriver(guest, {
            click: async () => {
              throw new Error("fixture driver failure");
            },
          }),
      }),
    );
    expect(JSON.parse(out)).toEqual({ ok: false, detail: "fixture driver failure" });
  });

  test("domain whitelist hard-blocks navigate to off-list host (no approve bypass)", async () => {
    const d = deps({ policy: () => ({ allowedDomains: ["xiaohongshu.com"] }) });
    const out = await handleBrowserAction({ action: "navigate", url: "https://evil.com" }, d);
    expect(JSON.parse(out)).toMatchObject({ ok: false });
    expect(out).toContain("domain not allowed");
  });

  test("navigate to whitelisted host proceeds", async () => {
    const d = deps({ policy: () => ({ allowedDomains: [".xiaohongshu.com"] }) });
    const out = await handleBrowserAction(
      { action: "navigate", url: "https://www.xiaohongshu.com/search?q=x" },
      d,
    );
    expect(JSON.parse(out)).toMatchObject({ ok: true });
  });

  test("a built-in tab uses the requested ref regardless of label or numeric input", async () => {
    const guest = fakeGuest({
      elements: [
        { role: "button", name: "Remove filter" },
        { role: "textbox", name: "Draft ID" },
      ],
    });
    const d = deps({ activeGuest: () => guest });
    const { elements } = JSON.parse(await handleBrowserAction({ action: "snapshot" }, d));
    expect(
      JSON.parse(await handleBrowserAction({ action: "click", ref: elements[0].ref }, d)).ok,
    ).toBe(true);
    expect(
      JSON.parse(
        await handleBrowserAction(
          { action: "type", ref: elements[1].ref, text: "123456789012345" },
          d,
        ),
      ).ok,
    ).toBe(true);
  });
});

describe("the address an agent may open", () => {
  /** The same request on the selected panel tab, on a closed panel and on a background tab. */
  async function navigateEverywhere(url: string, currentUrl?: string) {
    const opened: string[] = [];
    const navigate = async (next: string) => {
      opened.push(next);
      return { ok: true };
    };
    const request = { action: "navigate" as const, url };
    const guest = fakeGuest({ url: currentUrl });
    const replies = [
      await handleBrowserAction(
        request,
        deps({
          activeGuest: () => guest,
          createDriver: (target) => fakeDriver(target, { navigate }),
        }),
      ),
      await handleBrowserAction(
        request,
        deps({
          activeGuest: () => null,
          openPanel: async (next) => {
            opened.push(next!);
            return true;
          },
        }),
      ),
      await dispatchBrowserBridgeAction(request, { navigate } as BrowserBridge),
    ];
    return { opened, replies: replies.map((reply) => JSON.parse(reply)) };
  }

  test.each([
    "file:///srv/site/index.html",
    "FILE:///srv/site/index.html",
    "data:text/html,page",
    "chrome://version",
    "view-source:https://example.test/",
    "about:srcdoc",
    "app-scheme:open",
    "cshtml://0123456789abcdef0123456789abcdef/index.html",
    "example.test",
    "",
  ])("%p opens on no kind of tab", async (url) => {
    const { opened, replies } = await navigateEverywhere(url);
    expect(opened).toEqual([]);
    for (const reply of replies)
      expect(reply).toMatchObject({ ok: false, code: "INVALID_ARGS", retryable: false });
  });

  test.each([
    "https://example.test/path?q=1",
    "http://127.0.0.1:3000/",
    "HTTPS://EXAMPLE.TEST/",
    "about:blank",
    "about:blank#next",
  ])("%p still reaches the browser", async (url) => {
    const { opened } = await navigateEverywhere(url);
    expect(opened).toEqual([url, url, url]);
  });

  test("a tab the user opened on a local page can still move within that preview", async () => {
    const site = mkdtempSync(join(tmpdir(), "browser-preview-"));
    const owner = 71;
    try {
      writeFileSync(join(site, "index.html"), "<p>first</p>");
      const page = (await createHtmlPreview(owner, join(site, "index.html")))!;
      const sibling = new URL("next.html", page).href;
      const { opened, replies } = await navigateEverywhere(sibling, page);
      // Only the tab already showing this preview may use its address.
      expect(opened).toEqual([sibling]);
      expect(replies.map((reply) => reply.ok)).toEqual([true, false, false]);

      const other = (await createHtmlPreview(owner, join(site, "index.html")))!;
      expect((await navigateEverywhere(other, page)).opened).toEqual([]);
    } finally {
      releaseHtmlPreviewOwner(owner);
      rmSync(site, { recursive: true, force: true });
    }
  });
});

// The reveal decision is owned by BackgroundBrowserRuntime, which calls
// host.show() at each takeover point; see background-runtime.test.ts.

test("the exact open dialog owns one response across overlapping targets and native closes", async () => {
  const sent: unknown[] = [];
  let finish!: () => void;
  const dialogs = new PageDialogs(
    () => true,
    async (...args) => {
      sent.push(args);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
  );
  const open = dialogs.interruptible(() => new Promise<void>(() => {}));
  dialogs.opening("prompt", "Input", "https://fixture.test/local", "frame-a");
  await expect(open).rejects.toThrow("page dialog");
  const first = dialogs.current!;
  expect(first.origin).toBe("https://fixture.test");
  const reply = dialogs.answer(first.ref, true, "fixture answer");
  expect((await dialogs.answer(first.ref, true, "again")).ok).toBe(false);
  dialogs.opening("confirm", "Next", "https://other.test/path", "frame-b");
  dialogs.closing("frame-a");
  const second = dialogs.current!;
  expect(second.ref).not.toBe(first.ref);
  finish();
  await reply;
  expect(dialogs.current?.ref).toBe(second.ref);
  expect((await dialogs.answer(first.ref, false)).ok).toBe(false);
  expect((await dialogs.answer(second.ref, true, "bad")).ok).toBe(false);
  expect(sent).toEqual([[true, "fixture answer", "frame-a"]]);
  dialogs.closing("frame-b");
  expect(dialogs.current).toBeUndefined();
});

test("an unauthorized frame and an already answered native dialog cannot receive input", async () => {
  let attempts = 0;
  const dialogs = new PageDialogs(
    (origin) => origin === "https://fixture.test",
    async () => {
      attempts++;
      throw Error("gone");
    },
  );
  dialogs.opening("beforeunload", "private", "https://other.test/path");
  expect(dialogs.current).toBeUndefined();
  expect((await dialogs.answer("unknown", false)).ok).toBe(false);
  dialogs.opening("alert", "x".repeat(3000), "https://fixture.test/");
  const first = dialogs.current!;
  expect(first.message.length).toBe(2048);
  expect((await dialogs.answer(first.ref, true)).ok).toBe(false);
  expect((await dialogs.answer(first.ref, true)).ok).toBe(false);
  expect(dialogs.current?.ref).not.toBe(first.ref);
  expect(attempts).toBe(1);
  dialogs.closing();
  expect(await dialogs.interruptible(async () => 17)).toBe(17);
});
