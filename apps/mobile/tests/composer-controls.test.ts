// Presentation-only fixtures. No remote protocol is inferred from these choices.
import { afterEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import type { PermissionPanel } from "../src/composer-options";
import { MobileMessageDraft } from "../src/message-draft";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import "./react-native-fixture";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
const t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args);
mock.module("../src/phone-language", () => ({ usePhoneLanguage: () => ({ language: "zh", t }) }));
const { CommandSuggestions, SessionChatControls } = await import("../src/SessionChatControls");
const target = { kind: "work", id: "current" } as const;

let root: Root;
afterEach(async () => {
  await act(async () => root.unmount());
});
function screen() {
  ensureMiniDom();
  const container = document.createElement("div");
  root = createRoot(container);
  const draw = (element: React.ReactElement) => act(async () => root.render(element));
  function walk(node: any): any[] {
    return [node, ...Array.from(node.childNodes ?? []).flatMap(walk)];
  }
  function text(node: any): string {
    return node.childNodes?.length
      ? Array.from(node.childNodes).map(text).join("")
      : (node.nodeValue ?? node.textContent ?? "");
  }
  const props = (node: any) =>
    node[Object.keys(node).find((k) => k.startsWith("__reactProps"))!] ?? {};
  const button = (label: string) =>
    walk(container).find(
      (node) =>
        node.tagName?.toLowerCase() === "button" &&
        (props(node)["aria-label"] === label || text(node) === label),
    );
  const press = (label: string) =>
    act(async () => {
      const node = button(label);
      if (!node) throw new Error("Missing button " + label + " in " + text(container));
      props(node).onClick();
    });
  return { draw, button, press, text: () => text(container) };
}

test("the candidate shows its command, title, description and source only for the current target and edits the draft", async () => {
  const ui = screen();
  const draft = new MobileMessageDraft();
  draft.edit("/");
  const catalog = {
    target,
    commands: [
      {
        revision: "a".repeat(64),
        command: "/find",
        name: "查找",
        description: "查找记录",
        source: "项目技能",
      },
    ],
  };
  const onChange = mock(() => {});
  const draw = (current: typeof catalog.target | { kind: "codex"; id: string }) =>
    ui.draw(React.createElement(CommandSuggestions, { target: current, catalog, draft, onChange }));
  await draw({ kind: "codex", id: "current" });
  expect(ui.text()).toBe("");
  await draw(target);
  for (const part of ["/find", "查找", "查找记录", "项目技能"]) expect(ui.text()).toContain(part);
  expect(ui.text()).not.toContain("a".repeat(64));
  await ui.press("/find · 查找 · 查找记录 · 项目技能");
  expect(draft.text).toBe("/find ");
  expect(draft.command).toEqual({ name: "/find", revision: "a".repeat(64) });
  draft.edit("/find one");
  expect(draft.command?.name).toBe("/find");
  draft.edit("/findother");
  expect(draft.command).toBeUndefined();
  draft.edit("/find manual");
  expect(draft.command).toBeUndefined();
  expect(onChange).toHaveBeenCalledTimes(1);
  await draw(target);
  expect(ui.text()).toBe("");
});

test("approval requires the current Host selection and a fresh confirmation before requesting full access", async () => {
  const ui = screen();
  const request = mock(() => {});
  const panel: PermissionPanel = {
    target,
    current: "default",
    options: [
      { value: "default", label: "请求批准", description: "操作前询问" },
      { value: "bypassPermissions", label: "完全访问", description: "高风险" },
    ],
    request,
  };
  const props = {
    sessionId: target.id,
    work: { sessionId: target.id, phase: "v2" },
    composer: new MobileMessageDraft(),
    onChange: () => {},
    app: {
      activeSessionId: target.id,
      sessions: [],
      chat: { run: "idle" },
      loading: {},
      status: "online",
      approvals: [] as { sessionId: string }[],
    },
  };
  const draw = (approval?: PermissionPanel) =>
    ui.draw(
      React.createElement(SessionChatControls, { ...props, approval } as React.ComponentProps<
        typeof SessionChatControls
      >),
    );
  await draw();
  expect(ui.button("权限模式")).toBeUndefined();
  await draw({ ...panel, target: { ...target, id: "other" } });
  expect(ui.button("权限模式")).toBeUndefined();
  await draw(panel);
  await ui.press("权限模式");
  expect(ui.text()).toContain("请求批准操作前询问✓");
  await ui.press("完全访问高风险");
  expect(ui.text()).not.toContain("Codex");
  expect(ui.text()).toContain("电脑确认");
  expect(ui.text()).toContain("工具审批");
  expect(request).not.toHaveBeenCalled();
  props.app.approvals = [{ sessionId: target.id }];
  await draw(panel);
  expect(ui.button("确认切换")).toBeUndefined();
  props.app.approvals = [];
  await draw(panel);
  await ui.press("完全访问高风险");
  await draw({ ...panel });
  expect(ui.button("确认切换")).toBeUndefined();
  await ui.press("完全访问高风险");
  await ui.press("确认切换");
  expect(request.mock.calls).toEqual([["bypassPermissions"]]);
  expect(panel.current).toBe("default");
});

test("busy V2 work can pick a bound turn effort while persistent settings stay blocked", async () => {
  const ui = screen(),
    composer = new MobileMessageDraft();
  const revision = "f".repeat(64);
  const props = {
    sessionId: target.id,
    work: { sessionId: target.id, phase: "v2" },
    composer,
    onChange: () => {},
    app: {
      activeSessionId: target.id,
      sessions: [],
      chat: { run: "running" },
      loading: {},
      status: "online",
      approvals: [],
      refreshRuntimeModels: () => {},
      composerCatalog: {
        target,
        models: [{ id: "text", label: "Test", revision, efforts: ["low", "high"] }],
      },
    },
  };
  await ui.draw(
    React.createElement(
      SessionChatControls,
      props as unknown as React.ComponentProps<typeof SessionChatControls>,
    ),
  );
  await ui.press("下条消息的模型");
  await ui.press("Test · text · high");
  expect(composer.model).toEqual({
    kind: "turn",
    label: "Test",
    id: "text",
    revision,
    effort: "high",
  });
});
