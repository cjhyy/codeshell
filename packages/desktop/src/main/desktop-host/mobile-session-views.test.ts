import { test, expect } from "bun:test";
import { mobileSessionViews } from "./mobile-session-views.js";
import type { BusinessGrant } from "../../host/composition/business-calls.js";

test("a late disconnect cannot retire a replacement mobile selection or lend it to another viewer", async () => {
  const seen: (AbortSignal | undefined)[] = [];
  const views = mobileSessionViews(
    {
      async mobileRead(_method, _params, authority) {
        seen.push(authority.connection);
        return { result: {} };
      },
    },
    (device, assertCurrent) => ({
      principal: device,
      key: device,
      assertCurrent,
      visible: () => true,
      async projects() {
        return [];
      },
    }),
  );
  const grant: BusinessGrant = {
    requestId: "request",
    assertCurrent() {},
    permit: new Int32Array(1),
    signal: new AbortController().signal,
  };
  const read = views.operations["mobile/sessionV2Read"];
  const drop = views.operations["mobile/dropSessionView"];
  const viewer = { deviceId: "phone", viewerId: "tab" };
  const open = {
    ...viewer,
    method: "session-v2/sessions/openQuickChat",
    sessionVersion: 3,
    params: {},
  } as const;
  const view = { parentId: "parent", key: "old" };
  const queue = { ...open, method: "session-v2/sessions/queue", params: { sessionId: "parent" } } as const;
  await read({ ...queue, view }, grant);
  const active = views.access("phone", "tab")!;
  expect(active.connection).toBe(seen[0]!);
  expect(active.writable("other")).toBe(false);
  expect(views.access("other", "tab")).toBeUndefined();
  expect(views.access("phone", "other")).toBeUndefined();
  await read({ ...open, method: "session-v2/sessions/getInputReceipt" }, grant);
  expect(seen[1]).toBeUndefined();
  await read(queue, grant);
  expect(seen[2]).toBe(active.connection);
  await read({ ...open, view }, grant);
  expect(seen[3]).toBe(active.connection);
  await read({ ...queue, viewerId: "another" }, grant);
  expect(seen[4]).toBeUndefined();
  await drop({ ...viewer, key: "old" }, grant);
  expect(active.connection.aborted).toBe(true);
  expect(active.writable("parent")).toBe(false);
  await read({ ...open, view: { ...view, key: "new" } }, grant);
  await drop({ ...viewer, key: "old" }, grant);
  expect(views.access("phone", "tab")?.writable("parent")).toBe(true);
  expect(() => read({ ...open, view }, grant)).toThrow();
});
