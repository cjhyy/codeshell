import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NEW_TAB } from "../browser/types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { BrowserAddressField, BrowserPanel } from "./BrowserPanel";

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function findElements(node: unknown, tagName: string): any[] {
  const current = node as { tagName?: string; childNodes?: unknown[] };
  return [
    ...(current.tagName === tagName ? [current] : []),
    ...(current.childNodes ?? []).flatMap((child) => findElements(child, tagName)),
  ];
}

let root: Root | null = null;
let container: HTMLElement;
let url = "https://committed.example/path";
let draft = url;
let copyResult = true;
let rejectOpen = false;
const copied: string[] = [];
const opened: string[] = [];
const toasts: Array<{ message: string; variant?: string }> = [];

const runtime = {
  openExternal: async (value: string) => {
    opened.push(value);
    if (rejectOpen) throw new Error("OS rejected open");
  },
  copyText: async (value: string) => {
    copied.push(value);
    return copyResult;
  },
  toast: (value: { message: string; variant?: string }) => toasts.push(value),
};

async function render(): Promise<void> {
  await act(async () => {
    root?.render(
      <BrowserAddressField
        url={url}
        draft={draft}
        onDraftChange={(value) => {
          draft = value;
        }}
        onNavigate={() => undefined}
        runtime={runtime}
      />,
    );
    await flushMicrotasks();
  });
}

async function openContextMenu(): Promise<any[]> {
  const input = findElements(container, "INPUT")[0];
  await act(async () => {
    reactPropsOf(input).onContextMenu({
      preventDefault() {},
      metaKey: false,
      ctrlKey: false,
      clientX: 10,
      clientY: 20,
    });
    await flushMicrotasks();
  });
  return findElements(document.body, "BUTTON").filter(
    (node) => reactPropsOf(node).role === "menuitem",
  );
}

beforeEach(async () => {
  ensureMiniDom();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem: () => undefined },
  });
  Object.defineProperties(HTMLElement.prototype, {
    offsetWidth: { configurable: true, get: () => 240 },
    offsetHeight: { configurable: true, get: () => 80 },
  });
  Object.assign(window, {
    innerWidth: 1200,
    innerHeight: 800,
    requestAnimationFrame: (callback: () => void) => {
      callback();
      return 1;
    },
    cancelAnimationFrame: () => undefined,
  });
  url = "https://committed.example/path";
  draft = url;
  copyResult = true;
  rejectOpen = false;
  copied.length = 0;
  opened.length = 0;
  toasts.length = 0;
  container = document.createElement("div") as unknown as HTMLElement;
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = null;
});

describe("BrowserPanel address actions", () => {
  test("right-click copies the committed URL rather than the editable draft and reports result", async () => {
    const input = findElements(container, "INPUT")[0];
    await act(async () => {
      reactPropsOf(input).onChange({ target: { value: "https://draft.example/not-loaded" } });
      await flushMicrotasks();
    });

    let items = await openContextMenu();
    await act(async () => {
      reactPropsOf(items[0]).onClick();
      await flushMicrotasks();
    });
    expect(copied).toEqual(["https://committed.example/path"]);
    expect(toasts.at(-1)?.variant).toBe("success");

    copyResult = false;
    items = await openContextMenu();
    await act(async () => {
      reactPropsOf(items[0]).onClick();
      await flushMicrotasks();
    });
    expect(toasts.at(-1)?.variant).toBe("error");
  });

  test("Cmd/Ctrl opens exactly once, normal click does nothing, and rejection toasts", async () => {
    const props = reactPropsOf(findElements(container, "INPUT")[0]);
    props.onClick({ metaKey: false, ctrlKey: false, preventDefault() {} });
    expect(opened).toEqual([]);

    await act(async () => {
      props.onClick({ metaKey: true, ctrlKey: false, preventDefault() {} });
      await flushMicrotasks();
    });
    expect(opened).toEqual(["https://committed.example/path"]);

    rejectOpen = true;
    await act(async () => {
      props.onClick({ metaKey: false, ctrlKey: true, preventDefault() {} });
      await flushMicrotasks();
    });
    expect(opened).toHaveLength(2);
    expect(toasts.at(-1)?.variant).toBe("error");
  });

  test("NEW_TAB disables both actions and file/javascript URLs never open externally", async () => {
    url = NEW_TAB;
    draft = "";
    await render();
    let items = await openContextMenu();
    reactPropsOf(items[0]).onClick();
    reactPropsOf(items[1]).onClick();
    expect(copied).toEqual([]);
    expect(opened).toEqual([]);

    for (const blocked of ["file:///tmp/secret", "javascript:alert(1)"]) {
      url = blocked;
      draft = blocked;
      await render();
      const props = reactPropsOf(findElements(container, "INPUT")[0]);
      props.onClick({ metaKey: true, ctrlKey: false, preventDefault() {} });
      items = await openContextMenu();
      reactPropsOf(items[1]).onClick();
    }
    expect(opened).toEqual([]);
  });
});

test("a changed login partition remounts only the guest and retains the current tab URL", async () => {
  const registrations: Array<{ partition: string }> = [];
  const guests: Array<{ guestId: number; partition: string }> = [];
  Object.assign(window, {
    codeshell: {
      registerBrowserSessionBucket: (input: { partition: string }) => registrations.push(input),
      registerBrowserGuest: (g: { guestId: number; partition: string }) => guests.push(g),
      getBuiltInBrowserRuntimeHandoff: async () => ({ granted: false, sessionId: "session" }),
    },
  });
  const renderPanel = async (partition: string) => {
    await act(async () => {
      root?.render(
        <BrowserPanel
          cwd="/repo"
          bucket="project::session"
          engineSessionId="session"
          partition={partition}
          initialUrl="https://example.test/start"
        />,
      );
      await flushMicrotasks();
    });
  };
  const oldPartition = "persist:browser:project::session";
  const projectPartition = "persist:browser:p:project";
  await renderPanel(oldPartition);
  const original = findElements(container, "WEBVIEW")[0];
  expect(original).toBeDefined();
  original.canGoBack = () => false;
  original.canGoForward = () => false;
  original.getWebContentsId = () => 42;
  await act(async () => {
    original.dispatchEvent(new Event("dom-ready"));
    original.dispatchEvent(
      Object.assign(new Event("did-navigate"), { url: "https://example.test/current" }),
    );
    await flushMicrotasks();
  });
  await renderPanel(oldPartition);
  expect(findElements(container, "WEBVIEW")[0]).toBe(original);
  expect(guests.at(-1)).toMatchObject({ guestId: 42, partition: oldPartition });

  await renderPanel(projectPartition);
  const views = findElements(container, "WEBVIEW");
  expect(views).toHaveLength(1);
  expect(views[0]).not.toBe(original);
  expect(views[0].getAttribute("partition")).toBe(projectPartition);
  expect(views[0].getAttribute("src")).toBe("https://example.test/current");
  expect(registrations.at(-1)?.partition).toBe(projectPartition);
  expect(guests.some((g) => g.partition === projectPartition)).toBe(false);

  views[0].canGoBack = () => false;
  views[0].canGoForward = () => false;
  views[0].getWebContentsId = () => 43;
  await act(async () => {
    views[0].dispatchEvent(new Event("dom-ready"));
    views[0].dispatchEvent(
      Object.assign(new Event("did-navigate"), { url: "https://example.test/new-profile" }),
    );
    await flushMicrotasks();
  });
  expect(guests.at(-1)).toMatchObject({ guestId: 43, partition: projectPartition });
  const address = () => reactPropsOf(findElements(container, "INPUT")[0]).value;
  expect(address()).toBe("https://example.test/new-profile");
  await act(async () => {
    original.dispatchEvent(
      Object.assign(new Event("did-navigate"), { url: "https://example.test/stale" }),
    );
    await flushMicrotasks();
  });
  expect(address()).toBe("https://example.test/new-profile");
  await renderPanel(projectPartition);
  expect(findElements(container, "WEBVIEW")[0]).toBe(views[0]);
});

test("the panel registers its tab without prompting for a grant", async () => {
  const guests: number[] = [];
  Object.assign(window, {
    codeshell: {
      registerBrowserSessionBucket() {},
      registerBrowserGuest: ({ guestId }: { guestId: number }) => guests.push(guestId),
      getBuiltInBrowserRuntimeHandoff: async () => ({ granted: false, sessionId: "session" }),
    },
  });
  await act(async () => {
    root?.render(
      <BrowserPanel
        cwd="/repo"
        bucket="project::session"
        engineSessionId="session"
        partition="persist:browser:p:project"
        initialUrl="https://example.test/start"
      />,
    );
    await flushMicrotasks();
  });
  const view = findElements(container, "WEBVIEW")[0];
  Object.assign(view, {
    canGoBack: () => false,
    canGoForward: () => false,
    getWebContentsId: () => 42,
  });
  await act(async () => {
    view.dispatchEvent(new Event("dom-ready"));
    await flushMicrotasks();
  });
  expect(guests).toContain(42);
  expect(findElements(container, "BUTTON").some((b) => b.textContent === "用于当前对话")).toBe(
    false,
  );
});

test("a local .html page opens as a browser tab in the preview partition, named by its file path", async () => {
  const registrations: Array<{ partition: string }> = [];
  const guests: Array<{ guestId: number; partition: string }> = [];
  const minted: string[] = [];
  let token = 0;
  Object.assign(window, {
    codeshell: {
      registerBrowserSessionBucket: (input: { partition: string }) => registrations.push(input),
      registerBrowserGuest: (g: { guestId: number; partition: string }) => guests.push(g),
      getBuiltInBrowserRuntimeHandoff: async () => ({ granted: false, sessionId: "session" }),
      probeLocalhostPorts: async () => [],
      readLocalFilePreview: async (path: string, options?: { html?: boolean }) => {
        minted.push(path);
        token += 1;
        return options?.html
          ? { htmlPreviewUrl: `cshtml://${String(token).repeat(32)}/index.html` }
          : null;
      },
    },
  });
  const partition = "persist:browser:p:project";
  const renderPanel = async (openUrl?: { url: string; nonce: number }) => {
    await act(async () => {
      root?.render(
        <BrowserPanel
          cwd="/repo"
          bucket="project::session"
          engineSessionId="session"
          partition={partition}
          openUrl={openUrl}
        />,
      );
      await flushMicrotasks();
    });
  };
  await renderPanel({ url: "file:///repo/my%20site/index.html", nonce: 1 });
  expect(minted).toEqual(["/repo/my site/index.html"]);
  const views = findElements(container, "WEBVIEW");
  expect(views).toHaveLength(1);
  expect(views[0].getAttribute("partition")).toBe("codeshell-html-preview");
  expect(views[0].getAttribute("src")).toBe(`cshtml://${"1".repeat(32)}/index.html`);
  const address = () => reactPropsOf(findElements(container, "INPUT")[0]).value;
  expect(address()).toBe("file:///repo/my%20site/index.html");

  // The agent sees it as one of the session's tabs; the session keeps its jar.
  views[0].canGoBack = () => false;
  views[0].canGoForward = () => false;
  views[0].getWebContentsId = () => 77;
  await act(async () => {
    views[0].dispatchEvent(new Event("dom-ready"));
    views[0].dispatchEvent(
      Object.assign(new Event("did-navigate"), {
        url: `cshtml://${"1".repeat(32)}/index.html#intro`,
      }),
    );
    await flushMicrotasks();
  });
  expect(guests.at(-1)).toMatchObject({ guestId: 77, partition: "codeshell-html-preview" });
  expect(registrations.every((input) => input.partition === partition)).toBe(true);
  expect(address()).toBe("file:///repo/my%20site/index.html#intro");

  // Opening the same page again reuses its tab and reloads it.
  let reloads = 0;
  views[0].reload = () => {
    reloads += 1;
  };
  await renderPanel({ url: "file:///repo/my%20site/index.html", nonce: 2 });
  expect(findElements(container, "WEBVIEW")).toHaveLength(1);
  expect(reloads).toBe(1);
  expect(minted).toHaveLength(1);

  // The system browser gets the file itself, as a page the person asked for.
  const handedOver: unknown[][] = [];
  Object.assign(window.codeshell, {
    openPath: async (...args: unknown[]) => {
      handedOver.push(args);
      return "opened";
    },
  });
  await act(async () => {
    reactPropsOf(
      findElements(container, "BUTTON").find(
        (button) => reactPropsOf(button)["aria-label"] === "在外部打开",
      ),
    ).onClick();
    await flushMicrotasks();
  });
  expect(handedOver).toEqual([["/repo/my site/index.html", undefined, { webPage: true }]]);
});

test("a local page opened without the network says so, and only its own tab goes online when allowed", async () => {
  const opens: Array<[string, unknown]> = [];
  let trusted = false;
  Object.assign(window, {
    codeshell: {
      registerBrowserSessionBucket() {},
      registerBrowserGuest() {},
      getBuiltInBrowserRuntimeHandoff: async () => ({ granted: false, sessionId: "session" }),
      probeLocalhostPorts: async () => [],
      readLocalFilePreview: async (path: string, options?: { allowNetwork?: boolean }) => {
        opens.push([path, options]);
        return {
          htmlPreviewUrl: `cshtml://${String(opens.length).repeat(32)}/index.html`,
          ...(options?.allowNetwork || trusted ? {} : { htmlPreviewOffline: true }),
        };
      },
    },
  });
  const open = async (path: string, nonce: number) => {
    await act(async () => {
      root?.render(
        <BrowserPanel
          cwd="/repo"
          bucket="project::session"
          engineSessionId="session"
          partition="persist:browser:p:project"
          openUrl={{ url: `file://${path}`, nonce }}
        />,
      );
      await flushMicrotasks();
    });
  };
  const guests = () =>
    findElements(container, "WEBVIEW").map((view) => [
      view.getAttribute("src"),
      view.getAttribute("partition"),
    ]);
  const notices = () =>
    findElements(container, "DIV").filter((node) => reactPropsOf(node).role === "status");
  const online = "codeshell-html-preview";
  const offline = "codeshell-html-preview-offline";

  await open("/downloads/a/index.html", 1);
  expect(guests()).toEqual([[`cshtml://${"1".repeat(32)}/index.html`, offline]]);
  expect(findElements(notices()[0], "SPAN")[0].textContent).toContain("预览没有联网");

  // The page moves to another file of its folder, then the person allows the network.
  const view = findElements(container, "WEBVIEW")[0];
  Object.assign(view, { canGoBack: () => false, canGoForward: () => false });
  await act(async () => {
    view.dispatchEvent(
      Object.assign(new Event("did-navigate"), {
        url: `cshtml://${"1".repeat(32)}/docs/two.html?x=1#part`,
      }),
    );
    await flushMicrotasks();
  });
  await act(async () => {
    reactPropsOf(findElements(notices()[0], "BUTTON")[0]).onClick();
    await flushMicrotasks();
  });
  expect(opens.at(-1)).toEqual(["/downloads/a/index.html", { html: true, allowNetwork: true }]);
  const allowed = [`cshtml://${"2".repeat(32)}/docs/two.html?x=1#part`, online];
  expect(guests()).toEqual([allowed]);
  expect(notices()).toEqual([]);

  // Another page is asked about on its own.
  await open("/downloads/b/index.html", 2);
  expect(opens.at(-1)).toEqual(["/downloads/b/index.html", { html: true }]);
  expect(guests()).toEqual([allowed, [`cshtml://${"3".repeat(32)}/index.html`, offline]]);
  expect(notices()).toHaveLength(1);

  // Its project was trusted meanwhile: opening it again brings its tab online.
  trusted = true;
  await open("/downloads/b/index.html", 3);
  expect(guests()).toEqual([allowed, [`cshtml://${"4".repeat(32)}/index.html`, online]]);
  expect(notices()).toEqual([]);
});
