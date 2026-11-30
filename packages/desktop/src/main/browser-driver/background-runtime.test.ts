import { describe, expect, test } from "bun:test";
import type { BrowserBridge } from "@cjhyy/code-shell-core";
import type { WebContents } from "electron";
import type { BrowserHostHandle, BrowserHostOpenOptions } from "../browser-host/index.js";
import { BackgroundBrowserRuntime, backgroundBrowserPartition } from "./background-runtime.js";

interface Harness {
  runtime: BackgroundBrowserRuntime;
  openOptions: BrowserHostOpenOptions[];
  calls: string[];
  state: { url: string; visible: boolean; closed: boolean };
  closeTarget(): void;
}

function harness(options?: {
  allowedDomains?: string[];
  overrides?: Partial<BrowserBridge>;
  maxTargets?: number;
  idleTtlMs?: number;
  continuityTtlMs?: number;
  maxRememberedTargets?: number;
  now?: () => number;
  beforeOpen?: () => Promise<void>;
  beforeCreateDriver?: () => Promise<void>;
  beforeResumeDriver?: () => Promise<void>;
  onDetach?: () => void;
  approve?: (
    ownerId: string,
    confirmation: { action: string; element?: string; host?: string },
  ) => Promise<boolean> | undefined;
}): Harness {
  const openOptions: BrowserHostOpenOptions[] = [];
  const calls: string[] = [];
  const state = { url: "about:blank", visible: false, closed: false };
  const closeListeners: Array<() => void> = [];
  const closeTarget = () => {
    state.closed = true;
    state.visible = false;
    for (const listener of closeListeners.splice(0)) listener();
  };
  const webContents = {
    id: 41,
    getURL: () => state.url,
    getTitle: () => "Background",
  } as unknown as WebContents;
  const host: BrowserHostHandle = {
    webContents,
    loadURL: async (url) => {
      state.url = url;
    },
    executeJavaScript: async () => undefined as never,
    getCookies: async () => [],
    close: closeTarget,
    show: () => {
      state.visible = true;
    },
    hide: () => {
      state.visible = false;
    },
    isVisible: () => state.visible,
    onClosed: (listener) => closeListeners.push(listener),
  };
  const base: BrowserBridge & { resetDomains(): void } = {
    snapshot: async () => ({ url: state.url, title: "Background", elements: [] }),
    click: async (ref) => ({ ok: true, detail: ref }),
    type: async (ref, text) => ({ ok: true, detail: `${ref}:${text}` }),
    navigate: async (url) => {
      calls.push(`navigate:${url}`);
      state.url = url;
      return { ok: true };
    },
    scroll: async () => ({ ok: true }),
    readContent: async () => ({ ok: true, url: state.url, text: "page" }),
    extractLinks: async () => ({
      ok: true,
      url: state.url,
      links: [],
      images: [],
      videos: [],
    }),
    waitForLoad: async () => ({ ok: true }),
    hover: async () => ({ ok: true }),
    selectOption: async () => ({ ok: true }),
    pressKey: async () => ({ ok: true }),
    fetchImages: async (refs) => refs.map((ref) => ({ ok: true, ref })),
    screenshot: async () => ({
      ok: true,
      base64: "QUJD",
      mediaType: "image/jpeg",
    }),
    listTabs: async () => [],
    switchTab: async () => ({ ok: false }),
    resetDomains: () => calls.push("reset"),
    ...options?.overrides,
  };
  const runtime = new BackgroundBrowserRuntime({
    idleTtlMs: options?.idleTtlMs ?? 60_000,
    maxTargets: options?.maxTargets,
    continuityTtlMs: options?.continuityTtlMs,
    maxRememberedTargets: options?.maxRememberedTargets,
    deps: {
      openHost: async (open) => {
        openOptions.push(open);
        await options?.beforeOpen?.();
        state.url = open.url;
        return host;
      },
      createDriver: async () => {
        await options?.beforeCreateDriver?.();
        return base;
      },
      resumeDriver: async () => {
        calls.push("resume");
        await options?.beforeResumeDriver?.();
        return base;
      },
      detach: () => {
        calls.push("detach");
        options?.onDetach?.();
      },
      policy: () => ({ allowedDomains: options?.allowedDomains ?? [] }),
      now: options?.now ?? (() => 100),
      ...(options?.approve ? { approve: options.approve } : {}),
    },
  });
  return { runtime, openOptions, calls, state, closeTarget };
}

describe("BackgroundBrowserRuntime", () => {
  test("cancelPending abandons a waiting action and every request queued behind it", async () => {
    const driverCalls: string[] = [];
    let releaseClick!: () => void;
    let clickStarted!: () => void;
    const started = new Promise<void>((resolve) => (clickStarted = resolve));
    const h = harness({
      overrides: {
        click: async (ref) => {
          driverCalls.push(`click:${ref}`);
          clickStarted();
          await new Promise<void>((resolve) => (releaseClick = resolve));
          return { ok: true };
        },
        cancelPendingActions: () => driverCalls.push("cancel"),
      } as Partial<BrowserBridge>,
    });
    const lease = h.runtime.acquire({ ownerId: "stopped-run", partition: "test-stop" });
    try {
      const waiting = lease.bridge.click("button");
      const queued = lease.bridge.click("next");
      await started;
      h.runtime.cancelPending("stopped-run");
      h.runtime.cancelPending("unknown-owner");
      releaseClick();
      await waiting;
      expect(await queued).toMatchObject({ ok: false });
      expect(driverCalls).toEqual(["click:button", "cancel"]);
      // The target and its control survive: a new request still runs.
      expect(await lease.bridge.navigate("about:blank#after")).toMatchObject({ ok: true });
    } finally {
      lease.release();
      h.runtime.closeAll();
    }
  });

  test("forwards targeted waits without changing the authorized target", async () => {
    const calls: unknown[] = [];
    const h = harness({
      overrides: {
        waitForLoad: async (...args) => {
          calls.push(args);
          return { ok: true };
        },
      },
    });
    const lease = h.runtime.acquire({ ownerId: "wait-condition", partition: "test-wait" });
    const condition = { text: "Loaded", state: "visible" } as const;
    try {
      expect(await lease.bridge.waitForLoad(500, condition)).toMatchObject({ ok: true });
      expect(calls).toEqual([[500, condition]]);
      expect(h.openOptions).toHaveLength(1);
    } finally {
      lease.release();
      h.runtime.closeAll();
    }
  });

  test("tool lease release preserves control; takeover requires an explicit resume", async () => {
    const h = harness();
    const options = { ownerId: "persistent-control", partition: "test-control" };
    const first = h.runtime.acquire(options);
    await first.bridge.snapshot();
    first.release();
    const second = h.runtime.acquire(options);
    expect((await second.bridge.click("ref")).ok).toBe(true);
    expect(h.calls).not.toContain("detach");
    await second.show();
    expect(h.state.visible).toBe(true);
    expect((await second.bridge.click("ref")).ok).toBe(false);
    second.release();
    const third = h.runtime.acquire(options);
    expect((await third.bridge.click("ref")).ok).toBe(false);
    expect(await third.bridge.resumeControl?.()).toMatchObject({ ok: true });
    expect(h.calls).toContain("resume");
    expect((await third.bridge.click("ref")).ok).toBe(true);
    third.release();
    h.runtime.closeAll();
  });

  test.each(["show", "requestHumanTakeover"] as const)(
    "closing a target after %s stops the run; a new run may reopen it by explicit navigation",
    async (takeoverMethod) => {
      const h = harness();
      const owner = { ownerId: "closed-takeover", partition: "test-closed-takeover" };
      const first = h.runtime.acquire(owner);
      await first.bridge.navigate("https://example.com/work");
      const [before] = await first.bridge.listTabs();
      await (takeoverMethod === "show" ? first.show() : first.bridge.requestHumanTakeover!());
      h.closeTarget();
      first.release();

      const next = h.runtime.acquire(owner);
      try {
        expect(await next.bridge.resumeControl!()).toMatchObject({
          ok: false,
          code: "TARGET_CLOSED",
        });
        expect(h.calls).not.toContain("resume");
        expect(h.openOptions).toHaveLength(1);
        expect(await next.bridge.listTabs()).toEqual([
          { ...before!, active: false, status: "closed" },
        ]);
        for (let i = 0; i < 3; i += 1) {
          expect(await next.bridge.navigate("https://example.com/work")).toMatchObject({
            ok: false,
            code: "TARGET_CLOSED",
          });
          expect(await next.bridge.requestHumanTakeover!()).toMatchObject({ ok: false });
        }
        expect(h.openOptions).toHaveLength(1);
        expect(h.state.visible).toBe(false);

        h.runtime.beginRun(owner.ownerId);
        expect(await next.bridge.navigate("https://example.com/work")).toMatchObject({ ok: true });
        expect(h.openOptions).toHaveLength(2);
        expect(h.openOptions[1]).toMatchObject({ partition: owner.partition, url: "about:blank" });
        expect(await next.bridge.listTabs()).toEqual([{ ...before!, status: "open" }]);
        expect(await next.bridge.snapshot()).toMatchObject({ url: "https://example.com/work" });
      } finally {
        next.release();
        h.runtime.closeAll();
      }
    },
  );

  test.each(["show", "requestHumanTakeover"] as const)(
    "failed %s on a closed target does not block navigation in a later run",
    async (takeoverMethod) => {
      const h = harness();
      const lease = h.runtime.acquire({ ownerId: "closed-show", partition: "test-closed-show" });
      try {
        await lease.bridge.navigate("https://example.com/work");
        h.closeTarget();
        if (takeoverMethod === "show") {
          await expect(lease.show()).rejects.toThrow("TARGET_CLOSED");
        } else {
          expect(await lease.bridge.requestHumanTakeover!()).toMatchObject({
            ok: false,
            code: "TARGET_CLOSED",
          });
        }
        expect(h.state.visible).toBe(false);
        expect(h.openOptions).toHaveLength(1);

        h.runtime.beginRun("closed-show");
        expect(await lease.bridge.navigate("https://example.com/work")).toMatchObject({ ok: true });
        expect(h.openOptions).toHaveLength(2);
      } finally {
        lease.release();
        h.runtime.closeAll();
      }
    },
  );

  test("closing a target invalidates earlier queued navigation and resume requests", async () => {
    let releaseClick!: () => void;
    let clickStarted!: () => void;
    const started = new Promise<void>((resolve) => (clickStarted = resolve));
    const h = harness({
      overrides: {
        click: async () => {
          clickStarted();
          await new Promise<void>((resolve) => (releaseClick = resolve));
          return { ok: true };
        },
      },
    });
    const lease = h.runtime.acquire({ ownerId: "closed-queue", partition: "test-closed-queue" });
    try {
      const waiting = lease.bridge.click("button");
      await started;
      const oldNavigate = lease.bridge.navigate("https://example.com/old-request");
      const oldResume = lease.bridge.resumeControl!();
      h.closeTarget();
      releaseClick();
      await waiting;
      expect(await oldNavigate).toMatchObject({ ok: false });
      expect(await oldResume).toMatchObject({ ok: false });
      expect(h.calls).not.toContain("navigate:https://example.com/old-request");
      expect(h.calls).not.toContain("resume");
      expect(h.openOptions).toHaveLength(1);

      h.runtime.beginRun("closed-queue");
      expect(await lease.bridge.navigate("https://example.com/new-request")).toMatchObject({
        ok: true,
      });
      expect(h.openOptions).toHaveLength(2);
    } finally {
      lease.release();
      h.runtime.closeAll();
    }
  });

  test("a released lease cannot pause a later lease's browser control", async () => {
    const h = harness();
    const owner = { ownerId: "stale-takeover", partition: "stale-takeover" };
    const oldLease = h.runtime.acquire(owner);
    await oldLease.bridge.snapshot();
    oldLease.release();
    const currentLease = h.runtime.acquire(owner);
    expect(await oldLease.bridge.requestHumanTakeover!()).toMatchObject({ ok: false });
    expect(h.calls).not.toContain("detach");
    expect(h.state.visible).toBe(false);
    expect((await currentLease.bridge.navigate("https://example.com/current-request")).ok).toBe(
      true,
    );
    currentLease.release();
    h.runtime.closeAll();
  });

  test("takeover cancels an in-flight wait before waiting for the target queue", async () => {
    let rejectWait: (error: Error) => void = () => {};
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = harness({
      overrides: {
        waitForLoad: () =>
          new Promise((_resolve, reject) => {
            rejectWait = reject;
            started();
          }),
      },
      onDetach: () => rejectWait(new Error("control released")),
    });
    const lease = h.runtime.acquire({ ownerId: "cancel-wait", partition: "cancel-wait" });
    const pending = lease.bridge.waitForLoad();
    await waiting;
    await lease.show();
    expect(await pending).toMatchObject({ ok: false, detail: "control released" });
    expect(h.state.visible).toBe(true);
    lease.release();
    h.runtime.closeAll();
  });

  test.each(["show", "requestHumanTakeover"] as const)(
    "%s invalidates earlier queued resumes while a later explicit resume works",
    async (takeoverMethod) => {
      let finishWait!: () => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const h = harness({
        overrides: {
          waitForLoad: () =>
            new Promise((resolve) => {
              finishWait = () => resolve({ ok: false, detail: "control released" });
              markStarted();
            }),
        },
        onDetach: () => finishWait?.(),
      });
      const lease = h.runtime.acquire({ ownerId: "queued-resume", partition: "queued-resume" });
      const waiting = lease.bridge.waitForLoad();
      await started;
      const oldResume = lease.bridge.resumeControl!();
      const oldNavigation = lease.bridge.navigate("https://example.com/old-request");
      await (takeoverMethod === "show" ? lease.show() : lease.bridge.requestHumanTakeover!());
      await waiting;
      expect(await oldResume).toMatchObject({ ok: false });
      expect(await oldNavigation).toMatchObject({ ok: false });
      expect(h.calls).not.toContain("resume");
      expect(h.calls).not.toContain("navigate:https://example.com/old-request");
      expect(h.state.visible).toBe(true);
      expect(await lease.bridge.resumeControl!()).toMatchObject({ ok: true });
      expect((await lease.bridge.navigate("https://example.com/new-request")).ok).toBe(true);
      lease.release();
      h.runtime.closeAll();
    },
  );

  test("takeover during resume connection prevents its late completion from restoring control", async () => {
    let finishResume!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let resumeCalls = 0;
    const h = harness({
      beforeResumeDriver: async () => {
        if (++resumeCalls !== 1) return;
        await new Promise<void>((resolve) => {
          finishResume = resolve;
          markStarted();
        });
      },
    });
    const lease = h.runtime.acquire({ ownerId: "pending-resume", partition: "pending-resume" });
    await lease.bridge.snapshot();
    await lease.show();
    const oldResume = lease.bridge.resumeControl!();
    await started;
    const takeover = lease.show();
    finishResume();
    expect(await oldResume).toMatchObject({ ok: false });
    await takeover;
    expect((await lease.bridge.navigate("https://example.com/still-paused")).ok).toBe(false);
    expect(await lease.bridge.resumeControl!()).toMatchObject({ ok: true });
    expect((await lease.bridge.navigate("https://example.com/new-request")).ok).toBe(true);
    lease.release();
    h.runtime.closeAll();
  });

  test.each([
    [1, "show"],
    [1, "requestHumanTakeover"],
    [2, "show"],
    [2, "requestHumanTakeover"],
  ] as const)(
    "takeover during driver wait %i via %s prevents the original navigation",
    async (driverWait, takeoverMethod) => {
      let finishConnecting!: () => void;
      let started!: () => void;
      const connecting = new Promise<void>((resolve) => {
        finishConnecting = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      let driverCalls = 0;
      const h = harness({
        beforeCreateDriver: async () => {
          if (++driverCalls !== driverWait) return;
          started();
          await connecting;
        },
      });
      const lease = h.runtime.acquire({ ownerId: "connecting", partition: "connecting" });
      const navigation = lease.bridge.navigate("https://example.com/old-request");
      await waiting;
      const takeover =
        takeoverMethod === "show" ? lease.show() : lease.bridge.requestHumanTakeover!();
      finishConnecting();
      expect(await navigation).toMatchObject({ ok: false });
      await takeover;
      expect(h.calls).not.toContain("navigate:https://example.com/old-request");
      expect(h.state.visible).toBe(true);
      expect(h.state.closed).toBe(false);
      expect((await lease.bridge.navigate("https://example.com/still-paused")).ok).toBe(false);
      expect(await lease.bridge.resumeControl!()).toMatchObject({ ok: true });
      expect((await lease.bridge.navigate("https://example.com/new-request")).ok).toBe(true);
      lease.release();
      h.runtime.closeAll();
    },
  );

  test.each(["release", "close"] as const)(
    "%s during driver validation prevents the original navigation",
    async (interruption) => {
      let finishConnecting!: () => void;
      let started!: () => void;
      const connecting = new Promise<void>((resolve) => {
        finishConnecting = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      let driverCalls = 0;
      const h = harness({
        beforeCreateDriver: async () => {
          if (++driverCalls !== 2) return;
          started();
          await connecting;
        },
      });
      const owner = { ownerId: "cancel-connecting", partition: "cancel-connecting" };
      const lease = h.runtime.acquire(owner);
      const navigation = lease.bridge.navigate("https://example.com/old-request");
      await waiting;
      if (interruption === "release") lease.release();
      else h.runtime.close(owner.ownerId);
      finishConnecting();
      expect(await navigation).toMatchObject({ ok: false });
      expect(h.calls).not.toContain("navigate:https://example.com/old-request");
      lease.release();
      h.runtime.closeAll();
    },
  );

  test("is lazy, opens a hidden unthrottled BrowserWindow on first browser call", async () => {
    const h = harness();
    const lease = h.runtime.acquire({
      ownerId: "job-1",
      partition: backgroundBrowserPartition("job-1"),
    });

    expect(h.openOptions).toHaveLength(0);
    expect(h.runtime.stats()).toEqual({ entries: 1, liveTargets: 0, leased: 1 });

    expect(await lease.bridge.navigate("https://example.com/")).toMatchObject({ ok: true });
    expect(h.openOptions).toHaveLength(1);
    expect(h.openOptions[0]).toMatchObject({
      kind: "window",
      url: "about:blank",
      show: false,
      backgroundThrottling: false,
      partition: "persist:browser:automation:job-1",
    });
    expect(h.calls).toEqual(["navigate:https://example.com/"]);
    lease.release();
    h.runtime.closeAll();
  });

  test("reuses one target for overlapping leases and exposes the exact target for takeover", async () => {
    const h = harness();
    const options = { ownerId: "job-1", partition: backgroundBrowserPartition("job-1") };
    const first = h.runtime.acquire(options);
    const second = h.runtime.acquire(options);

    await first.bridge.snapshot();
    await second.show();

    expect(h.openOptions).toHaveLength(1);
    expect(h.runtime.stats()).toEqual({ entries: 1, liveTargets: 1, leased: 2 });
    expect(h.state.visible).toBe(true);
    second.hide();
    expect(h.state.visible).toBe(false);

    first.release();
    second.release();
    h.runtime.closeAll();
    expect(h.state.closed).toBe(true);
  });

  test("hard-blocks off-whitelist navigation before the driver sees it", async () => {
    const h = harness({ allowedDomains: ["example.com"] });
    const lease = h.runtime.acquire({
      ownerId: "job-1",
      partition: backgroundBrowserPartition("job-1"),
    });

    const result = await lease.bridge.navigate("https://evil.test/private");

    expect(result).toMatchObject({ ok: false });
    expect(result.detail).toContain("not allowed");
    expect(h.calls).not.toContain("navigate:https://evil.test/private");
    lease.release();
    h.runtime.closeAll();
  });

  test("refuses secret-shaped input even when the outer automation tier is permissive", async () => {
    let typed = false;
    const h = harness({
      overrides: {
        type: async () => {
          typed = true;
          return { ok: true };
        },
      },
    });
    const lease = h.runtime.acquire({
      ownerId: "job-1",
      partition: backgroundBrowserPartition("job-1"),
      initialUrl: "https://example.com/",
    });

    const result = await lease.bridge.type("e1", "4111 1111 1111 1111");

    expect(result).toMatchObject({ ok: false });
    expect(result.detail).toContain("interactive browser");
    expect(typed).toBe(false);
    lease.release();
    h.runtime.closeAll();
  });

  test("reveals login walls and gates sensitive refs learned from the snapshot", async () => {
    let clicked = false;
    let typed = false;
    const h = harness({
      overrides: {
        snapshot: async () => ({
          url: "https://example.com/checkout",
          elements: [
            { ref: "e1", role: "textbox", name: "密码", sensitive: true },
            { ref: "e2", role: "button", name: "确认订单" },
          ],
          needsHuman: "login required",
        }),
        click: async () => {
          clicked = true;
          return { ok: true };
        },
        type: async () => {
          typed = true;
          return { ok: true };
        },
      },
    });
    const lease = h.runtime.acquire({
      ownerId: "job-1",
      partition: backgroundBrowserPartition("job-1"),
      initialUrl: "https://example.com/checkout",
    });

    await lease.bridge.snapshot();
    expect(h.state.visible).toBe(true);

    lease.hide();
    const typedResult = await lease.bridge.type("e1", "ordinary-password");
    expect(typedResult).toMatchObject({ ok: false });
    expect(h.state.visible).toBe(false);
    expect(typed).toBe(false);

    lease.hide();
    const clickResult = await lease.bridge.click("e2");
    expect(clickResult).toMatchObject({ ok: false });
    expect(h.state.visible).toBe(false);
    expect(clicked).toBe(false);

    lease.release();
    h.runtime.closeAll();
  });

  test("a high-consequence step asks the owner's user when someone can answer", async () => {
    const asked: string[] = [];
    let answer: Promise<boolean> | undefined = Promise.resolve(false);
    let clicked = 0;
    const h = harness({
      approve: (ownerId, confirmation) => {
        asked.push(`${ownerId}|${JSON.stringify(confirmation)}`);
        return answer;
      },
      overrides: {
        snapshot: async () => ({
          url: "https://example.com/checkout",
          elements: [{ ref: "e2", role: "button", name: "确认订单" }],
        }),
        click: async () => {
          clicked += 1;
          return { ok: true };
        },
      },
    });
    const lease = h.runtime.acquire({
      ownerId: "interactive:s1",
      partition: backgroundBrowserPartition("s1"),
      initialUrl: "https://example.com/checkout",
    });
    await lease.bridge.snapshot();

    const declined = await lease.bridge.click("e2");
    expect(declined).toMatchObject({ ok: false, code: "NEEDS_HUMAN" });
    expect(clicked).toBe(0);
    // A refusal does not hand the page over: it stays hidden and usable.
    expect(h.state.visible).toBe(false);
    expect(asked).toEqual([
      'interactive:s1|{"action":"click","element":"确认订单","host":"example.com"}',
    ]);

    answer = Promise.resolve(true);
    expect(await lease.bridge.click("e2")).toMatchObject({ ok: true });
    expect(clicked).toBe(1);

    // Nobody to ask for this owner: the page is held for a human, as before.
    answer = undefined;
    const held = await lease.bridge.click("e2");
    expect(held).toMatchObject({ ok: false });
    expect(held.detail).toContain("interactive browser session");
    expect(clicked).toBe(1);
    lease.release();
    h.runtime.closeAll();
  });

  test("bounds live owners and evicts an idle owner before admitting another", async () => {
    const h = harness({ maxTargets: 1 });
    const first = h.runtime.acquire({
      ownerId: "job-1",
      partition: backgroundBrowserPartition("job-1"),
    });
    await first.bridge.snapshot();
    first.release();

    const second = h.runtime.acquire({
      ownerId: "job-2",
      partition: backgroundBrowserPartition("job-2"),
    });
    await second.bridge.snapshot();

    expect(h.state.closed).toBe(true);
    expect(h.runtime.stats()).toEqual({ entries: 1, liveTargets: 1, leased: 1 });
    second.release();
    h.runtime.closeAll();
  });

  test("never evicts a visible human-takeover target to make capacity", async () => {
    const h = harness({ maxTargets: 1 });
    const first = h.runtime.acquire({
      ownerId: "interactive:session-1",
      partition: backgroundBrowserPartition("interactive:session-1"),
    });
    await first.show();
    first.release();

    const second = h.runtime.acquire({
      ownerId: "job-2",
      partition: backgroundBrowserPartition("job-2"),
    });
    const result = await second.bridge.snapshot();

    expect(result.detail).toContain("target limit reached");
    expect(h.state.visible).toBe(true);
    expect(h.state.closed).toBe(false);
    second.release();
    h.runtime.closeAll();
  });

  test("does not spend target capacity for jobs that never call a browser tool", () => {
    const h = harness({ maxTargets: 1 });
    const first = h.runtime.acquire({
      ownerId: "job-1",
      partition: backgroundBrowserPartition("job-1"),
    });
    const second = h.runtime.acquire({
      ownerId: "job-2",
      partition: backgroundBrowserPartition("job-2"),
    });

    expect(h.openOptions).toHaveLength(0);
    expect(h.runtime.stats()).toEqual({ entries: 2, liveTargets: 0, leased: 2 });
    first.release();
    second.release();
    h.runtime.closeAll();
  });

  test("keeps a revealed target alive until the human hides it", async () => {
    const h = harness({ idleTtlMs: 10 });
    const first = h.runtime.acquire({
      ownerId: "interactive:session-1",
      partition: backgroundBrowserPartition("interactive:session-1"),
    });

    await first.show();
    first.release();
    await new Promise((resolve) => setTimeout(resolve, 35));

    expect(h.state.visible).toBe(true);
    expect(h.state.closed).toBe(false);
    expect(h.runtime.stats()).toEqual({ entries: 1, liveTargets: 1, leased: 0 });

    const second = h.runtime.acquire({
      ownerId: "interactive:session-1",
      partition: backgroundBrowserPartition("interactive:session-1"),
    });
    second.hide();
    second.release();
    await new Promise((resolve) => setTimeout(resolve, 35));

    expect(h.state.closed).toBe(true);
    expect(h.runtime.stats()).toEqual({ entries: 0, liveTargets: 0, leased: 0 });
  });
});

describe("BackgroundBrowserRuntime continuity", () => {
  const owner = { ownerId: "task-1", partition: "persist:workspace-1" };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

  test("a closed window tells the agent to stop even after idle metadata reclamation", async () => {
    const h = harness({ idleTtlMs: 5 });
    const first = h.runtime.acquire(owner);
    await first.bridge.navigate("https://example.com/work");
    await first.show();
    h.closeTarget();
    const closed = await first.bridge.resumeControl!();
    expect(closed).toMatchObject({ ok: false, code: "TARGET_CLOSED", retryable: false });
    expect(closed.detail).toContain("the user closed this task's separate browser window");
    expect(closed.detail).toContain("including browser_navigate and request_takeover, is refused");
    expect(closed.detail).toContain("until the user sends a new request");
    expect(closed.detail).not.toContain("use browser_navigate with the intended URL to reopen");
    first.release();
    await tick();
    expect(h.runtime.stats().entries).toBe(0);

    const next = h.runtime.acquire(owner);
    try {
      expect(await next.bridge.resumeControl!()).toEqual(closed);
      expect(await next.bridge.navigate("https://example.com/work")).toMatchObject({
        code: "TARGET_CLOSED",
      });
      expect(h.openOptions).toHaveLength(1);
    } finally {
      next.release();
      h.runtime.closeAll();
    }
  });

  test("a user close outlives continuity expiry until a new run begins", async () => {
    let now = 100;
    const h = harness({ idleTtlMs: 5, continuityTtlMs: 50, now: () => now });
    const first = h.runtime.acquire(owner);
    await first.bridge.navigate("https://example.com/work");
    h.closeTarget();
    first.release();
    await tick();
    now += 51;

    const quiet = h.runtime.acquire(owner);
    expect(await quiet.bridge.snapshot()).toMatchObject({ url: "" });
    expect(await quiet.bridge.navigate("https://example.com/work")).toMatchObject({
      code: "TARGET_CLOSED",
    });
    expect(h.openOptions).toHaveLength(1);
    quiet.release();
    await tick();

    h.runtime.beginRun(owner.ownerId);
    const later = h.runtime.acquire(owner);
    try {
      const hint = await later.bridge.click("old:e1");
      expect(hint.detail).toContain("during an earlier request");
      expect(hint.detail).toContain("use browser_navigate with the intended URL to reopen");
      expect(h.openOptions).toHaveLength(1);
      expect(await later.bridge.navigate("https://example.com/work")).toMatchObject({ ok: true });
      expect(h.openOptions).toHaveLength(2);
    } finally {
      later.release();
      h.runtime.closeAll();
    }
  });

  test("a new run does not reopen a target the user closes during that run", async () => {
    const h = harness();
    const lease = h.runtime.acquire(owner);
    try {
      await lease.bridge.navigate("https://example.com/one");
      h.closeTarget();
      h.runtime.beginRun(owner.ownerId);
      expect(await lease.bridge.navigate("https://example.com/two")).toMatchObject({ ok: true });
      h.closeTarget();
      expect(await lease.bridge.navigate("https://example.com/three")).toMatchObject({
        code: "TARGET_CLOSED",
      });
      expect(h.openOptions).toHaveLength(2);
    } finally {
      lease.release();
      h.runtime.closeAll();
    }
  });

  test("idle reclamation retains only a closed logical handle and requires explicit navigation", async () => {
    const h = harness({ idleTtlMs: 5 });
    const first = h.runtime.acquire(owner);
    await first.bridge.navigate("https://example.com/work");
    const [before] = await first.bridge.listTabs();
    first.release();
    await tick();
    expect(h.runtime.stats().liveTargets).toBe(0);

    const resumed = h.runtime.acquire(owner);
    expect(await resumed.bridge.listTabs()).toEqual([
      { ...before!, active: false, status: "closed" },
    ]);
    const stale = await resumed.bridge.switchTab(before!.tabId);
    expect(stale).toMatchObject({ ok: false, code: "TARGET_CLOSED", retryable: false });
    expect(stale.detail).toContain("browser_navigate");
    expect(stale.detail).toContain("Use browser_navigate with the intended URL to reopen");
    expect(stale.detail).toContain("https://example.com/work");
    expect(await resumed.bridge.click("old:e1")).toMatchObject({ code: "TARGET_CLOSED" });
    expect((await resumed.bridge.readContent()).detail).toContain("old element refs");
    expect(h.openOptions).toHaveLength(1);

    expect(await resumed.bridge.navigate("https://example.com/work")).toMatchObject({ ok: true });
    expect(await resumed.bridge.listTabs()).toEqual([{ ...before!, status: "open" }]);
    expect(await resumed.bridge.switchTab(before!.tabId)).toMatchObject({ ok: true });
    expect(h.openOptions).toHaveLength(2);
    expect(h.openOptions[1]).toMatchObject({
      partition: owner.partition,
      show: false,
      url: "about:blank",
    });
    resumed.release();
    h.runtime.closeAll();
  });

  test("capacity reclamation never redirects an old handle to another task", async () => {
    const h = harness({ maxTargets: 1 });
    const first = h.runtime.acquire(owner);
    const [before] = await first.bridge.listTabs();
    first.release();
    const second = h.runtime.acquire({ ownerId: "task-2", partition: "persist:workspace-2" });
    await second.bridge.navigate("https://other.example/");
    expect(await second.bridge.switchTab(before!.tabId)).toMatchObject({
      ok: false,
      code: "FAILED",
      retryable: false,
    });
    const resumed = h.runtime.acquire(owner);
    const result = await resumed.bridge.switchTab(before!.tabId);
    expect(result.code).toBe("TARGET_CLOSED");
    expect(result.detail).toContain("capacity");
    expect(result.detail).toContain("Use browser_navigate with the intended URL to reopen");
    expect(h.openOptions).toHaveLength(2);
    expect(h.state.url).toBe("https://other.example/");
    resumed.release();
    second.release();
    h.runtime.closeAll();
  });

  test("remembered handles remain bound to their original workspace partition", async () => {
    const h = harness({ idleTtlMs: 5 });
    const first = h.runtime.acquire(owner);
    await first.bridge.snapshot();
    first.release();
    await tick();
    expect(() => h.runtime.acquire({ ...owner, partition: "persist:other-workspace" })).toThrow(
      "another partition",
    );
    h.runtime.closeAll();
  });

  test("explicit owner close forgets continuity and revokes old leases", async () => {
    const h = harness();
    const first = h.runtime.acquire(owner);
    const [before] = await first.bridge.listTabs();
    h.runtime.close(owner.ownerId);
    expect(await first.bridge.navigate("https://example.com/")).toMatchObject({ ok: false });
    const replacement = h.runtime.acquire(owner);
    expect(await replacement.bridge.switchTab(before!.tabId)).toMatchObject({
      ok: false,
      retryable: false,
    });
    expect(h.openOptions).toHaveLength(1);
    const [after] = await replacement.bridge.listTabs();
    expect(after!.tabId).not.toBe(before!.tabId);
    first.release();
    replacement.release();
    h.runtime.closeAll();
  });

  test("released leases cannot open a target again", async () => {
    const h = harness();
    const lease = h.runtime.acquire(owner);
    lease.release();
    const result = await lease.bridge.navigate("https://example.com/");
    expect(result).toMatchObject({ ok: false });
    expect(result.detail).toContain("released");
    expect(h.openOptions).toHaveLength(0);
    h.runtime.closeAll();
  });

  test("continuity metadata expires and old IDs fail without opening a page", async () => {
    let now = 100;
    const h = harness({ idleTtlMs: 5, continuityTtlMs: 50, now: () => now });
    const lease = h.runtime.acquire(owner);
    const [before] = await lease.bridge.listTabs();
    lease.release();
    await tick();
    now += 51;
    const next = h.runtime.acquire(owner);
    expect(await next.bridge.switchTab(before!.tabId)).toMatchObject({
      code: "FAILED",
      retryable: false,
    });
    expect(h.openOptions).toHaveLength(1);
    next.release();
    h.runtime.closeAll();
  });

  test("caps remembered metadata while retaining the newest task", async () => {
    const h = harness({ maxTargets: 1, maxRememberedTargets: 1 });
    const first = h.runtime.acquire(owner);
    const [firstTab] = await first.bridge.listTabs();
    first.release();
    const secondOwner = { ownerId: "task-2", partition: owner.partition };
    const second = h.runtime.acquire(secondOwner);
    const [secondTab] = await second.bridge.listTabs();
    second.release();
    const third = h.runtime.acquire({ ownerId: "task-3", partition: owner.partition });
    await third.bridge.snapshot();
    const forgotten = h.runtime.acquire(owner);
    expect(await forgotten.bridge.switchTab(firstTab!.tabId)).toMatchObject({ code: "FAILED" });
    const remembered = h.runtime.acquire(secondOwner);
    expect(await remembered.bridge.switchTab(secondTab!.tabId)).toMatchObject({
      code: "TARGET_CLOSED",
    });
    expect(h.openOptions).toHaveLength(3);
    forgotten.release();
    remembered.release();
    third.release();
    h.runtime.closeAll();
  });

  test("an in-flight action survives lease release and idle/capacity reclamation", async () => {
    let finish!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const h = harness({
      idleTtlMs: 5,
      maxTargets: 1,
      overrides: {
        click: async () => {
          started();
          await pending;
          return { ok: true };
        },
      },
    });
    const first = h.runtime.acquire(owner);
    const action = first.bridge.click("e1");
    await running;
    first.release();
    await tick();
    const second = h.runtime.acquire({ ownerId: "task-2", partition: owner.partition });
    expect((await second.bridge.snapshot()).detail).toContain("target limit reached");
    expect(h.runtime.stats().liveTargets).toBe(1);
    finish();
    expect(await action).toMatchObject({ ok: true });
    await tick();
    expect(h.runtime.stats().liveTargets).toBe(0);
    second.release();
    h.runtime.closeAll();
  });
});

test("closing an owner during target creation closes the late host without resurrecting the lease", async () => {
  let finish!: () => void;
  let started!: () => void;
  const opening = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const h = harness({
    beforeOpen: async () => {
      started();
      await pending;
    },
  });
  const lease = h.runtime.acquire({
    ownerId: "child-binding-1",
    partition: "persist:parent-profile",
  });
  const snapshot = lease.bridge.snapshot();
  await opening;
  h.runtime.close("child-binding-1");
  finish();
  expect((await snapshot).detail).toContain("released while opening");
  expect(h.state.closed).toBe(true);
  expect(h.runtime.stats()).toEqual({ entries: 0, liveTargets: 0, leased: 0 });
  expect(await lease.bridge.navigate("https://example.com/")).toMatchObject({ ok: false });
  expect(h.openOptions).toHaveLength(1);
  lease.release();
  h.runtime.closeAll();
});
