import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import "./react-native-fixture";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";

let renders = 0;
mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/WorkSessionAttachment", () => ({ WorkSessionAttachment: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
mock.module("../src/MarkdownBody", () => ({ MarkdownBody: () => null }));
let revoked: () => void;
const api = {
  onAccessLost(fn: () => void) {
    revoked = fn;
    return () => {};
  },
};
mock.module("../src/ChatImage", () => ({
  useChatWorkbenchApi: () => {
    if (++renders > 15) throw Error("render loop");
    return api;
  },
}));
const { SubagentScreen } = await import("../src/SubagentScreen");
const { WorkspaceFilePreview } = await import("../src/WorkspaceFilePreview");

test("revoking file access settles the preview without a render loop", async () => {
  ensureMiniDom();
  renders = 0;
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => {
      root.render(
        React.createElement(WorkspaceFilePreview, {
          request: { detail: { sessionId: "one" }, workspace: "/repo", target: "src/main.ts" },
          read: {
            selection: { phase: "ready", sessionId: "one", cwd: "/repo" },
            readFile: async () => ({ status: "missing" }),
          },
          close() {},
        } as any),
      );
    });
    await act(async () => revoked());
    expect(renders).toBeLessThan(6);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a guide draft survives unavailable controls and remains scoped by parent and child", async () => {
  ensureMiniDom();
  renders = 0;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (parentSessionId: string, selectedId: string, online = true) =>
    act(async () => {
      root.render(
        React.createElement(SubagentScreen, {
          online,
          read: {},
          agents: { act() {} },
          view: {
            parentSessionId,
            selectedId,
            catalog: [],
            control: online ? { attempt: "1", canGuide: true } : undefined,
          },
        } as any),
      );
    });
  const input = (node: any = container): any => {
    if (node.tagName === "INPUT")
      return node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
    for (const child of node.childNodes ?? []) {
      const result = input(child);
      if (result) return result;
    }
  };
  try {
    await render("parent", "agent");
    await act(async () => input().onInput({ target: { value: "finish testing" } }));
    expect(input().value).toBe("finish testing");
    await render("parent", "agent", false);
    await render("parent", "agent");
    expect(input().value).toBe("finish testing");
    await render("another", "agent");
    expect(input().value).toBe("");
    await render("parent", "other");
    expect(input().value).toBe("");
    await render("parent", "agent");
    expect(input().value).toBe("finish testing");
  } finally {
    await act(async () => root.unmount());
  }
});
