import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
// The real NativeTerminal shell over a real RemoteTerminalChannel. React Native primitives are
// mapped to plain host elements and the DOM-component surface is a recorder, so this checks the
// shell's own decisions (status, explicit create, socket generations) without a device or socket.
import { afterEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { RemoteTerminalChannel } from "../../../packages/web/src/hooks/remoteTerminalChannel";

import { alerts } from "./react-native-fixture";

type Props = Record<string, any>;
mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
let keyboardBoxes = 0;
mock.module("../src/KeyboardAvoidingBox", () => ({
  KeyboardAvoidingBox: ({ children }: Props) => {
    keyboardBoxes++;
    return React.createElement("div", null, children);
  },
}));
let language: "zh" | "en" = "zh";
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: language,
    t: ((key, args) => phoneTranslate(language, key, args)) satisfies PhoneTranslate,
  }),
}));

/** Everything the shell asks of the web-view surface, in order. */
const calls: Array<[string, unknown?]> = [];
let surface: Props = {};
mock.module("../src/TerminalSurface", () => ({
  default: (props: Props) => {
    surface = props;
    React.useImperativeHandle(props.ref, () => ({
      receive: (frame: string) => calls.push(["receive", JSON.parse(frame).type]),
      open: (id: unknown) => calls.push(["open", id]),
      create: () => calls.push(["create"]),
    }));
    return null;
  },
}));
const { NativeTerminal, terminalStatus } = await import("../src/NativeTerminal");

const roots: Array<{ root: Root; container: any }> = [];
afterEach(async () => {
  for (const { root } of roots.splice(0)) await act(async () => root.unmount());
  calls.length = 0;
  alerts.length = 0;
  language = "zh";
});

function walk(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(walk)];
}
function text(node: any): string {
  // React assigns a lone string child through textContent rather than a text node.
  return `${node.nodeValue ?? (node.childNodes?.length ? "" : (node.textContent ?? ""))}${Array.from(
    node.childNodes ?? [],
  )
    .map(text)
    .join("")}`;
}
function reactProps(node: any): Props {
  return node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
}

const project = { id: "p1", name: "Fixture app", path: "/fixture/app" };
const terminals = ["alpha", "bravo"].map((id, i) => ({
  id,
  title: id,
  pid: 10 + i,
  origin: i ? ("remote" as const) : ("desktop" as const),
  cwd: "/fixture/app",
}));
const sent: unknown[] = [];

async function render(
  online = true,
  target: { id?: string; name: string; path: string } = project,
  panelCli = false,
) {
  ensureMiniDom();
  const channel = new RemoteTerminalChannel();
  sent.length = 0;
  channel.bind((event) => (sent.push(event), true), true, 1);
  const container = document.createElement("div");
  const root = createRoot(container);
  roots.push({ root, container });
  const draw = (next: boolean) =>
    act(async () => {
      root.render(
        React.createElement(NativeTerminal, { channel, project: target, online: next, panelCli }),
      );
    });
  await draw(online);
  const controls = (value: Props) =>
    act(async () => {
      await surface.onControls({
        terminals: [],
        opening: false,
        ended: false,
        message: "",
        ...value,
      });
    });
  const button = (label: string) => {
    const found = walk(container).find(
      (node) =>
        node.tagName?.toLowerCase() === "button" && reactProps(node)["aria-label"] === label,
    );
    if (!found) throw new Error("No button " + label + " in " + text(container));
    return found;
  };
  const press = (node: any) => act(async () => reactProps(node).onClick?.());
  return { channel, container, draw, controls, button, press, text: () => text(container) };
}

test("the header names the terminal, its project and its state from existing state only", async () => {
  const view = await render();
  expect(keyboardBoxes).toBeGreaterThan(0);
  expect(view.text()).toContain("连接中…");
  await view.controls({ enabled: true, terminals, selected: "bravo" });
  expect(view.text()).toContain("bravo");
  expect(view.text()).toContain("Fixture app · 运行中");
  expect(view.button("选择终端: bravo, 运行中")).toBeTruthy();
  await view.controls({ enabled: true, terminals, selected: "bravo", opening: true });
  expect(view.text()).toContain("Fixture app · 连接中…");
  await view.controls({ enabled: true, terminals: [terminals[0]], selected: "bravo", ended: true });
  expect(view.text()).toContain("已结束");
  expect(view.text()).not.toContain("运行中");
  await view.draw(false);
  expect(view.text()).toContain("已断开");
  expect(view.text()).toContain("与电脑的连接已断开");
  await view.draw(true);
  await view.controls({ enabled: false, terminals: [] });
  expect(view.text()).toContain("未开启");
  expect(view.text()).toContain("允许远程终端");
});

test("only the New button creates; choosing from the list attaches; showing never does either", async () => {
  const view = await render();
  await view.controls({ enabled: true, terminals, selected: "bravo" });
  expect(calls.filter(([name]) => name !== "receive")).toEqual([]);

  await view.press(view.button("新建终端"));
  expect(calls.filter(([name]) => name !== "receive")).toEqual([["create"]]);

  calls.length = 0;
  await view.press(view.button("选择终端: bravo, 运行中"));
  expect(sent).toContainEqual({ type: "terminal.list" });
  const rows = walk(view.container).filter(
    // List rows are the unlabeled buttons; the header chooser carries an accessibility label.
    (node) =>
      node.tagName?.toLowerCase() === "button" &&
      !reactProps(node)["aria-label"] &&
      /^(alpha|bravo)/.test(text(node)),
  );
  expect(rows.map(text)).toEqual(["alpha桌面创建 · 10", "bravo远程创建 · 11"]);
  // The current terminal only closes the list; another one is attached by id.
  await view.press(rows[1]);
  expect(calls).toEqual([]);
  await view.press(view.button("选择终端: bravo, 运行中"));
  const again = walk(view.container).find(
    (node) =>
      node.tagName?.toLowerCase() === "button" &&
      !reactProps(node)["aria-label"] &&
      text(node).startsWith("alpha"),
  );
  await view.press(again);
  expect(calls).toEqual([["open", "alpha"]]);

  // While connecting or offline nothing can be created or chosen.
  await view.controls({ enabled: true, terminals, selected: "alpha", opening: true });
  expect(reactProps(view.button("新建终端")).disabled).toBe(true);
  await view.draw(false);
  await view.controls({ enabled: true, terminals, selected: "alpha" });
  expect(reactProps(view.button("新建终端")).disabled).toBe(true);
});

test("a new socket bumps the surface generation and stale-generation frames are dropped", async () => {
  const view = await render();
  expect(surface.generation).toBe(0);
  await surface.send({ type: "terminal.list" }, 0);
  expect(sent).toEqual([{ type: "terminal.list" }]);

  await act(async () => view.channel.bind(() => (sent.push("new socket"), true), true, 2));
  expect(surface.generation).toBe(1);
  sent.length = 0;
  // A frame queued by the old surface generation must not reach the new socket.
  await surface.send({ type: "terminal.input", terminalId: "alpha", data: "x" }, 0);
  expect(sent).toEqual([]);
  await surface.send({ type: "terminal.input", terminalId: "alpha", data: "y" }, 1);
  expect(sent).toEqual(["new socket"]);

  // Server frames still reach the surface, and ending a terminal asks first.
  view.channel.accept({ type: "terminal.data", terminalId: "alpha", data: "z" });
  expect(calls).toContainEqual(["receive", "terminal.data"]);
  await view.controls({ enabled: true, terminals, selected: "alpha" });
  const end = walk(view.container).find(
    (node) => node.tagName?.toLowerCase() === "button" && text(node) === "结束",
  );
  await view.press(end);
  expect(alerts.map((a) => [a.title, a.body])).toEqual([
    ["结束终端？", "alpha 在电脑上也会关闭。"],
  ]);
});

test("English follows the phone language, including the surface's own strings", async () => {
  language = "en";
  const view = await render();
  await view.controls({ enabled: true, terminals, selected: "bravo" });
  expect(surface.language).toBe("en");
  expect(view.text()).toContain("Fixture app · Running");
  expect(view.button("New terminal")).toBeTruthy();
  await view.draw(false);
  expect(view.text()).toContain("Disconnected");
});

test("status derivation covers every state", () => {
  const base = { terminals: [], opening: false, ended: false, message: "" };
  expect(terminalStatus(false, { ...base, enabled: true, selected: "a" })).toBe("offline");
  expect(terminalStatus(true, undefined)).toBe("connecting");
  expect(terminalStatus(true, { ...base, opening: true })).toBe("connecting");
  expect(terminalStatus(true, { ...base, enabled: false })).toBe("off");
  expect(terminalStatus(true, { ...base, enabled: true, selected: "a", ended: true })).toBe(
    "ended",
  );
  expect(terminalStatus(true, { ...base, enabled: true, selected: "a" })).toBe("running");
  expect(terminalStatus(true, { ...base, enabled: true })).toBe("idle");
});

test("a legacy project without an id never creates a terminal in the desktop home", async () => {
  const view = await render(true, { path: project.path, name: project.name });
  await view.controls({ enabled: true, terminals });
  expect(reactProps(view.button("新建终端")).disabled).toBe(true);
  expect(view.text()).toContain("项目标识");
  expect(reactProps(view.button("选择终端: 选择终端, 未连接")).disabled).toBe(false);
});

test("re-enabling terminal access cannot revive an old kill confirmation or pending open", async () => {
  const view = await render();
  await view.controls({ enabled: true, terminals, selected: "alpha" });
  await view.press(
    walk(view.container).find(
      (node) => node.tagName?.toLowerCase() === "button" && text(node) === "结束",
    ),
  );
  const confirm = alerts[0].buttons.find((button) => button.style === "destructive")!;
  await surface.send({ type: "terminal.open", requestId: "old", terminalId: "alpha" }, 0);
  view.channel.accept({ type: "terminal.list.ok", enabled: false, terminals: [] });
  view.channel.accept({ type: "terminal.list.ok", enabled: true, terminals });
  await view.controls({ enabled: true, terminals, selected: "alpha" });
  calls.length = 0;
  sent.length = 0;
  confirm.onPress();
  view.channel.accept({
    type: "terminal.opened",
    requestId: "old",
    terminal: terminals[0],
    replay: "old screen",
  });
  expect(sent).toEqual([]);
  expect(calls).toEqual([]);
});

test("exit retires an open confirmation before the surface updates its controls", async () => {
  const view = await render();
  await view.controls({ enabled: true, terminals, selected: "alpha" });
  await view.press(
    walk(view.container).find(
      (node) => node.tagName?.toLowerCase() === "button" && text(node) === "结束",
    ),
  );
  const confirm = alerts[0].buttons.find((button) => button.style === "destructive")!;
  view.channel.accept({ type: "terminal.exit", terminalId: "alpha", exitCode: 0 });
  confirm.onPress();
  expect(calls).toContainEqual(["receive", "terminal.exit"]);
  expect(sent).toEqual([]);
});

async function panelShell(open: object = {}, cwd = project.path) {
  const view = await render(true, project, true);
  await view.controls({ enabled: true });
  expect(sent).toEqual([]);
  await surface.send(
    { type: "terminal.open", projectId: "p1", requestId: "launch", cols: 80, rows: 24, ...open },
    0,
  );
  await act(async () => {
    view.channel.accept({
      type: "terminal.opened",
      requestId: "launch",
      terminal: { ...terminals[1], cwd },
      replay: "",
    });
  });
  await view.controls({ enabled: true, terminals, selected: "bravo" });
  return view;
}

test("Panel CLI shows an explicit start action while empty and does not type on open", async () => {
  const view = await render(true, project, true);
  await view.controls({ enabled: true });
  expect(view.text()).toContain("code-shell panel console");
  expect(calls).toEqual([]);
  await view.press(view.button("新建终端"));
  expect(calls).toEqual([["create"]]);
  expect(sent).toEqual([]);
});

test("Panel CLI fills one fresh shell once without submitting the command", async () => {
  const view = await panelShell();
  expect(sent).toHaveLength(1);
  const insert = reactProps(view.button("填入命令")).onClick;
  await act(async () => {
    insert();
    insert();
  });
  expect(sent.slice(1)).toEqual([
    { type: "terminal.input", terminalId: "bravo", data: "code-shell panel console" },
  ]);
  expect(view.text()).not.toContain("填入命令");
});

test("attaching, a different project or a mismatched cwd cannot arm Panel CLI", async () => {
  for (const view of [
    await panelShell({ terminalId: "bravo" }),
    await panelShell({ projectId: "other" }),
    await panelShell({}, "/fixture/another"),
  ])
    expect(view.text()).not.toContain("填入命令");
  expect(sent).toContainEqual({ type: "terminal.detach", terminalId: "bravo" });
});

test("typing, reconnect, exit and access loss invalidate even a queued Panel CLI press", async () => {
  for (const reason of ["input", "socket", "exit", "disabled"]) {
    const view = await panelShell();
    const insert = reactProps(view.button("填入命令")).onClick;
    await act(async () => {
      if (reason === "input")
        await surface.send({ type: "terminal.input", terminalId: "bravo", data: "x" }, 0);
      if (reason === "socket") view.channel.bind((event) => (sent.push(event), true), true, 2);
      if (reason === "exit")
        view.channel.accept({ type: "terminal.exit", terminalId: "bravo", exitCode: 0 });
      if (reason === "disabled")
        view.channel.accept({ type: "terminal.list.ok", enabled: false, terminals: [] });
      sent.length = 0;
      insert();
    });
    expect(sent).toEqual([]);
    expect(view.text()).not.toContain("填入命令");
  }
});
