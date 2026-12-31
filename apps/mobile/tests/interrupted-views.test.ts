import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import "./react-native-fixture";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import type { WorkbenchApi } from "../src/workbench-api";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/WorkSessionAttachment", () => ({ WorkSessionAttachment: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
mock.module("../src/MarkdownBody", () => ({ MarkdownBody: () => null }));
const { ChatImageScope } = await import("../src/ChatImage");
const { SubagentScreen } = await import("../src/SubagentScreen");
const { WorkspaceFilePreview } = await import("../src/WorkspaceFilePreview");

test("revoking file access settles the preview without a render loop", async () => {
  ensureMiniDom();
  let renders = 0;
  const listeners = new Set<() => void>();
  const api = {
    onAccessLost(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  const hasText = (text: string, node: Node = container): boolean =>
    node.textContent === text || Array.from(node.childNodes ?? []).some((n) => hasText(text, n));
  try {
    await act(async () => {
      const preview = React.createElement(WorkspaceFilePreview, {
        request: { detail: { sessionId: "one" }, workspace: "/repo", target: "src/main.ts" },
        read: {
          selection: { phase: "ready", sessionId: "one", cwd: "/repo" },
          readFile: async () => ({ status: "missing" }),
        },
        close() {},
      } as any);
      root.render(
        React.createElement(ChatImageScope, {
          api: api as unknown as WorkbenchApi,
          id: "one",
          cwd: "/repo",
          children: React.createElement(
            React.Profiler,
            {
              id: "preview",
              onRender: () => {
                if (++renders > 15) throw Error("render loop");
              },
            },
            preview,
          ),
        }),
      );
    });
    expect(hasText(phoneTranslate("zh", "fileDeletedOrMoved"))).toBe(true);
    await act(async () => {
      for (const revoke of [...listeners]) revoke();
    });
    expect(hasText(phoneTranslate("zh", "fileAccessDenied"))).toBe(true);
    expect(renders).toBeGreaterThan(0);
    expect(renders).toBeLessThan(6);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a guide draft survives unavailable controls and remains scoped by parent and child", async () => {
  ensureMiniDom();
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
