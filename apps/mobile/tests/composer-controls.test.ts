// Presentation-only fixtures. No remote protocol is inferred from these choices.
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as deadline from "@codeshell/web/approvalDeadline";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import type { PermissionPanel } from "../src/composer-options";
import { MobileMessageDraft } from "../src/message-draft";
import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
import "./react-native-fixture";

mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
const t: PhoneTranslate = (key, args) => phoneTranslate("zh", key, args);
mock.module("../src/phone-language", () => ({ usePhoneLanguage: () => ({ language: "zh", t }) }));
const { CommandSuggestions, SessionChatControls } = await import("../src/SessionChatControls");
const { UndecidedMessage, UnsentMessages } = await import("../src/UnsentMessages");
const { HostHome } = await import("../src/HostHome");
const { ApprovalCard } = await import("../src/ApprovalCard");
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
  return {
    draw,
    button,
    press,
    disabled: (label: string) => props(button(label)).disabled,
    text: () => text(container),
  };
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

test("a message the computer refused is shown beside the next one, and can be put back or dropped", async () => {
  const ui = screen();
  const draft = new MobileMessageDraft();
  const onChange = mock(() => {});
  const draw = () => ui.draw(React.createElement(UnsentMessages, { draft, onChange }));
  const refuse = async (text: string, next: string) => {
    draft.edit(text);
    await draft.send(
      async (input) => {
        draft.project(new Set([input.clientMessageId!]));
        draft.edit(next);
        input.onRetired?.();
        return false;
      },
      "current",
      () => {},
    );
    await draw();
  };
  await draw();
  expect(ui.text()).toBe("");
  await refuse("first", "second");
  expect(ui.text()).toContain("未发送：first");
  await ui.press("放回输入框");
  expect(draft.text).toBe("first");
  await draw();
  expect(ui.text()).toContain("未发送：second");
  await ui.press("丢弃这条未发送的消息");
  await draw();
  expect([ui.text(), draft.text]).toEqual(["", "first"]);
  expect(onChange).toHaveBeenCalledTimes(2);
});

test("a message is kept as a draft only after a check could not settle it, with a warning", async () => {
  const ui = screen();
  const forget = mock(() => {});
  const onChange = mock(() => {});
  for (const check of ["on its own", "by the person"]) {
    forget.mockClear();
    onChange.mockClear();
    const draft = new MobileMessageDraft();
    const draw = () => ui.draw(React.createElement(UndecidedMessage, { draft, onChange }));
    const send = () =>
      draft.send(
        async (input) => {
          if (!input.checkOnly) input.onUncertain?.(input.clientMessageId!, forget);
          return false;
        },
        "room",
        () => {},
        undefined,
        "room",
      );
    draft.edit("first");
    await send();
    await draw();
    expect(ui.text()).toBe("");
    if (check === "on its own") {
      await draft.verify(async () => "unknown", "room", "room", onChange);
      expect(onChange).toHaveBeenCalledTimes(1);
    } else await send();
    await draw();
    expect(ui.text()).toContain("可能会重复");
    onChange.mockClear();
    expect(forget).not.toHaveBeenCalled();
    await ui.press("放弃核对，保留为草稿");
    expect([draft.text, draft.locked]).toEqual(["first", false]);
    expect([forget, onChange].map((call) => call.mock.calls.length)).toEqual([1, 1]);
    await draw();
    expect(ui.text()).toBe("");
  }
});

test("text changed while a room message was lost is the next draft, and nothing waits for the first", async () => {
  const draft = new MobileMessageDraft();
  const forget = mock(() => {});
  draft.edit("first");
  await draft.send(
    async (input) => {
      draft.edit("first, and more");
      input.onUncertain?.(input.clientMessageId!, forget);
      return false;
    },
    "room",
    () => {},
    undefined,
    "room",
  );
  expect([draft.text, draft.locked]).toEqual(["first, and more", false]);
  expect(forget).toHaveBeenCalledTimes(1);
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
    work: { sessionId: target.id, phase: "ready" },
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
    work: { sessionId: target.id, phase: "ready", bound: true },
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
  expect(ui.button("刷新模型")).toBeUndefined();
  expect(composer.model).toEqual({
    kind: "turn",
    label: "Test",
    id: "text",
    revision,
    effort: "high",
  });
});

test("one tap switches the next model or restores the session default and dismisses the picker", async () => {
  const ui = screen();
  const composer = new MobileMessageDraft();
  composer.edit("保留草稿");
  const app = {
    activeSessionId: target.id,
    sessions: [],
    chat: { run: "idle" },
    loading: {},
    status: "online",
    approvals: [],
    refreshRuntimeModels: () => {},
    runtimeModels: [
      { key: "codex/test", label: "Test Codex", kind: "codex" },
      { key: "claude-code/opus", label: "Opus", kind: "claude-code" },
    ],
  };
  const draw = (bound?: true) =>
    ui.draw(
      React.createElement(SessionChatControls, {
        sessionId: target.id,
        work: { sessionId: target.id, phase: "ready", bound },
        composer,
        onChange: () => {},
        app,
      } as unknown as React.ComponentProps<typeof SessionChatControls>),
    );
  await draw();
  expect(ui.disabled("下条消息的模型")).toBe(true);
  await draw(true);
  expect(ui.disabled("下条消息的模型")).toBe(false);
  for (const [label, id] of [
    ["Test Codex", "codex/test"],
    ["Opus", "claude-code/opus"],
    ["沿用会话模型", undefined],
  ] as const) {
    await ui.press("下条消息的模型");
    await ui.press("刷新模型");
    await ui.press(label);
    expect(ui.button("刷新模型")).toBeUndefined();
    expect(composer.model?.id).toBe(id);
    expect(composer.text).toBe("保留草稿");
  }
});

test("a long desktop catalog keeps CLI models in reach and still allows native selection", async () => {
  const ui = screen();
  const composer = new MobileMessageDraft();
  const connections = Array.from({ length: 30 }, (_, i) => ({ id: "n" + i, label: "M" + i }));
  await ui.draw(
    React.createElement(SessionChatControls, {
      sessionId: target.id,
      composer,
      onChange() {},
      work: { sessionId: target.id, phase: "fresh" },
      app: {
        activeSessionId: target.id,
        sessions: [],
        status: "online",
        approvals: [],
        chat: { run: "idle" },
        loading: {},
        refreshRuntimeModels() {},
        nativeModelSelection: true,
        nativeModelCatalog: { sessionId: target.id, connections },
        runtimeModels: [{ key: "codex/test", kind: "codex", label: "Test Codex" }],
      },
    } as unknown as React.ComponentProps<typeof SessionChatControls>),
  );
  await ui.press("下条消息的模型");
  expect(ui.text()).not.toContain("M29");
  expect(ui.text()).toContain("Test Codex");
  await ui.press("桌面模型连接");
  await ui.press("M29 · n29");
  expect(composer.model?.id).toBe("n29");
  expect(ui.button("刷新模型")).toBeUndefined();
  await ui.press("下条消息的模型");
  expect(ui.text()).not.toContain("M28");
  await ui.press("Test Codex");
  expect(composer.model?.id).toBe("codex/test");
  expect(ui.button("刷新模型")).toBeUndefined();
});

test("large effort and provider catalogs stay compact without hiding model choices", async () => {
  const ui = screen();
  const composer = new MobileMessageDraft();
  const models = Array.from({ length: 6 }, (_, i) => ({
    id: "text" + i,
    label: "Turn " + i,
    revision: "f".repeat(64),
    efforts: ["low", "medium", "high", "xhigh"],
  }));
  const codex = Array.from({ length: 20 }, (_, i) => ({
    key: "codex/" + i,
    kind: "codex",
    label: "Model " + i,
  }));
  await ui.draw(
    React.createElement(SessionChatControls, {
      sessionId: target.id,
      composer,
      onChange() {},
      work: { sessionId: target.id, phase: "ready", bound: true },
      app: {
        activeSessionId: target.id,
        sessions: [],
        status: "online",
        approvals: [],
        chat: { run: "idle" },
        loading: {},
        refreshRuntimeModels() {},
        composerCatalog: { target, models },
        runtimeModels: [...codex, { key: "other", kind: "claude-code", label: "Other CLI" }],
      },
    } as unknown as React.ComponentProps<typeof SessionChatControls>),
  );
  await ui.press("下条消息的模型");
  expect(ui.text()).not.toContain("Turn 5");
  expect(ui.text()).not.toContain("Model 19");
  expect(ui.text()).toContain("Model 0");
  expect(ui.text()).toContain("Other CLI");
  await ui.press("Codex");
  await ui.press("Model 19");
  expect(composer.model?.id).toBe("codex/19");
  expect(ui.button("刷新模型")).toBeUndefined();
  await ui.press("下条消息的模型");
  await ui.press("本轮模型与推理强度");
  await ui.press("Turn 5 · text5 · high");
  expect(composer.model).toMatchObject({ id: "text5", effort: "high" });
  expect(ui.button("刷新模型")).toBeUndefined();
});

// B-16: the model button echoes the next turn's model from the Session's own
// directory row, for every runtime, and a valid draft choice still wins.
for (const runtime of ["native", "codex", "claude-code"] as const)
  test(`the ${runtime} model button echoes the directory choice and the value in effect`, async () => {
    const ui = screen();
    const composer = new MobileMessageDraft();
    const row = (settings: { model?: string }, effective: { model?: string }) => ({
      sessionId: target.id,
      projectId: runtime === "native" ? "session-v2:unassigned" : "project",
      source: { runtime, origin: "mobile" },
      settings,
      effective,
    });
    const app = {
      activeSessionId: target.id,
      sessions: [{ id: target.id, model: "previous-list-model" }],
      workSessionRead: { sessions: [row({ model: "model-choice" }, { model: "model-choice" })] },
      chat: { run: "idle" },
      loading: {},
      status: "online",
      approvals: [],
      refreshRuntimeModels: () => {},
      composerCatalog: {
        target,
        models: [
          { id: "device", label: "Device default", revision: "e".repeat(64), sessionEffort: "low" },
        ],
      },
    };
    const draw = () =>
      ui.draw(
        React.createElement(SessionChatControls, {
          sessionId: target.id,
          work: { sessionId: target.id, phase: "ready" },
          composer,
          onChange: () => {},
          app,
        } as unknown as React.ComponentProps<typeof SessionChatControls>),
      );
    const label = () => ui.button("下条消息的模型")?.getAttribute("aria-valuetext") ?? ui.text();
    await draw();
    expect(ui.text()).toContain("model-choice");
    expect(ui.text()).not.toContain("Device default");
    expect(ui.text()).not.toContain("previous-list-model");
    expect(ui.text()).not.toContain("会话模型");
    app.workSessionRead = { sessions: [row({}, { model: "model-live" })] };
    await draw();
    expect(ui.text()).toContain("model-live");
    expect(ui.text()).not.toContain("生效");
    app.workSessionRead = { sessions: [row({ model: "model-choice" }, { model: "model-live" })] };
    await draw();
    expect(ui.text()).toContain("model-choice");
    expect(ui.text()).toContain("生效 model-live");
    composer.model = { kind: "external", id: "draft-model", label: "Draft model" };
    await draw();
    expect(label()).toContain("Draft model");
    expect(ui.text()).not.toContain("model-choice");
    expect(ui.text()).not.toContain("生效 model-live");
    composer.model = undefined;
    app.workSessionRead = { sessions: [] };
    await draw();
    expect(ui.text()).not.toContain("model-choice");
  });

test("the model button names the model, whichever record of the Session is here", async () => {
  const ui = screen();
  const composer = new MobileMessageDraft();
  const row = (settings: object, effective: object = settings) => ({
    sessionId: target.id,
    settings,
    effective,
  });
  const app: Record<string, unknown> = {
    activeSessionId: target.id,
    sessions: [],
    workSessionRead: { sessions: [] },
    chat: { run: "idle" },
    loading: {},
    status: "online",
    approvals: [],
    refreshRuntimeModels() {},
    runtimeModels: [{ key: "codex/gpt-test", kind: "codex", label: "GPT Test" }],
    nativeModelSelection: true,
    nativeModelCatalog: {
      sessionId: target.id,
      connections: [
        { id: "conn-1", label: "Opus Test" },
        { id: "conn-2", label: "Other" },
      ],
    },
  };
  const draw = (work: object) =>
    ui.draw(
      React.createElement(SessionChatControls, {
        sessionId: target.id,
        work: { sessionId: target.id, phase: "ready", bound: true, ...work },
        composer,
        onChange() {},
        app,
      } as unknown as React.ComponentProps<typeof SessionChatControls>),
    );
  const label = () => ui.button("下条消息的模型")?.getAttribute("aria-valuetext") ?? ui.text();
  await draw({});
  expect(label()).toContain("正在获取模型");
  // Not on a page of the directory read so far, but open here.
  await draw({ session: { turns: [], session: row({ model: "conn-1", effort: "high" }) } });
  expect(label()).toContain("Opus Test · high");
  expect(label()).not.toContain("conn-1");
  // A listed row that names no model does not hide the one that is known.
  app.workSessionRead = { sessions: [row({})] };
  await draw({ session: { turns: [], session: row({ model: "codex/gpt-test" }) } });
  expect(label()).toContain("GPT Test");
  // The effort of another model is never put beside this one.
  app.workSessionRead = {
    sessions: [row({ model: "conn-1" }, { model: "conn-2", effort: "low" })],
  };
  await draw({});
  expect(label()).toContain("Opus Test");
  expect(label()).toContain("生效 Other");
  expect(label()).not.toContain("low");
  await ui.press("下条消息的模型");
  await ui.press("GPT Test");
  expect(composer.model).toMatchObject({ kind: "external", id: "codex/gpt-test", base: "conn-1" });
  composer.model = { kind: "turn", id: "conn-2", label: "Other", effort: "max", revision: "r" };
  await draw({});
  expect(label()).toContain("Other · max · 仅下一条");
  composer.model = undefined;
  app.workSessionRead = { sessions: [], status: "error" };
  await draw({});
  expect(label()).toContain("模型未获取");
});

test("the home screen opens the chosen session and creates in the selected project only while current", async () => {
  const ui = screen();
  const project = { id: "p", name: "Mobile", path: "/p" };
  const events: unknown[] = [];
  const draw = (status: "online" | "offline", error?: string) =>
    ui.draw(
      React.createElement(HostHome, {
        deviceName: "Mac",
        api: {} as React.ComponentProps<typeof HostHome>["api"],
        onNewCli: () => {},
        onExternal: () => {},
        quick: null,
        filter: { tab: "all", query: "", project: "p" },
        scrollPosition: { current: 0 },
        onCreate: (scope) => events.push(scope),
        onOpenSession: (id) => events.push(id),
        onMore: () => {},
        onSwitch: () => {},
        onPicker: () => {},
        onFilter: (filter) => events.push(filter),
        app: {
          status,
          projects: [project],
          sessions: [
            {
              id: "s",
              title: "Design",
              cwd: "/p",
              projectId: "p",
              updatedAt: 1,
              awaitingApproval: true,
            },
          ],
          workSessionRead: { status: error },
          approvals: [],
          chat: {},
          loading: {},
          unreadSessionIds: new Set(),
        } as never,
      }),
    );
  await draw("online");
  expect(ui.text()).toContain(t("homeConfirm"));
  await ui.press(t("homeWaiting") + "1");
  await ui.press("Design");
  await ui.press(t("newChat"));
  expect(events).toEqual([{ tab: "waiting", query: "", project: "p" }, "s", project]);
  for (const [status, err] of [
    ["offline"],
    ["online", "error"],
    ["online", "denied"],
    ["online", "upgrade"],
  ] as const) {
    await draw(status, err);
    expect(ui.text()).not.toContain(t("homeConfirm"));
    for (const title of ["Design", t("newChat")]) {
      const button = ui.button(title);
      expect(button).toBeTruthy();
      expect(
        button[Object.keys(button).find((k) => k.startsWith("__reactProps"))!].onClick,
      ).toBeUndefined();
    }
  }
});
test("collapsing approval options cancels project-wide permission before approval", async () => {
  const ui = screen();
  const answers: unknown[] = [];
  // Bun resolves the shared timer's React from web. Metro uses the phone's React.
  const clock = spyOn(deadline, "useNow").mockReturnValue(Date.now());
  try {
    await ui.draw(
      React.createElement(ApprovalCard, {
        approval: {
          sessionId: "s",
          requestId: "r",
          toolName: "Edit",
          summary: "Preview",
          risk: "medium",
          pathScoped: true,
        } as never,
        rememberScope: true,
        respond: (...args) => {
          answers.push(args);
        },
      }),
    );
    expect(ui.button(t("projectScope"))).toBeUndefined();
    await ui.press(t("homeOther") + " ⌄");
    await ui.press(t("projectScope"));
    await ui.press(t("homeOther") + " ⌃");
    await ui.press(t("homeOnce"));
    expect(answers).toEqual([["r", "approve", { scope: "once" }]]);
  } finally {
    clock.mockRestore();
  }
});
