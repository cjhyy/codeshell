import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { WebviewHost } from "./WebviewHost";

function findElement(node: unknown, tagName: string): any | null {
  const current = node as { tagName?: string; childNodes?: unknown[] };
  if (current.tagName === tagName) return current;
  for (const child of current.childNodes ?? []) {
    const match = findElement(child, tagName);
    if (match) return match;
  }
  return null;
}

let root: Root | null = null;
let container: HTMLElement;
const guestRegistrations: unknown[] = [];
const bucketRegistrations: unknown[] = [];

beforeEach(() => {
  ensureMiniDom();
  guestRegistrations.length = 0;
  bucketRegistrations.length = 0;
  Object.assign(window, {
    codeshell: {
      registerBrowserSessionBucket: (input: unknown) => bucketRegistrations.push(input),
      registerBrowserGuest: (input: unknown) => guestRegistrations.push(input),
    },
  });
  container = document.createElement("div") as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = null;
});

describe("WebviewHost readiness", () => {
  test("never asks Electron for a guest id before dom-ready", async () => {
    let idReads = 0;
    let readyEvents = 0;
    await act(async () => {
      root?.render(
        <WebviewHost
          initialUrl="https://example.test"
          bucket="project::session"
          engineSessionId="session-1"
          onDomReady={() => {
            readyEvents += 1;
          }}
        />,
      );
      await flushMicrotasks();
    });

    const view = findElement(container, "WEBVIEW");
    expect(view).not.toBeNull();
    view.getWebContentsId = () => {
      idReads += 1;
      return 42;
    };
    expect(idReads).toBe(0);
    expect(guestRegistrations).toHaveLength(0);

    await act(async () => {
      view.dispatchEvent(new Event("dom-ready"));
      await flushMicrotasks();
    });

    expect(readyEvents).toBe(1);
    expect(idReads).toBe(1);
    expect(guestRegistrations).toEqual([
      {
        guestId: 42,
        bucket: "project::session",
        partition: "persist:browser",
        engineSessionId: "session-1",
      },
    ]);
    expect(bucketRegistrations).toHaveLength(1);
  });

  test("a retained hidden tab is registered, but never as the tab the user is viewing", async () => {
    let readyEvents = 0;
    const render = (active: boolean) => (
      <WebviewHost
        initialUrl="https://example.test"
        bucket="project::session"
        engineSessionId="session-1"
        active={active}
        onDomReady={() => {
          readyEvents += 1;
        }}
      />
    );
    const registration = {
      guestId: 42,
      bucket: "project::session",
      partition: "persist:browser",
      engineSessionId: "session-1",
    };
    await act(async () => {
      root?.render(render(false));
      await flushMicrotasks();
    });
    const view = findElement(container, "WEBVIEW");
    view.getWebContentsId = () => 42;
    await act(async () => {
      view.dispatchEvent(new Event("dom-ready"));
      await flushMicrotasks();
    });
    // Listed for the agent, but not the viewed tab, not ready for handoff, and
    // it does not bind the Session's bucket.
    expect(guestRegistrations).toEqual([{ ...registration, active: false }]);
    expect(bucketRegistrations).toEqual([]);
    expect(readyEvents).toBe(0);

    await act(async () => {
      root?.render(render(true));
      await flushMicrotasks();
    });
    expect(findElement(container, "WEBVIEW")).toBe(view);
    expect(guestRegistrations.at(-1)).toEqual(registration);
    expect(bucketRegistrations).toHaveLength(1);
    expect(readyEvents).toBeGreaterThan(0);

    await act(async () => {
      root?.render(render(false));
      await flushMicrotasks();
    });
    const selectedRegistrations = guestRegistrations.filter(
      (entry) => (entry as { active?: boolean }).active !== false,
    ).length;
    await act(async () => {
      view.dispatchEvent(new Event("dom-ready"));
      await flushMicrotasks();
    });
    // Hidden again: a later page load never re-registers it as the viewed tab.
    expect(guestRegistrations.at(-1)).toEqual({ ...registration, active: false });
    expect(
      guestRegistrations.filter((entry) => (entry as { active?: boolean }).active !== false),
    ).toHaveLength(selectedRegistrations);
  });
});

test("only the visible ready guest presents input and clears it on navigation or stop", async () => {
  let receive:
    | ((event: import("../../shared/browser-panel-pointer").BrowserPanelPointer) => void)
    | undefined;
  window.codeshell.onBrowserPanelPointer = (listener) => {
    receive = listener;
    return () => {
      receive = undefined;
    };
  };
  const render = (active: boolean) =>
    act(async () => {
      root?.render(<WebviewHost initialUrl="about:blank" active={active} />);
    });
  await render(true);
  const view = findElement(container, "WEBVIEW");
  Object.defineProperty(view, "isConnected", { value: true, configurable: true });
  view.getBoundingClientRect = () => ({ width: 200, height: 120 });
  view.getWebContentsId = () => 12;
  const pointer = () =>
    Array.from(view.parentNode.childNodes as NodeListOf<HTMLElement>).find((element) =>
      element.getAttribute("data-browser-pointer"),
    );
  const click = (guestId = 12, x = 40) =>
    act(async () => receive?.({ guestId, x, y: 10, action: "click" }));
  await click();
  expect(pointer()).toBeUndefined();
  await act(async () => view.dispatchEvent(new Event("dom-ready")));
  await click(13);
  expect(pointer()).toBeUndefined();
  await click();
  expect(pointer()?.getAttribute("aria-hidden")).toBe("true");
  await click(12, 200);
  expect(pointer()).toBeUndefined();
  await click();
  await act(async () => view.dispatchEvent(new Event("did-start-navigation")));
  expect(pointer()).toBeUndefined();
  await click();
  await act(async () => receive?.({ guestId: 12, action: "hide" }));
  expect(pointer()).toBeUndefined();
  await click();
  await render(false);
  expect(receive).toBeUndefined();
  expect(pointer()).toBeUndefined();
  expect(findElement(container, "WEBVIEW")).toBe(view);
});
