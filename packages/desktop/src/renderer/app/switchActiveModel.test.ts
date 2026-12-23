import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { historyBridge } from "../../../scripts/history-page-fixture";
import { captureWorkbenchPort, installDesktopSessions } from "../session-connection";
import { ensureMiniDom } from "../test-utils/renderHook";
import { clearDesktopModelChoices, hasDesktopModelChoice } from "./sessionModelRoute";
import { switchActiveModel } from "./switchActiveModel";

let bridgeBefore: PropertyDescriptor | undefined;
let dispose: (() => void) | undefined;

beforeEach(() => {
  ensureMiniDom();
  bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { log: mock(() => {}) },
  });
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  clearDesktopModelChoices();
  if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
  else Reflect.deleteProperty(window, "codeshell");
});

async function connect(stored?: (model: string | null | undefined) => { model?: string }) {
  const writes: Array<Record<string, unknown>> = [];
  const host = historyBridge({
    rows: () => [{ id: "bound", updatedAt: 1, model: "codex/gpt-6.3-astra" }],
    read(method, params) {
      if (method === "session-v2/sessions/updateSettings") writes.push(params);
    },
    updateSettings: stored && ((request) => stored(request.model)),
  });
  Object.assign(window.codeshell, { sessionV3: host.bridge });
  const root = installDesktopSessions(
    host.bridge,
    Object.assign(new EventTarget(), { hidden: false }),
  );
  dispose = () => root.dispose();
  await root.ready();
  const port = captureWorkbenchPort()!;
  const save = (patch: { model: string; effort: null }) =>
    port.configure("bound", "p", patch).then(
      () => true,
      () => false,
    );
  return { writes, save };
}

function overrides(initial: Record<string, string>) {
  let state = initial;
  const set = (
    next: Record<string, string> | ((previous: Record<string, string>) => Record<string, string>),
  ) => {
    state = typeof next === "function" ? next(state) : next;
  };
  return { set, get: () => state };
}

test("a composer pick is shown at once and written to the Host through sessions/updateSettings", async () => {
  const { writes, save } = await connect();
  const state = overrides({ "p::bound": "codex/gpt-6.3-astra" });
  const done = switchActiveModel({
    currentModelKey: "codex/gpt-6.3-astra",
    nextModelKey: "codex/gpt-6.4",
    activeBucket: "p::bound",
    activeSessionId: "bound",
    hostModelKey: "codex/gpt-6.3-astra",
    setModelOverrides: state.set,
    save,
  });
  // Optimistic: before the Host answers.
  expect(state.get()["p::bound"]).toBe("codex/gpt-6.4");
  expect(hasDesktopModelChoice("p::bound", "codex/gpt-6.4")).toBe(true);
  await done;
  expect(writes).toEqual([
    expect.objectContaining({ sessionId: "bound", model: "codex/gpt-6.4", effort: null }),
  ]);
  expect(state.get()["p::bound"]).toBe("codex/gpt-6.4");
});

test("an immediate send after a settled pick checks stored settings before writing again", async () => {
  const model = "codex/gpt-6.4";
  let settings: { model?: string; effort?: string } = {};
  let modelSource: "profile" | undefined;
  const writes: string[] = [];
  const host = historyBridge({
    // An effective default alone is not an explicit choice.
    rows: () => [{ id: "bound", updatedAt: 1, model, settings, modelSource }],
    updateSettings(request) {
      writes.push(request.operationId);
      modelSource = undefined;
      settings = { model: request.model ?? undefined, effort: request.effort ?? undefined };
      return settings;
    },
  });
  Object.assign(window.codeshell, { sessionV3: host.bridge });
  const root = installDesktopSessions(host.bridge, Object.assign(new EventTarget(), { hidden: false }));
  dispose = () => root.dispose();
  await root.ready();
  const save = (intent: "edit" | "confirm" = "confirm") =>
    captureWorkbenchPort()!.configure("bound", "p", { model, effort: null }, intent);
  // Picker committed, but the directory notification that retires the local
  // edit has not arrived by the time the launch's capability read resolves.
  await save("edit");
  expect(writes).toHaveLength(1);
  await save();
  expect(writes).toHaveLength(1);
  // A changed field must be cleared even though the model still matches.
  settings = { model, effort: "high" };
  await save();
  expect(writes).toHaveLength(2);
  expect(settings.effort).toBeUndefined();
  // Confirm against explicit settings only. A profile source still needs
  // clearing, and a later explicit edit still goes to the Host.
  settings = {};
  await save();
  expect(writes).toHaveLength(3);
  modelSource = "profile";
  await save();
  expect(writes).toHaveLength(4);
  await save("edit");
  expect(writes).toHaveLength(5);
});

test("a pick the Host does not store returns the composer to the Host's model", async () => {
  const { writes, save } = await connect(() => ({ model: "codex/gpt-6.3-astra" }));
  const state = overrides({ "p::bound": "codex/gpt-6.3-astra" });
  await switchActiveModel({
    currentModelKey: "codex/gpt-6.3-astra",
    nextModelKey: "codex/gpt-6.4",
    activeBucket: "p::bound",
    activeSessionId: "bound",
    hostModelKey: "codex/gpt-6.3-astra",
    setModelOverrides: state.set,
    save,
  });
  expect(writes).toHaveLength(1);
  expect(state.get()["p::bound"]).toBe("codex/gpt-6.3-astra");
  expect(hasDesktopModelChoice("p::bound", "codex/gpt-6.4")).toBe(false);
});

test("a draft pick without a Session row stays local for its first run", async () => {
  const state = overrides({});
  await switchActiveModel({
    currentModelKey: null,
    nextModelKey: "native-model",
    activeBucket: "p::_none_",
    activeSessionId: null,
    setModelOverrides: state.set,
    save: async () => undefined,
  });
  expect(state.get()).toEqual({ "p::_none_": "native-model" });
  expect(hasDesktopModelChoice("p::_none_", "native-model")).toBe(true);
});
