import { describe, expect, test } from "bun:test";
import {
  SessionV2Reader,
  type FramedOutputPage,
  type RecoveredHubInput,
} from "./session-v2.js";

const scope = { hostId: "host", projectId: "project", sessionId: "history" };
const limit = 2 * 1024 * 1024;
const anchor = "frozen-turn";
const boundaries = { from: "start", next: "end", through: "end", complete: true, earlier: false };

function makeInputs(count: number, bytes: number): RecoveredHubInput[] {
  const items: RecoveredHubInput[] = Array.from({ length: count }, (_, index) => ({
    inputId: `input-${index}`,
    turnId: `turn-${index}`,
    text: '历史𠮷 "quoted" \\ path\n',
    attachments: index === 0 ? [{
      name: "原图.png",
      mime: "image/png",
      size: 68,
      path: ".code-shell/attachments/history/0123456789abcdef-original.png",
    }] : [],
  }));
  for (const [index, item] of items.entries()) {
    const target = Math.floor(bytes / count) + (index < bytes % count ? 1 : 0);
    item.text += "x".repeat(target - Buffer.byteLength(JSON.stringify(item)));
  }
  expect(items.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0)).toBe(bytes);
  return items;
}

function response(kind: "inputRecovery" | "historyPrefix", items: RecoveredHubInput[], partial = false): FramedOutputPage {
  const shared = { ...scope, state: { stateVersion: 1, status: { kind: "terminal", reason: "completed" } } as const,
    items: [], turns: [] };
  if (kind === "inputRecovery") return {
    projection: { ...shared, journal: { status: "unavailable" } },
    page: { version: 1, status: "unavailable", frames: [], complete: false },
    inputRecovery: { kind: "inputs", items, ...(partial && { partial: true }) },
  };
  return {
    projection: { ...shared, journal: { status: "ok", historicalGap: false, ...boundaries } },
    page: { version: 1, status: "ok", frames: [], legacyBaseThroughEventId: anchor, ...boundaries },
    historyPrefix: { anchor, complete: !partial, items },
  };
}

function attach() {
  const reader = new SessionV2Reader();
  reader.attach(async (method) => {
    expect(method).toBe("initialize");
    return {
      sessionVersion: 2,
      hostId: scope.hostId,
      capabilities: { methods: ["session-v2/sessions/readOutput"], maxPageFrames: 64 },
    };
  }, scope.hostId);
  return reader;
}

for (const kind of ["inputRecovery", "historyPrefix"] as const) {
  describe(`Hub ${kind} object byte limit`, () => {
    test.each([
      [1, 0, true], [4, 0, true], [63, 0, true], [64, -1, true], [64, 0, true],
      [64, 1, false], [1, 1, false], [4, 1, false], [65, -1, false],
    ] as const)("%i items with a byte delta of %i, accepted %s", async (count, delta, accepted) => {
      const reader = attach();
      const items = makeInputs(count, limit + delta);
      const pending = reader.readFramedOutput({ ...scope, history: {} }, async () => response(kind, items));
      if (accepted) {
        const page = await pending;
        expect(page[kind]).toBeDefined();
        expect(page[kind] && "items" in page[kind] ? page[kind].items : []).toBe(items);
        if (kind === "historyPrefix") expect(reader.checkpoint(scope)).toBe("end");
      } else {
        await expect(pending).rejects.toThrow(
          kind === "historyPrefix" ? "Invalid Hub history prefix" : "Invalid Hub input recovery",
        );
        expect(reader.checkpoint(scope)).toBeUndefined();
      }
    });

    test("accepts the Host's bounded partial projection after it drops the excess item", async () => {
      const items = makeInputs(64, limit + 1).slice(0, -1);
      const page = response(kind, items, true);
      const result = await attach().readFramedOutput({ ...scope, history: {} }, async () => page);
      expect(result[kind]).toEqual(page[kind]);
    });

    test("preserves the empty-prefix and empty-input-list distinction", async () => {
      const reader = attach();
      const pending = reader.readFramedOutput({ ...scope, history: {} }, async () => response(kind, []));
      if (kind === "historyPrefix") {
        expect((await pending).historyPrefix).toEqual({ anchor, complete: true, items: [] });
      } else {
        await expect(pending).rejects.toThrow("Invalid Hub input recovery");
      }
    });
  });
}
