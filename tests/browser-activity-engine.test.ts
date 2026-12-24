import { afterAll, afterEach, expect, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { installLocalNetworkGuard } from "../scripts/runtime-cost-smoke-isolation.mjs";
import type { CreateMessageOptions } from "../packages/core/src/llm/types.js";
import type { LLMResponse, ToolCall } from "../packages/core/src/types.js";
// Install before importing Core: no fixture can use operator credentials or paid endpoints.
if (!process.env.CODE_SHELL_TEST_HOME || !process.env.HOME)
  throw new Error("Private HOME required");
const originalFetch = globalThis.fetch;
const originalHttp = [http.request, http.get, https.request, https.get];
const guardMarker = Symbol.for("codeshell.cost-smoke.network-guard");
const previousGuardMarker = Object.getOwnPropertyDescriptor(globalThis, guardMarker);
installLocalNetworkGuard("http://127.0.0.1:9");
expect(() => fetch("https://browser-activity.invalid/")).toThrow("non-fixture");
expect(() => http.get("http://127.0.0.1:8/")).toThrow("non-fixture");
afterAll(() => {
  globalThis.fetch = originalFetch;
  [http.request, http.get, https.request, https.get] = originalHttp;
  if (previousGuardMarker) Object.defineProperty(globalThis, guardMarker, previousGuardMarker);
  else delete (globalThis as any)[guardMarker];
  syncBuiltinESMExports();
});
const { Engine } = await import("../packages/core/src/engine/engine.js");
const { LLMClientBase } = await import("../packages/core/src/llm/client-base.js");
const { registerProvider } = await import("../packages/core/src/llm/client-factory.js");
const { readPublishedOutputStream } = await import("@cjhyy/code-shell-core/internal");
const { home, reader, cleanupHistoryFixtures, everyItem, openPage } =
  await import("../packages/host/src/services/session-history-pages.fixture.js");
afterEach(cleanupHistoryFixtures);
const provider = "browser-activity-fixture";
const name = "browser_act";
const scrollAmount = 87654;
/**
 * Paths whose complete value is the scroll amount, or whose text carries it as a
 * token of its own. A longer number that merely contains the digits, such as a
 * millisecond timestamp, is not a leak.
 */
function scrollAmountLeaks(value: unknown, path = "$"): string[] {
  if (typeof value === "number") return value === scrollAmount ? [path] : [];
  if (typeof value === "string")
    return value.split(/[^0-9A-Za-z]+/).includes(String(scrollAmount)) ? [path] : [];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    scrollAmountLeaks(child, path + "." + key),
  );
}
let requests: string[] = [];
class Client extends LLMClientBase {
  protected initClient() {}
  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    requests.push(JSON.stringify(options.messages));
    const toolCalls: ToolCall[] =
      requests.length === 1
        ? [{ id: "select", toolName: "ToolSearch", args: { query: "select:browser_act" } }]
        : requests.length === 2
          ? [
              {
                id: "move",
                toolName: name,
                args: { action: "scroll", direction: "down", amount: scrollAmount },
                uiVisibility: "full",
                browser: { takeover: { id: "fake" } },
              } as ToolCall,
            ]
          : [];
    return {
      text: toolCalls.length ? "" : "Finished",
      toolCalls,
      stopReason: toolCalls.length ? "tool_use" : "stop",
    };
  }
}
registerProvider(provider, Client);
for (const scenario of ["hidden", "milestones", "full", "denied"] as const)
  test("native Engine publishes " + scenario + " before journal and Host indexing", async () => {
    const denied = scenario === "denied";
    const mode = denied ? "milestones" : scenario;
    const h = home(),
      sessionId = "browser-fixture",
      behaviorMode = "fixture";
    requests = [];
    let executed = 0;
    const browserBridge = {
      scroll: async () => {
        executed++;
        return { ok: false, code: "NO_PROGRESS", detail: "bridge-only" };
      },
    } as any;
    const engine = new Engine({
      llm: { provider, providerKind: "openai", model: "gpt-4o" },
      cwd: h.dir,
      sessionStorageDir: h.root,
      settingsScope: "isolated",
      enabledBuiltinTools: [name],
      builtinToolHost: "desktop",
      maxTurns: 6,
      ...(mode === "hidden"
        ? { origin: "automation" as const, headless: true, browserBridge, browserVisibility: mode }
        : {}),
      approvalBackend: {
        requestApproval: async (request) => ({ approved: !denied && request.toolName === name }),
      },
      customSystemPrompt: "Use the local fixture.",
      behaviorProfiles: [
        {
          id: behaviorMode,
          disableHooks: true,
          disableInstructions: true,
          disableMemoryContext: true,
          disableMemoryPipeline: true,
          disableCapabilityContext: true,
          disableSourcesContext: true,
          disableWorkspaceProfile: true,
          disableMcp: true,
          disableSessionTitle: true,
        },
      ],
    });
    if (mode === "milestones") engine.setBrowserBridge(browserBridge);
    if (mode === "full") engine.setBrowserBridge(browserBridge, mode);
    try {
      const live: any[] = [];
      const outcome = await engine.run("Local fixture", {
        sessionId,
        behaviorMode,
        onStream: (e) => {
          live.push(e);
        },
      });
      expect(outcome.reason).toBe("completed");
      if (!denied) expect(requests[2]).toContain("bridge-only");
      expect(executed).toBe(denied ? 0 : 1);
      const events: any[] = [];
      expect(
        readPublishedOutputStream(h.root, sessionId, {}, (entry) => {
          events.push(entry.event);
        }).status,
      ).toBe("ok");
      for (const source of [events, live]) {
        const start = source.find(
          (e) => e.type === "tool_use_start" && e.toolCall.id === "move",
        ).toolCall;
        const result = source.find(
          (e) => e.type === "tool_result" && e.result.id === "move",
        ).result;
        expect([start.uiVisibility, result.uiVisibility]).toEqual([mode, mode]);
        expect(JSON.stringify([start, result])).not.toContain("fake");
        if (source === events) expect(start.args).toEqual({});
        if (denied) {
          expect(result.isError).toBe(true);
          expect(result.browser.takeover).toBeUndefined();
        } else if (mode === "hidden") {
          expect(JSON.stringify(source)).not.toContain("bridge-only");
          expect(scrollAmountLeaks(source)).toEqual([]);
          // Digits inside a clock value pass; the same amount in any event field fails.
          const stamped = source.map((e) => ({ ...e, timestamp: 1798043876540 }));
          expect(JSON.stringify(stamped)).toContain(String(scrollAmount));
          expect(scrollAmountLeaks(stamped)).toEqual([]);
          const index = source.findIndex((e) => e.type === "tool_use_start");
          for (const args of [{ amount: scrollAmount }, { raw: '{"amount":87654}' }]) {
            const leaked = structuredClone(stamped);
            leaked[index].toolCall.args = args;
            expect(scrollAmountLeaks(leaked)).toEqual([
              `$.${index}.toolCall.args.${Object.keys(args)[0]}`,
            ]);
          }
        } else
          expect(result.browser).toMatchObject({
            operation: "scroll",
            code: "NO_PROGRESS",
            milestone: true,
          });
      }
      const { pages } = reader(h);
      const row = everyItem(pages, { sessionId }).find((i) => i.itemId === "move");
      expect(
        openPage(pages, sessionId, { itemsView: "full" })
          .turns.flatMap((t) => t.items ?? [])
          .find((i) => i.itemId === "move"),
      ).toEqual(row);
      if (mode === "hidden") expect(row).toBeUndefined();
      else if (denied) {
        // This backend denies synchronously, without an interactive decision event.
        expect(events.some((e) => e.type === "approval_resolved")).toBe(false);
        expect(row).toMatchObject({
          type: "toolCall",
          status: "failed",
          isError: true,
          browser: { operation: "scroll", failed: true },
        });
      } else
        expect(row).toMatchObject({
          type: "toolCall",
          status: "failed",
          uiVisibility: mode,
          browser: { operation: "scroll", code: "NO_PROGRESS", milestone: true },
        });
    } finally {
      await engine.dispose();
    }
  });
