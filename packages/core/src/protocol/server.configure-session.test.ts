import { describe, expect, it } from "bun:test";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { ErrorCodes, Methods } from "./types.js";

function fixture() {
  const applied: Array<[string, unknown]> = [];
  const chatManager = new ChatSessionManager({
    runtime: {} as never,
    engineFactory: () =>
      createFakeEngine({
        // Preserve the optional-capability fallbacks exercised by this fixture.
        getSessionManager: undefined,
        isHeadless: () => true,
        setPlanMode: (value: boolean) => void applied.push(["planMode", value]),
        setPermissionMode: (value: string) => void applied.push(["permissionMode", value]),
        switchModel: (key: string) => {
          applied.push(["model", key]);
          return { key, model: `provider/${key}`, maxContextTokens: 1_000 };
        },
        resetSessionUsage: () => {},
      }),
  });
  const sent: any[] = [];
  let receive!: (message: unknown) => void;
  new AgentServer({
    chatManager,
    transport: {
      send: (message: unknown) => sent.push(message),
      onMessage: (handler: (message: unknown) => void) => {
        receive = handler;
      },
      close: () => {},
    } as never,
  });
  const configure = (params: Record<string, unknown>) => {
    receive({ jsonrpc: "2.0", id: sent.length + 1, method: Methods.Configure, params });
    return sent.at(-1);
  };
  return { applied, chatManager, configure };
}

describe("AgentServer configure for one session", () => {
  it.each([
    ["a model", { model: "large" }],
    ["reloaded connections with a model", { reloadModels: true, model: "large" }],
    ["a permission mode", { permissionMode: "bypassPermissions" }],
    ["plan mode", { planMode: true }],
    ["reloaded settings", { reloadSettings: true }],
  ])("reports that %s did not reach a session that is not loaded", async (_name, change) => {
    const { applied, chatManager, configure } = fixture();
    await chatManager.getOrCreate("another-session", {});

    expect(configure({ sessionId: "not-loaded", ...change })).toMatchObject({
      error: { code: ErrorCodes.SessionNotFound, message: expect.stringContaining("not-loaded") },
    });
    expect(applied).toEqual([]);
    expect(chatManager.get("not-loaded")).toBeUndefined();
  });

  it("applies the change to a loaded session that has not run yet", async () => {
    const { applied, chatManager, configure } = fixture();
    await chatManager.getOrCreate("new-session", {});

    expect(configure({ sessionId: "new-session", model: "large" })).toMatchObject({
      result: { ok: true, key: "large", model: "provider/large" },
    });
    expect(applied).toEqual([["model", "large"]]);
  });
});
