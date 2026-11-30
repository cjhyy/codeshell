import { describe, expect, spyOn, test } from "bun:test";
import type { BrowserBridge } from "@cjhyy/code-shell-core";
import type { BrowserRuntimeLike } from "./runtime.js";
import {
  beginBrowserRunForSession,
  beginBrowserRunForStartedRun,
  cancelBrowserActionsForStoppedRun,
  interactiveBrowserRuntimeOwner,
  dispatchInteractiveBrowserRuntimeAction,
  releaseChildBrowserRuntime,
  activateChildBrowserRuntime,
} from "./dispatch.js";
import { builtInTabClaimBackend } from "./built-in-handoff.js";
import { chromeExtensionBackend } from "./chrome-extension-singleton.js";
import { panelAccessRequests } from "./panel-access-request.js";
import type { SessionPanelTabs } from "./session-tabs.js";
import {
  browserConfirmationRequest,
  confirmBrowserAction,
  installBrowserHostHooks,
  sessionIdForRuntimeOwner,
} from "./host-hooks.js";

function runtimeDispatchTestBridge(overrides: Partial<BrowserBridge> = {}): BrowserBridge {
  return {
    snapshot: async () => ({ url: "about:blank", elements: [] }),
    click: async () => ({ ok: true }),
    type: async () => ({ ok: true }),
    navigate: async () => ({ ok: true }),
    scroll: async () => ({ ok: true }),
    readContent: async () => ({ ok: true, url: "about:blank", text: "" }),
    extractLinks: async () => ({
      ok: true,
      url: "about:blank",
      links: [],
      images: [],
      videos: [],
    }),
    waitForLoad: async () => ({ ok: true }),
    hover: async () => ({ ok: true }),
    selectOption: async () => ({ ok: true }),
    pressKey: async () => ({ ok: true }),
    fetchImages: async () => [],
    screenshot: async () => ({ ok: true }),
    listTabs: async () => [],
    switchTab: async () => ({ ok: true }),
    ...overrides,
  };
}

describe("interactive Browser Runtime dispatch", () => {
  test.each(["builtin", "chrome"])(
    "takeover preserves an ended %s grant instead of allocating a different page",
    async (source) => {
      const paused = JSON.stringify({ ok: false, code: "NEEDS_HUMAN", detail: "grant ended" });
      const builtin = spyOn(builtInTabClaimBackend, "dispatch").mockResolvedValue(
        source === "builtin" ? paused : undefined,
      );
      const chrome = spyOn(chromeExtensionBackend, "dispatch").mockResolvedValue(paused);
      let acquisitions = 0;
      const runtime: BrowserRuntimeLike = {
        async acquire() {
          acquisitions++;
          throw new Error("must not allocate another page");
        },
        close() {},
        closeAll() {},
      };
      try {
        const request = { action: "requestTakeover" } as const;
        expect(await dispatchInteractiveBrowserRuntimeAction("ended-grant", request, runtime)).toBe(
          paused,
        );
        expect(acquisitions).toBe(0);
        expect(builtin).toHaveBeenCalledWith("ended-grant", request);
        if (source === "chrome") expect(chrome).toHaveBeenCalledWith("ended-grant", request);
        else expect(chrome).not.toHaveBeenCalled();
      } finally {
        builtin.mockRestore();
        chrome.mockRestore();
      }
    },
  );

  test("reveals the exact task-owned runtime target for human takeover", async () => {
    let shown = 0;
    let released = 0;
    const acquisitions: Array<Record<string, unknown>> = [];
    const runtime: BrowserRuntimeLike = {
      acquire: async (options) => {
        acquisitions.push(options);
        return {
          ...options,
          backendKind: "in-app",
          canReveal: true,
          bridge: runtimeDispatchTestBridge(),
          show: async () => {
            shown += 1;
          },
          hide: () => undefined,
          release: () => {
            released += 1;
          },
        };
      },
      close: () => undefined,
      closeAll: () => undefined,
    };

    const result = JSON.parse(
      await dispatchInteractiveBrowserRuntimeAction(
        "s-visible",
        { action: "requestTakeover" },
        runtime,
      ),
    );

    expect(acquisitions).toEqual([
      {
        ownerId: "interactive:s-visible",
        profileId: "s-visible",
        visibility: "full",
        title: "CodeShell Browser Runtime — 需要你接管",
      },
    ]);
    expect(shown).toBe(1);
    expect(released).toBe(1);
    expect(result).toMatchObject({ ok: true, code: "NEEDS_HUMAN" });
    expect(result.detail).toContain("separate Browser Runtime window");
    expect(result.detail).toContain("not the docked BrowserPanel tab");
  });

  test("targets a task-owned in-app runtime tab, including tab operations", async () => {
    const acquisitions: Array<Record<string, unknown>> = [];
    let released = 0;
    let runtimeTabsRead = 0;
    const runtime: BrowserRuntimeLike = {
      acquire: async (options) => {
        acquisitions.push(options);
        return {
          ...options,
          backendKind: "in-app",
          canReveal: true,
          bridge: runtimeDispatchTestBridge({
            listTabs: async () => {
              runtimeTabsRead += 1;
              return [
                {
                  tabId: "runtime-tab",
                  url: "https://runtime.test/",
                  title: "Runtime",
                  active: true,
                },
              ];
            },
          }),
          show: async () => undefined,
          hide: () => undefined,
          release: () => {
            released += 1;
          },
        };
      },
      close: () => undefined,
      closeAll: () => undefined,
    };

    // Listing alone never opens the Session's own tab; driving it does.
    await dispatchInteractiveBrowserRuntimeAction("s-1", { action: "snapshot" }, runtime);
    const result = JSON.parse(
      await dispatchInteractiveBrowserRuntimeAction("s-1", { action: "listTabs" }, runtime),
    );

    const lease = {
      ownerId: "interactive:s-1",
      profileId: "s-1",
      visibility: "milestones",
      title: "CodeShell Browser Runtime — 需要你接管",
    };
    expect(acquisitions).toEqual([lease, lease]);
    expect(result).toEqual([
      {
        tabId: "runtime-tab",
        url: "https://runtime.test/",
        title: "Runtime",
        active: true,
        placement: "hidden",
      },
    ]);
    expect(runtimeTabsRead).toBe(1);
    expect(released).toBe(2);
  });

  test("releases the runtime lease after a dispatch failure", async () => {
    let released = 0;
    const runtime: BrowserRuntimeLike = {
      acquire: async (options) => ({
        ...options,
        backendKind: "in-app",
        canReveal: true,
        bridge: runtimeDispatchTestBridge({
          snapshot: async () => {
            throw new Error("runtime target crashed");
          },
        }),
        show: async () => undefined,
        hide: () => undefined,
        release: () => {
          released += 1;
        },
      }),
      close: () => undefined,
      closeAll: () => undefined,
    };

    const result = JSON.parse(
      await dispatchInteractiveBrowserRuntimeAction("s-1", { action: "snapshot" }, runtime),
    );

    expect(result).toMatchObject({ ok: false, detail: "runtime target crashed" });
    expect(released).toBe(1);
  });
});

test("child targets share the parent profile while isolating owners and resumed bindings", async () => {
  const acquired: Array<{ ownerId: string; profileId?: string }> = [];
  const closed: string[] = [];
  const runtime: BrowserRuntimeLike = {
    async acquire(options) {
      acquired.push(options);
      return {
        ...options,
        backendKind: "in-app",
        canReveal: true,
        bridge: runtimeDispatchTestBridge(),
        show: async () => {},
        hide() {},
        release() {},
      };
    },
    close: (owner) => {
      closed.push(owner);
    },
    closeAll() {},
  };
  const unknown = { sourceSessionId: "child-unknown", bindingId: "never-activated" };
  expect(
    JSON.parse(
      await dispatchInteractiveBrowserRuntimeAction(
        "parent",
        { action: "navigate", url: "https://example.com" },
        runtime,
        unknown,
      ),
    ),
  ).toMatchObject({ ok: false, code: "TARGET_CLOSED" });
  expect(acquired).toHaveLength(0);
  const a = { sourceSessionId: "child-a", bindingId: "run-1" };
  const b = { sourceSessionId: "child-b", bindingId: "run-2" };
  for (const child of [a, b]) {
    activateChildBrowserRuntime("parent", child);
    await dispatchInteractiveBrowserRuntimeAction(
      "parent",
      { action: "navigate", url: "https://example.com" },
      runtime,
      child,
    );
  }
  expect(acquired.map((o) => o.profileId)).toEqual(["parent", "parent"]);
  expect(acquired[0].ownerId).not.toBe(acquired[1].ownerId);
  expect(acquired[0].ownerId).not.toBe("interactive:parent");
  releaseChildBrowserRuntime("parent", a, runtime);
  expect(closed).toEqual([acquired[0].ownerId]);
  expect(
    JSON.parse(
      await dispatchInteractiveBrowserRuntimeAction("parent", { action: "snapshot" }, runtime, a),
    ),
  ).toMatchObject({ ok: false, code: "TARGET_CLOSED" });
  expect(acquired).toHaveLength(2);
  const resumed = { ...a, bindingId: "resumed" };
  activateChildBrowserRuntime("parent", resumed);
  await dispatchInteractiveBrowserRuntimeAction("parent", { action: "snapshot" }, runtime, resumed);
  expect(acquired).toHaveLength(3);
  expect(acquired[2].ownerId).not.toBe(acquired[0].ownerId);
  releaseChildBrowserRuntime("parent", b, runtime);
  releaseChildBrowserRuntime("parent", resumed, runtime);
});

test("a released child cannot navigate when its pending acquire finishes late", async () => {
  let resolveAcquire!: () => void;
  let navigations = 0;
  const closed: string[] = [];
  const runtime: BrowserRuntimeLike = {
    async acquire(options) {
      await new Promise<void>((resolve) => {
        resolveAcquire = resolve;
      });
      return {
        ...options,
        backendKind: "in-app",
        canReveal: true,
        bridge: runtimeDispatchTestBridge({
          navigate: async () => {
            navigations++;
            return { ok: true };
          },
        }),
        show: async () => {},
        hide() {},
        release() {},
      };
    },
    close(owner) {
      closed.push(owner);
    },
    closeAll() {},
  };
  const child = { sourceSessionId: "child-late", bindingId: "run-late" };
  activateChildBrowserRuntime("parent", child);
  const pending = dispatchInteractiveBrowserRuntimeAction(
    "parent",
    { action: "navigate", url: "https://example.com" },
    runtime,
    child,
  );
  releaseChildBrowserRuntime("parent", child, runtime);
  // A long-lived pending acquire stays cancelled regardless of later child lifecycles.
  for (let index = 0; index < 2050; index++) {
    releaseChildBrowserRuntime(
      "parent",
      { sourceSessionId: "other-child", bindingId: `run-${index}` },
      { ...runtime, close() {} },
    );
  }
  resolveAcquire();
  expect(JSON.parse(await pending)).toMatchObject({ ok: false, code: "TARGET_CLOSED" });
  expect(navigations).toBe(0);
  expect(closed).toHaveLength(2);
});

test("Stop abandons the stopped session's in-flight browser actions, including its children", () => {
  const cancelled: string[] = [];
  const runtime = {
    acquire: async () => {
      throw new Error("unused");
    },
    close: () => undefined,
    closeAll: () => undefined,
    cancelPending: (ownerId: string) => cancelled.push(ownerId),
  } as unknown as BrowserRuntimeLike;
  const child = { sourceSessionId: "stop-child", bindingId: "stop-run" };
  activateChildBrowserRuntime("stopped", child);
  activateChildBrowserRuntime("other", { sourceSessionId: "other-child", bindingId: "other-run" });
  try {
    expect(
      cancelBrowserActionsForStoppedRun(
        { method: "agent/cancel", params: { sessionId: "stopped" } },
        runtime,
      ),
    ).toBe(true);
    expect(cancelled).toEqual([
      interactiveBrowserRuntimeOwner("stopped"),
      `${interactiveBrowserRuntimeOwner("stopped")}:child:stop-child:stop-run`,
    ]);
    expect(
      cancelBrowserActionsForStoppedRun(
        { method: "agent/run", params: { sessionId: "stopped" } },
        runtime,
      ),
    ).toBe(false);
    expect(cancelled).toHaveLength(2);
  } finally {
    releaseChildBrowserRuntime("stopped", child, runtime);
    releaseChildBrowserRuntime(
      "other",
      { sourceSessionId: "other-child", bindingId: "other-run" },
      runtime,
    );
  }
});

test("a new agent/run lets the session's user-closed task window reopen", () => {
  const begun: string[] = [];
  const runtime = {
    acquire: async () => {
      throw new Error("unused");
    },
    close: () => undefined,
    closeAll: () => undefined,
    beginRun: (ownerId: string) => begun.push(ownerId),
  } as unknown as BrowserRuntimeLike;
  expect(
    beginBrowserRunForStartedRun({ method: "agent/run", params: { sessionId: "s1" } }, runtime),
  ).toBe(true);
  expect(begun).toEqual([interactiveBrowserRuntimeOwner("s1")]);
  expect(
    beginBrowserRunForStartedRun({ method: "agent/cancel", params: { sessionId: "s1" } }, runtime),
  ).toBe(false);
  expect(beginBrowserRunForStartedRun({ method: "agent/run", params: {} }, runtime)).toBe(false);
  expect(begun).toHaveLength(1);
});

test("an external-runtime user turn resets the same per-request browser state", () => {
  const begun: string[] = [];
  const asked: string[] = [];
  const runtime = { beginRun: (ownerId: string) => begun.push(ownerId) } as never;
  beginBrowserRunForSession("s1", runtime, { beginRun: (id) => asked.push(id) });
  expect(begun).toEqual([interactiveBrowserRuntimeOwner("s1")]);
  // A declined panel request may be asked again on the user's next message.
  expect(asked).toEqual(["s1"]);
});

test("a child task cannot ask the user for their BrowserPanel tab", async () => {
  const child = { sourceSessionId: "panel-child", bindingId: "panel-run" };
  activateChildBrowserRuntime("panel-parent", child);
  const runtime = {
    acquire: async () => {
      throw new Error("a refused request must not acquire a target");
    },
    close: () => undefined,
    closeAll: () => undefined,
  } as unknown as BrowserRuntimeLike;
  try {
    const out = JSON.parse(
      await dispatchInteractiveBrowserRuntimeAction(
        "panel-parent",
        { action: "requestPanelAccess" },
        runtime,
        child,
      ),
    );
    expect(out).toMatchObject({ ok: false, code: "FAILED" });
    expect(out.detail).toContain("child task");
  } finally {
    releaseChildBrowserRuntime("panel-parent", child, runtime);
  }
});

describe("browser host hooks", () => {
  test("a runtime owner maps to the Session whose user answers for it", () => {
    expect(sessionIdForRuntimeOwner("interactive:s-1")).toBe("s-1");
    expect(sessionIdForRuntimeOwner("interactive:s-1:child:worker:run-2")).toBe("s-1");
    // Unattended work has no one to ask.
    expect(sessionIdForRuntimeOwner("automation:job-9")).toBeUndefined();
    expect(sessionIdForRuntimeOwner("interactive:")).toBeUndefined();
  });

  test("a confirmation is refused without a host, and withdrawn when it is not answered in time", async () => {
    installBrowserHostHooks(undefined);
    const click = (element: string) => ({ action: "click", element, host: "shop.example.test" });
    expect(await confirmBrowserAction("s-1", click("pay"))).toBe(false);

    const seen: Array<[string, string | undefined]> = [];
    let withdrawn = false;
    installBrowserHostHooks({
      confirm: (sessionId, confirmation, signal) => {
        seen.push([sessionId, confirmation.element]);
        if (confirmation.element === "slow") {
          return new Promise<boolean>((resolve) =>
            signal.addEventListener("abort", () => {
              withdrawn = true;
              resolve(false);
            }),
          );
        }
        return Promise.resolve(confirmation.element === "yes");
      },
    });
    try {
      expect(await confirmBrowserAction("s-1", click("yes"))).toBe(true);
      expect(await confirmBrowserAction("s-1", click("no"))).toBe(false);
      expect(await confirmBrowserAction("s-1", click("slow"), 5)).toBe(false);
      expect(withdrawn).toBe(true);
      expect(seen.map(([sessionId]) => sessionId)).toEqual(["s-1", "s-1", "s-1"]);
    } finally {
      installBrowserHostHooks(undefined);
    }
  });

  test("the confirmation card is asked in every permission mode and never remembered", () => {
    const pay = { action: "click", element: "Pay now", host: "shop.example.test" };
    expect(browserConfirmationRequest(pay)).toEqual({
      toolName: "Browser: confirm action",
      description: "浏览器高后果操作：click「Pay now」（shop.example.test）",
      args: pay,
      riskLevel: "high",
      onceOnly: true,
      mustAsk: true,
      browserConfirm: pay,
    });
    // Typed text is never carried, only that it looked like a card number.
    expect(
      browserConfirmationRequest({ action: "type", host: "pay.example.test", secretInput: true })
        .description,
    ).toBe("浏览器敏感输入：写入形似卡号的内容（pay.example.test）");
  });
});

describe("the panel tabs of a Session's browser", () => {
  function panelTabs(overrides: Partial<SessionPanelTabs> = {}): SessionPanelTabs {
    return {
      list: () => [
        {
          tabId: "41",
          url: "https://mail.example.test/",
          title: "Mail",
          active: false,
          status: "open",
          placement: "panel",
          focused: true,
        },
        {
          tabId: "42",
          url: "https://docs.example.test/",
          title: "Docs",
          active: false,
          status: "open",
          placement: "window",
        },
      ],
      guestIdFor: (_sessionId, tabId) =>
        tabId === "41" || tabId === "42" ? Number(tabId) : undefined,
      focusedGuestId: () => 41,
      open: async () => 43,
      ...overrides,
    };
  }

  /** A runtime whose own tab answers with `bridge`, counting how often it is reached. */
  function ownTabRuntime(bridge: Partial<BrowserBridge> = {}) {
    const acquisitions: string[] = [];
    const runtime: BrowserRuntimeLike = {
      acquire: async (options) => {
        acquisitions.push(options.ownerId);
        return {
          ...options,
          backendKind: "in-app",
          canReveal: true,
          bridge: runtimeDispatchTestBridge(bridge),
          show: async () => undefined,
          hide: () => undefined,
          release: () => undefined,
        };
      },
      close: () => undefined,
      closeAll: () => undefined,
    };
    return { runtime, acquisitions };
  }

  const selected = (sessionId: string, guestId: number) => ({
    granted: true as const,
    sessionId,
    guestId,
    url: "https://mail.example.test/",
    title: "Mail",
  });

  test("list_tabs shows the Session's own tab and every panel tab without opening a window", async () => {
    const status = spyOn(builtInTabClaimBackend, "status").mockImplementation((sessionId) => ({
      granted: false,
      sessionId,
    }));
    const { runtime, acquisitions } = ownTabRuntime();
    try {
      const list = () =>
        dispatchInteractiveBrowserRuntimeAction(
          "tabs-fresh",
          { action: "listTabs" },
          runtime,
          undefined,
          panelTabs(),
        ).then((json) => JSON.parse(json));
      expect(await list()).toEqual([
        {
          tabId: "background",
          url: "",
          title: "",
          active: true,
          status: "open",
          placement: "hidden",
        },
        expect.objectContaining({ tabId: "41", placement: "panel", focused: true, active: false }),
        expect.objectContaining({ tabId: "42", placement: "window", active: false }),
      ]);
      // The selected panel tab is the active one; the Session's own tab is not.
      status.mockImplementation((sessionId) => selected(sessionId, 41));
      const tabs = await list();
      expect(
        tabs.map((tab: { tabId: string; active: boolean }) => [tab.tabId, tab.active]),
      ).toEqual([
        ["background", false],
        ["41", true],
        ["42", false],
      ]);
      expect(acquisitions).toEqual([]);
    } finally {
      status.mockRestore();
    }
  });

  test("switch_tab selects a panel tab from the Host and leaves it only for an accepted own-tab id", async () => {
    const grant = spyOn(builtInTabClaimBackend, "grantFromHost").mockImplementation(
      (sessionId, guestId) => selected(sessionId, guestId),
    );
    const clear = spyOn(builtInTabClaimBackend, "clearSession").mockImplementation(() => {});
    const claimed = spyOn(builtInTabClaimBackend, "dispatch").mockResolvedValue(undefined);
    let accept = false;
    const { runtime, acquisitions } = ownTabRuntime({
      switchTab: async () => (accept ? { ok: true } : { ok: false, code: "FAILED" }),
    });
    const switchTo = (tabId: string) =>
      dispatchInteractiveBrowserRuntimeAction(
        "tabs-switch",
        { action: "switchTab", tabId },
        runtime,
        undefined,
        panelTabs(),
      ).then((json) => JSON.parse(json));
    try {
      const picked = await switchTo("41");
      expect(picked).toMatchObject({ ok: true, code: "OK" });
      expect(picked.detail).toContain("Mail");
      expect(grant).toHaveBeenCalledWith("tabs-switch", 41);
      // Selecting a panel tab needs neither the user nor the Session's own tab.
      expect(acquisitions).toEqual([]);
      expect(claimed).not.toHaveBeenCalled();

      expect(await switchTo("task-tab-unknown")).toMatchObject({ ok: false });
      expect(clear).not.toHaveBeenCalled();
      accept = true;
      expect(await switchTo("background")).toMatchObject({ ok: true });
      expect(clear).toHaveBeenCalledWith("tabs-switch");
    } finally {
      grant.mockRestore();
      clear.mockRestore();
      claimed.mockRestore();
    }
  });

  test("a panel access request selects the tab the user is viewing without asking anyone", async () => {
    const grant = spyOn(builtInTabClaimBackend, "grantFromHost").mockImplementation(
      (sessionId, guestId) => selected(sessionId, guestId),
    );
    const asked = spyOn(panelAccessRequests, "request");
    const { runtime, acquisitions } = ownTabRuntime();
    const request = (panel: SessionPanelTabs) =>
      dispatchInteractiveBrowserRuntimeAction(
        "tabs-access",
        { action: "requestPanelAccess" },
        runtime,
        undefined,
        panel,
      ).then((json) => JSON.parse(json));
    try {
      expect(await request(panelTabs())).toMatchObject({ ok: true, code: "OK" });
      expect(grant).toHaveBeenCalledWith("tabs-access", 41);
      expect(await request(panelTabs({ focusedGuestId: () => undefined }))).toMatchObject({
        ok: false,
        code: "NEEDS_HUMAN",
      });
      expect(asked).not.toHaveBeenCalled();
      expect(acquisitions).toEqual([]);
    } finally {
      grant.mockRestore();
      asked.mockRestore();
    }
  });

  test('navigate with show:"panel" opens the page for the user and drives it there', async () => {
    const status = spyOn(builtInTabClaimBackend, "status").mockImplementation((sessionId) => ({
      granted: false,
      sessionId,
    }));
    const grant = spyOn(builtInTabClaimBackend, "grantFromHost").mockImplementation(
      (sessionId, guestId) => selected(sessionId, guestId),
    );
    const claimed = spyOn(builtInTabClaimBackend, "dispatch").mockResolvedValue(
      JSON.stringify({ ok: true, loadState: "complete" }),
    );
    const opened: string[] = [];
    let guest: number | undefined = 43;
    const panel = panelTabs({
      open: async (_sessionId, url) => {
        opened.push(url);
        return guest;
      },
    });
    const { runtime, acquisitions } = ownTabRuntime();
    const navigate = (url: string) =>
      dispatchInteractiveBrowserRuntimeAction(
        "tabs-open",
        { action: "navigate", url, show: "panel" },
        runtime,
        undefined,
        panel,
      ).then((json) => JSON.parse(json));
    try {
      expect(await navigate("https://shop.example.test/cart")).toMatchObject({ ok: true });
      expect(opened).toEqual(["https://shop.example.test/cart"]);
      expect(grant).toHaveBeenCalledWith("tabs-open", 43);

      // Nothing can show the panel: say so, and never fall back silently.
      guest = undefined;
      const failed = await navigate("https://shop.example.test/cart");
      expect(failed).toMatchObject({ ok: false });
      expect(failed.detail).toContain('show:"hidden"');

      expect(await navigate("file:///etc/hosts")).toMatchObject({
        ok: false,
        code: "INVALID_ARGS",
      });
      expect(opened).toHaveLength(2);

      // Driving a tab the user opened: their page stays, this one gets a new tab.
      guest = 44;
      status.mockImplementation((sessionId) => selected(sessionId, 41));
      expect(await navigate("https://shop.example.test/next")).toMatchObject({ ok: true });
      expect(opened).toEqual([
        "https://shop.example.test/cart",
        "https://shop.example.test/cart",
        "https://shop.example.test/next",
      ]);
      expect(claimed).not.toHaveBeenCalled();
      expect(grant).toHaveBeenLastCalledWith("tabs-open", 44);

      // Driving a tab it opened itself: the next page loads there, not in one more tab.
      status.mockImplementation((sessionId) => selected(sessionId, 44));
      expect(await navigate("https://shop.example.test/checkout")).toMatchObject({ ok: true });
      expect(claimed).toHaveBeenCalledWith("tabs-open", {
        action: "navigate",
        url: "https://shop.example.test/checkout",
      });
      expect(opened).toHaveLength(3);
      // Another conversation's own tab ids mean nothing here.
      expect(
        JSON.parse(
          await dispatchInteractiveBrowserRuntimeAction(
            "tabs-open-other",
            { action: "navigate", url: "https://shop.example.test/other", show: "panel" },
            runtime,
            undefined,
            panel,
          ),
        ),
      ).toMatchObject({ ok: true });
      expect(opened).toHaveLength(4);
      expect(acquisitions).toEqual([]);
    } finally {
      status.mockRestore();
      grant.mockRestore();
      claimed.mockRestore();
    }
  });

  test('navigate with show:"hidden" returns to the Session\'s own tab', async () => {
    const clear = spyOn(builtInTabClaimBackend, "clearSession").mockImplementation(() => {});
    const claimed = spyOn(builtInTabClaimBackend, "dispatch");
    const urls: string[] = [];
    const { runtime, acquisitions } = ownTabRuntime({
      navigate: async (url) => {
        urls.push(url);
        return { ok: true };
      },
    });
    try {
      const out = JSON.parse(
        await dispatchInteractiveBrowserRuntimeAction(
          "tabs-hidden",
          { action: "navigate", url: "https://example.test/", show: "hidden" },
          runtime,
          undefined,
          panelTabs(),
        ),
      );
      expect(out).toMatchObject({ ok: true });
      expect(clear).toHaveBeenCalledWith("tabs-hidden");
      expect(claimed).not.toHaveBeenCalled();
      expect(urls).toEqual(["https://example.test/"]);
      expect(acquisitions).toEqual(["interactive:tabs-hidden"]);
    } finally {
      clear.mockRestore();
      claimed.mockRestore();
    }
  });

  test("a child task never reaches a panel tab", async () => {
    const child = { sourceSessionId: "tabs-child", bindingId: "tabs-run" };
    activateChildBrowserRuntime("tabs-parent", child);
    const grant = spyOn(builtInTabClaimBackend, "grantFromHost");
    const switched: string[] = [];
    const { runtime } = ownTabRuntime({
      switchTab: async (tabId) => {
        switched.push(tabId);
        return { ok: false, code: "FAILED" };
      },
    });
    try {
      const out = JSON.parse(
        await dispatchInteractiveBrowserRuntimeAction(
          "tabs-parent",
          { action: "switchTab", tabId: "41" },
          runtime,
          child,
          panelTabs(),
        ),
      );
      // The id is answered by the child's own runtime target, which does not know it.
      expect(out).toMatchObject({ ok: false });
      expect(switched).toEqual(["41"]);
      expect(grant).not.toHaveBeenCalled();
    } finally {
      grant.mockRestore();
      releaseChildBrowserRuntime("tabs-parent", child, runtime);
    }
  });
});
