import { expect, test } from "bun:test";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { historyBridge } from "../../scripts/history-page-fixture";
import { ensureMiniDom, flushMicrotasks } from "./test-utils/renderHook";
import { installDesktopSessions } from "./session-connection";
import { WorkbenchDirectoryGate } from "./WorkbenchDirectoryGate";
import { workbenchDirectory as directory } from "./workbenchDirectory";

test("a replacement port preserves the mounted draft only within the same authorized scope", async () => {
  ensureMiniDom();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  let projects = ["p"];
  let hold: Promise<void> | undefined;
  const host = historyBridge({ rows: () => [], projects: () => projects, list: async () => hold });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { sessionV3: host.bridge },
  });
  const owner = installDesktopSessions();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const lifecycle: string[] = [];
  function Panel() {
    useEffect(() => {
      lifecycle.push("mount");
      return () => {
        lifecycle.push("close");
      };
    }, []);
    return <div>unsent</div>;
  }
  const draft = (id: string) =>
    directory.addDraft(
      "p",
      { id, createdAt: 1, updatedAt: 1, title: id, pendingFirstRun: true },
      true,
    );
  const blocked = () => (container.children[0] as HTMLElement).getAttribute("inert") !== null;
  const selected = () => directory.project("p").activeSessionId;
  const transition = async (send: () => void) => {
    await act(async () => {
      send();
      await flushMicrotasks();
    });
  };
  try {
    await transition(() =>
      root.render(
        <WorkbenchDirectoryGate>
          <Panel />
        </WorkbenchDirectoryGate>,
      ),
    );
    expect(lifecycle).toEqual(["mount"]);
    expect(blocked()).toBe(false);
    draft("draft");
    await transition(() => host.send({ type: "disconnected" }));
    expect(lifecycle).toEqual(["mount"]);
    expect(selected()).toBe("draft");
    expect(blocked()).toBe(true);
    const pending = Promise.withResolvers<void>();
    hold = pending.promise;
    await transition(() => host.ready());
    expect(lifecycle).toEqual(["mount"]);
    expect(selected()).toBe("draft");
    expect(blocked()).toBe(true);
    await transition(() => pending.resolve());
    expect(blocked()).toBe(false);
    expect(lifecycle).toEqual(["mount"]);
    expect(selected()).toBe("draft");
    await transition(() =>
      host.send({
        type: "notice",
        notice: { method: "session-v2/accessRevoked", params: { sessionId: "draft" } },
      }),
    );
    expect(directory.project("p").sessions).toEqual([]);
    expect(selected()).toBeNull();
    draft("gone");
    projects = ["other"];
    await transition(() => host.ready());
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount"]);
    projects = ["p"];
    await transition(() => host.ready());
    draft("private");
    await transition(() => host.ready("different-host"));
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount", "close", "mount"]);
    draft("different-document");
    await transition(() => host.ready("different-host", 2));
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount", "close", "mount", "close", "mount"]);
    draft("retired");
    await transition(() => host.send({ type: "unbound" }));
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount", "close", "mount", "close", "mount", "close"]);
  } finally {
    await act(async () => root.unmount());
    owner.dispose();
    directory.disconnect();
    document.body.removeChild(container);
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  }
});
