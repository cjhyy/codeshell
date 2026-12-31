import { expect, test, mock } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import "./react-native-fixture";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
mock.module("../src/WorkSessionAttachment", () => ({ WorkSessionAttachment: () => null }));
mock.module("../src/MarkdownBody", () => ({ MarkdownBody: () => null }));
mock.module("../src/ComposerBar", () => ({ composerInputStyle: () => ({}) }));
mock.module("../src/KeyboardAvoidingBox", () => ({
  KeyboardAvoidingBox: ({ children }: any) => children,
}));
mock.module("../src/WorkbenchSheet", () => ({
  WorkbenchSheet: ({ children, onClose }: any) =>
    React.createElement(
      "div",
      {},
      React.createElement("button", { onClick: onClose }, "close-sheet"),
      children,
    ),
}));
const { WorkItem } = await import("../src/WorkItemView");
const { MimiSettings } = await import("../src/MimiSettings");
const { useQuickChat } = await import("../src/QuickChatSheet");

function screen() {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  function all(node: any): any[] {
    return [node, ...Array.from(node.childNodes ?? []).flatMap(all)];
  }
  function text(node: any): string {
    return node.childNodes?.length
      ? Array.from(node.childNodes, text).join("")
      : (node.nodeValue ?? node.textContent ?? "");
  }
  function props(node: any) {
    return node?.[Object.keys(node ?? {}).find((key) => key.startsWith("__reactProps"))!];
  }
  const buttons = () => all(container).filter((n) => n.tagName === "BUTTON");
  const input = () => props(all(container).find((n) => n.tagName === "INPUT"));
  return {
    render: (element: React.ReactElement) => act(async () => root.render(element)),
    input,
    write: (value: string) => act(async () => input().onInput({ target: { value } })),
    press: (query: string | number) =>
      act(async () => {
        const button =
          typeof query === "number"
            ? buttons()[query]
            : buttons().find((n) => text(n).includes(query) || props(n)?.["aria-label"] === query);
        if (!button)
          throw Error("Missing button " + query + " in " + buttons().map(text).join(","));
        props(button).onClick();
      }),
    text: () => text(container),
    close: () => act(async () => root.unmount()),
  };
}

test("the phone reads a deferred diff by file path and UTF-8 byte offset", async () => {
  const ui = screen();
  const calls: unknown[] = [];
  const file = { path: "last.ts", status: "modified", diffDeferred: true };
  const item = {
    type: "fileChange",
    itemId: "item",
    turnId: "turn",
    status: "completed",
    files: [{ path: "first.ts", status: "modified" }, file],
  };
  const read = {
    async readItem() {
      return item;
    },
    async readRange(turn: string, id: string, { path, field, offset }: any) {
      calls.push([turn, id, path, field, offset]);
      return {
        part: { status: "ok", field, offset, text: offset ? "+after" : "-前\n", end: !!offset },
      };
    },
  };
  try {
    await ui.render(
      React.createElement(WorkItem, { item, read, sessionId: "s", openFile() {} } as any),
    );
    await ui.press(0);
    await ui.press(2); // The third button is the second file, after the header.
    expect(calls).toEqual([
      ["turn", "item", "last.ts", "diff", 0],
      ["turn", "item", "last.ts", "diff", 5],
    ]);
    expect(ui.text()).toContain("after");
  } finally {
    await ui.close();
  }
});

for (const reason of ["disconnect", "failed write"] as const) {
  test("Mimi text settings preserve the editor after " + reason, async () => {
    const ui = screen();
    const api = {
      display: { get() {}, remember() {} },
      read: async () => ({
        fields: [
          {
            id: "name",
            group: "角色设定",
            kind: "text",
            value: "saved",
            label: "test-name",
            limit: 80,
          },
        ],
      }),
      put: async () => {
        throw Error("save error");
      },
    };
    const begin = () => () => {};
    const show = (status: string) =>
      ui.render(
        React.createElement(MimiSettings, {
          api,
          app: { status },
          identityReady: true,
          beginAppearanceRead: begin,
          beginAppearanceWrite: begin,
          onClose() {},
        } as any),
      );
    try {
      await show("online");
      await ui.press(phoneTranslate("zh", "persona"));
      await ui.press("test-name");
      await ui.write("keep me");
      expect(ui.input().value).toBe("keep me");
      if (reason === "disconnect") {
        await show("offline");
        await show("online");
      } else {
        await ui.press(phoneTranslate("zh", "saveToDesktop"));
        expect(ui.text()).toContain("save error");
        await ui.press(phoneTranslate("zh", "reloadMimiSettings"));
      }
      expect(ui.input()?.value).toBe("keep me");
    } finally {
      await ui.close();
    }
  });
}

test("quick chat retains an unsent draft on reopening the same parent after an unavailable binding", async () => {
  const ui = screen();
  const sent: string[] = [];
  let available = true;
  const open = async () => ({
    kind: "open",
    current: () => available,
    submit: async (id: string) => {
      sent.push(id);
      if (sent.length === 1) throw Error("reply lost");
      return { receipt: { status: "rejected", message: "rejected" } };
    },
    close: async () => {},
    view: {
      state: {
        phase: "ready",
        session: { projectId: "p", sessionId: "child" },
        turns: [],
        optimistic: [],
        visibleItems: [],
        expanded: [],
      },
    },
  });
  function Harness() {
    const quick = useQuickChat({
      parent: "parent",
      owner: "device",
      device: "phone",
      online: true,
      lost: false,
      open,
      choose() {},
      read: { selection: { phase: "ready", sessionId: "parent" }, sessions: [] },
    } as any);
    return React.createElement("div", {}, quick.launch("parent"), quick.panel);
  }
  try {
    await ui.render(React.createElement(Harness));
    await ui.press("快聊");
    await ui.press("打开快聊");
    await ui.write("unsent question");
    expect(ui.input().value).toBe("unsent question");
    available = false;
    await ui.render(React.createElement(Harness));
    available = true;
    await ui.press("重试");
    expect(ui.input().value).toBe("unsent question");
    available = false;
    await ui.render(React.createElement(Harness));
    await ui.press("close-sheet");
    available = true;
    await ui.press("快聊");
    await ui.press("打开快聊");
    expect(ui.input().value).toBe("unsent question");
    await ui.press("发送快聊");
    await ui.press("close-sheet");
    await ui.press("快聊");
    await ui.press("打开快聊");
    await ui.press("发送快聊");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    await ui.press("发送快聊");
    expect(sent[2]).not.toBe(sent[1]);
  } finally {
    await ui.close();
  }
});
