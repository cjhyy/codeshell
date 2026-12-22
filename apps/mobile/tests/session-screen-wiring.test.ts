import { expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import "./react-native-fixture";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
mock.module("../src/WorkItemView", () => ({ WorkItem: () => null }));
mock.module("../src/MarkdownBody", () => ({ MarkdownBody: () => null }));
mock.module("../src/WorkspaceFilePreview", () => ({ WorkspaceFilePreview: () => null }));
mock.module("../src/RoomApprovalInbox", () => ({ RoomApprovalInbox: () => null }));
const { WorkSessionTranscript } = await import("../src/WorkSessionTranscript");
const { SessionDrawer } = await import("../src/SessionDrawer");

function findReload(node: Element): HTMLElement | undefined {
  if (
    node.tagName?.toLowerCase() === "button" &&
    node.getAttribute("aria-label") === phoneTranslate("zh", "retryExternalSessions")
  )
    return node as HTMLElement;
  for (const child of Array.from(node.childNodes ?? [])) {
    const match = findReload(child as Element);
    if (match) return match;
  }
}

function text(node: Node): string {
  return node.childNodes?.length
    ? Array.from(node.childNodes, text).join("")
    : (node.nodeValue ?? node.textContent ?? "");
}

test("fresh, loading and retry screens reserve the space above the composer", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    for (const phase of ["fresh", "loading", "error"] as const) {
      await act(async () => {
        root.render(
          React.createElement(WorkSessionTranscript, {
            read: { retry() {} } as never,
            selection: { sessionId: "s", phase } as never,
          }),
        );
      });
      if (phase === "fresh") expect(text(container)).toContain("发一条消息开始");
      expect((container.childNodes[0] as Element).getAttribute("data-flex")).toBe("1");
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("a disabled external provider has one actionable explanation, distinct from an empty search", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    for (const provider of ["claude", "codex"] as const) {
      for (const enabled of [false, true]) {
        let on = enabled;
        const api = {
          display: { get() {}, forget() {} },
          read: async () => ({ enabled: on, sessions: [], next: null }),
        };
        await act(async () => {
          root.render(
            React.createElement(SessionDrawer, {
              api: api as never,
              app: {
                status: "online",
                sessions: [],
                projects: [],
                loading: {},
                sessionsHasMore: true,
              } as never,
              options: { provider, mode: "time", external: true },
              onChange() {},
              onOpen() {},
              onExternal() {},
              onCreate() {},
            }),
          );
        });
        const rendered = text(container);
        expect(rendered.includes("没有匹配的会话")).toBe(enabled);
        expect(rendered.includes("外部 CLI 会话")).toBe(!enabled);
        expect(rendered).not.toContain(phoneTranslate("zh", "loadMoreSessions"));
        if (!enabled) {
          on = true;
          const button = findReload(container);
          expect(button).toBeDefined();
          const props = Object.keys(button!).find((key) => key.startsWith("__reactProps"))!;
          await act(async () => {
            (button as any)[props].onClick();
          });
          expect(text(container)).toContain("没有匹配的会话");
          expect(text(container)).not.toContain("外部 CLI 会话");
        }
      }
    }
  } finally {
    await act(async () => root.unmount());
  }
});
