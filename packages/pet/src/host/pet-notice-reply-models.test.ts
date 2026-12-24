import { describe, expect, test } from "bun:test";
import { createReplyModels, replyModelChannel } from "./pet-notice-reply-models.js";
import { interpretReply } from "./pet-notice-reply-interpreter.js";

function settings(extra: Record<string, unknown> = {}) {
  return {
    credentials: [{ id: "fixture-key", catalogId: "openai", apiKey: "unused-fixture-key" }],
    modelConnections: [
      {
        id: "aux",
        catalogId: "openai",
        tag: "text",
        model: "gpt-4o-mini",
        credentialId: "fixture-key",
      },
      {
        id: "main",
        catalogId: "openai",
        tag: "text",
        model: "gpt-4o",
        credentialId: "fixture-key",
      },
    ],
    defaults: { text: "main", auxText: "aux" },
    ...extra,
  } as never;
}

const ITEMS = [
  {
    ordinal: 1,
    ref: "approval-one",
    kind: "approval" as const,
    text: "允许读取？",
    actions: ["approve" as const],
  },
];

describe("provider-aware notice reply model chain", () => {
  test.each([undefined, 2_000])(
    "native calls preserve the maxTokens option %s",
    async (maxTokens) => {
      const bounds: Array<{ maxTokens: number }> = [];
      const models = createReplyModels("/unused", {
        maxTokens,
        readSettings: () => settings(),
        callNative: async (_config, _request, limits) => {
          bounds.push(limits);
          return '{"kind":"unrelated"}';
        },
      });
      await interpretReply({ message: "你好", items: ITEMS, models });
      expect(bounds).toEqual([{ maxTokens: maxTokens ?? 1_000 }]);
    },
  );

  test.each(["codex/gpt-6.1-sol", "claude-code/sonnet"])(
    "external default %s interprets with exactly one external candidate",
    async (model) => {
      const native: string[] = [];
      const external: string[] = [];
      const models = createReplyModels("/unused", {
        readSettings: () => settings({ sessionDefaults: { model } }),
        external: async (selected) => {
          external.push(selected);
          return '{"kind":"unrelated"}';
        },
        callNative: async (config) => {
          native.push(config.model);
          return "{}";
        },
      });
      expect(models).toHaveLength(1);
      expect(await interpretReply({ message: "你好", items: ITEMS, models })).toEqual({
        kind: "unrelated",
      });
      expect(external).toEqual([model]);
      expect(native).toEqual([]);
    },
  );

  test("Mimi's explicit provider override wins over the global default", async () => {
    const selected: string[] = [];
    const models = createReplyModels("/unused", {
      readSettings: () =>
        settings({ sessionDefaults: { model: "main" }, pet: { chatModelKey: "claude-code/opus" } }),
      external: async (model) => {
        selected.push(model);
        return '{"kind":"unrelated"}';
      },
      callNative: async () => {
        throw new Error("Native inference must not run");
      },
    });
    await interpretReply({ message: "下一件事", items: ITEMS, models });
    expect(selected).toEqual(["claude-code/opus"]);
  });

  test.each(["unavailable", "throws", "invalid-output"])(
    "external %s never tries the configured native auxiliary or main model",
    async (mode) => {
      let nativeCalls = 0;
      const models = createReplyModels("/unused", {
        readSettings: () => settings({ sessionDefaults: { model: "codex/gpt-6.1-sol" } }),
        ...(mode === "unavailable"
          ? {}
          : {
              external: async () => {
                if (mode === "throws") throw new Error("External quota unavailable");
                return "Not an interpretation";
              },
            }),
        callNative: async () => {
          nativeCalls++;
          return '{"kind":"unrelated"}';
        },
      });
      expect(await interpretReply({ message: "批准", items: ITEMS, models })).toBeUndefined();
      expect(nativeCalls).toBe(0);
    },
  );

  test("native selection keeps auxiliary then the explicitly selected main model", async () => {
    const calls: string[] = [];
    const models = createReplyModels("/unused", {
      readSettings: () => settings({ sessionDefaults: { model: "main" } }),
      callNative: async (config) => {
        calls.push(config.model);
        if (config.model === "gpt-4o-mini") throw new Error("Auxiliary unavailable");
        return '{"kind":"unrelated"}';
      },
      external: async () => {
        throw new Error("External inference must not run");
      },
    });
    expect(await interpretReply({ message: "新话题", items: ITEMS, models })).toEqual({
      kind: "unrelated",
    });
    expect(calls).toEqual(["gpt-4o-mini", "gpt-4o"]);
  });

  test("a native Mimi override wins over an external global default", async () => {
    const calls: string[] = [];
    const models = createReplyModels("/unused", {
      readSettings: () =>
        settings({
          sessionDefaults: { model: "codex/gpt-6.1-sol" },
          pet: { chatModelKey: "main" },
        }),
      callNative: async (config) => {
        calls.push(config.model);
        return '{"kind":"unrelated"}';
      },
    });
    await interpretReply({ message: "新话题", items: ITEMS, models });
    expect(calls).toEqual(["gpt-4o-mini"]);
  });

  test("native main is not called twice when no separate auxiliary is configured", async () => {
    let calls = 0;
    const models = createReplyModels("/unused", {
      readSettings: () => settings({ defaults: { text: "main" } }),
      callNative: async () => {
        calls++;
        return "invalid";
      },
    });
    expect(await interpretReply({ message: "不明确", items: ITEMS, models })).toBeUndefined();
    expect(calls).toBe(1);
  });

  test("a provider is pinned for this reply while the next chain reads changed settings", async () => {
    let current = settings({ sessionDefaults: { model: "codex/gpt-6.1-sol" } });
    const external: string[] = [];
    const options = {
      readSettings: () => current,
      external: async (model: string) => {
        external.push(model);
        return '{"kind":"unrelated"}';
      },
      callNative: async () => '{"kind":"unrelated"}',
    };
    const models = createReplyModels("/unused", options);
    current = settings({ sessionDefaults: { model: "main" } });
    await interpretReply({ message: "第一条", items: ITEMS, models });
    expect(external).toEqual(["codex/gpt-6.1-sol"]);
    expect(createReplyModels("/unused", options)).toHaveLength(2);
  });

  test("settings failure does not authorize fallback inference", async () => {
    let calls = 0;
    const models = createReplyModels("/unused", {
      readSettings: () => {
        throw new Error("Settings unavailable");
      },
      callNative: async () => {
        calls++;
        return "{}";
      },
    });
    expect(await interpretReply({ message: "继续", items: ITEMS, models })).toBeUndefined();
    expect(calls).toBe(0);
  });
});

describe("notice reply accounting", () => {
  test("native calls resolve Mimi's Session at call time and still return the model text", async () => {
    const lookups: string[] = [];
    const current: { sessionId?: string } = {};
    const models = createReplyModels("/unused", {
      readSettings: () => settings(),
      accounting: {
        sessionsRootDir: "/nonexistent-sessions-root",
        sessionId: () => {
          lookups.push(current.sessionId ?? "none");
          return current.sessionId;
        },
        purpose: "pet_notice_reply",
      },
      callNative: async () => '{"ok":true}',
    });
    const request = { systemPrompt: "s", user: "u", signal: new AbortController().signal };
    expect(await models[0]!(request as never)).toBe('{"ok":true}');
    current.sessionId = "pet-session";
    expect(await models[0]!(request as never)).toBe('{"ok":true}');
    expect(lookups).toEqual(["none", "pet-session"]);
  });
});

describe("a pinned model", () => {
  const request = () => ({ systemPrompt: "s", user: "u", signal: new AbortController().signal });

  test("an external key is asked alone, whatever Mimi uses", async () => {
    const asked: string[] = [];
    const models = createReplyModels("/unused", {
      modelKey: "claude-code/sonnet",
      readSettings: () => settings({ pet: { chatModelKey: "main" } }),
      external: async (model) => {
        asked.push(model);
        return "{}";
      },
      callNative: async () => {
        throw new Error("Native inference must not run");
      },
    });
    expect(models).toHaveLength(1);
    expect(await models[0]!(request())).toBe("{}");
    expect(asked).toEqual(["claude-code/sonnet"]);
  });

  test("a text connection is asked alone: no auxiliary first, no fallback after", async () => {
    const asked: string[] = [];
    const models = createReplyModels("/unused", {
      modelKey: "main",
      readSettings: () => settings({ sessionDefaults: { model: "codex/gpt-6.1-sol" } }),
      external: async () => {
        throw new Error("External inference must not run");
      },
      callNative: async (config) => {
        asked.push(config.model);
        throw new Error("Provider unavailable");
      },
    });
    expect(models).toHaveLength(1);
    await expect(models[0]!(request())).rejects.toThrow("Provider unavailable");
    expect(asked).toEqual(["gpt-4o"]);
  });

  test("a connection that no longer exists is an error, never another model", async () => {
    let calls = 0;
    const models = createReplyModels("/unused", {
      modelKey: "removed",
      readSettings: () => settings(),
      callNative: async () => {
        calls++;
        return "{}";
      },
    });
    await expect(models[0]!(request())).rejects.toThrow("所选模型已不可用");
    expect(calls).toBe(0);
  });

  test("a pinned external key that fails is an error, never an API model", async () => {
    let native = 0;
    const models = createReplyModels("/unused", {
      modelKey: "codex/gpt-6.1-sol",
      readSettings: () => settings(),
      external: async () => {
        throw new Error("External quota unavailable");
      },
      callNative: async () => {
        native++;
        return "{}";
      },
    });
    expect(models).toHaveLength(1);
    await expect(models[0]!(request())).rejects.toThrow("External quota unavailable");
    expect(native).toBe(0);
  });

  test("an empty key pins nothing: Mimi's external runtime still answers alone", async () => {
    const options = {
      modelKey: "",
      readSettings: () => settings({ pet: { chatModelKey: "codex/gpt-6.1-sol" } }),
      external: async () => "{}",
      callNative: async () => {
        throw new Error("Native inference must not run");
      },
    };
    expect(replyModelChannel("/unused", options)).toBe("external");
    const models = createReplyModels("/unused", options);
    expect(models).toHaveLength(1);
    expect(await models[0]!(request())).toBe("{}");
  });
});

describe("which kind of model a question would use", () => {
  test("follows the same selection as the chain, without asking anything", () => {
    const channel = (extra: Record<string, unknown>, modelKey?: string) =>
      replyModelChannel("/unused", { modelKey, readSettings: () => settings(extra) });
    expect(channel({ sessionDefaults: { model: "codex/gpt-6.1-sol" } })).toBe("external");
    expect(channel({ sessionDefaults: { model: "main" } })).toBe("api");
    expect(channel({ sessionDefaults: { model: "codex/gpt-6.1-sol" } }, "main")).toBe("api");
    expect(channel({ sessionDefaults: { model: "main" } }, "claude-code/sonnet")).toBe("external");
    expect(channel({}, "removed")).toBe("unavailable");
    expect(channel({ modelConnections: [] })).toBe("none");
    expect(
      replyModelChannel("/unused", {
        readSettings: () => {
          throw new Error("Settings unavailable");
        },
      }),
    ).toBe("none");
  });
});
