import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PetApi } from "../../preload/pet-api";
import type { DesktopHostStatus } from "../../preload/types";
import { findAllByProp, reactPropsOf, textOf } from "../test-utils/focusFake";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

ensureMiniDom();
const { PetChatHost } = await import("./PetChatHost");
const { PetStateProvider, usePetState } = await import("./PetStateProvider");
const { ToastProvider } = await import("../ui/ToastProvider");

const SESSION = "pet-input-test";
const originalBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
const originalScroll = HTMLElement.prototype.scrollIntoView;

let container: HTMLElement;
let root: Root;
let settings: Record<string, unknown>;
let failure: string | null;
let sent: Array<{ message: string; model?: string }>;
let hostListeners: Set<(status: DesktopHostStatus) => void>;
let latest: ReturnType<typeof usePetState>;

const petApi = {
  getSnapshot: async () => ({
    version: 1,
    generation: 0,
    workerState: "active",
    sessions: [],
    pending: [],
    observedAt: 1,
  }),
  onProjectionEvent: () => () => {},
  onChatEvent: () => () => {},
  onAttentionEvent: () => () => {},
  readChat: async () => ({ petSessionId: SESSION, entries: [], hasMore: false }),
  getAttentionSnapshot: async () => ({ surfaceablePendingCount: 0 }),
  setActiveSession: async () => ({ ok: true }),
  setWidgetSurface: async () => ({ ok: true }),
  dispatch: async (command: { type: string; message: string; model?: string }) => {
    if (command.type === "chat") {
      sent.push({ message: command.message, ...(command.model && { model: command.model }) });
      return { ok: true, type: "chat", petSessionId: SESSION, result: null };
    }
    return { ok: true, type: "global_status", version: 1, petSessionId: SESSION, sessions: [] };
  },
} as unknown as PetApi;

async function settle(work: () => unknown = () => {}) {
  await act(async () => {
    await work();
  });
  for (let i = 0; i < 4; i += 1) await act(flushMicrotasks);
}

function Chat() {
  latest = usePetState();
  return (
    <PetChatHost
      defaultProjectPath={null}
      defaultModelKey="workbench-model"
      modelOptions={[]}
      onOpenSession={() => {}}
    />
  );
}

const sendButton = () =>
  findAllByProp(container, "onClick").findLast((node) => /^(发送|Send)$/.test(textOf(node)));
const textarea = () => findAllByProp(container, "onKeyDown").find((n) => n.tagName === "TEXTAREA");

/** Types a message and presses Enter; the button must offer the same. */
async function send(message: string) {
  await settle(() =>
    reactPropsOf(textarea()).onChange({ target: { value: message }, currentTarget: {} }),
  );
  expect(reactPropsOf(sendButton()).disabled).toBe(false);
  await settle(() =>
    reactPropsOf(textarea()).onKeyDown({
      key: "Enter",
      keyCode: 13,
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault() {},
    }),
  );
}

beforeEach(async () => {
  HTMLElement.prototype.scrollIntoView = () => {};
  settings = { pet: { chatModelKey: "saved-model" } };
  failure = "settings.json is damaged";
  sent = [];
  hostListeners = new Set();
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    writable: true,
    value: {
      pet: petApi,
      getSettings: async () => {
        if (failure) throw new Error(failure);
        return settings;
      },
      updateSettings: async () => {
        if (failure) throw new Error(failure);
      },
      onDesktopHostStatus: (listener: (status: DesktopHostStatus) => void) => {
        hostListeners.add(listener);
        listener("reconnecting");
        return () => hostListeners.delete(listener);
      },
      log() {},
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await settle(() => root.unmount());
  document.body.removeChild(container);
  HTMLElement.prototype.scrollIntoView = originalScroll;
  if (originalBridge) Object.defineProperty(window, "codeshell", originalBridge);
  else Reflect.deleteProperty(window, "codeshell");
});

const mount = () =>
  settle(() =>
    root.render(
      <ToastProvider>
        <PetStateProvider api={petApi}>
          <Chat />
        </PetStateProvider>
      </ToastProvider>,
    ),
  );

test("a message goes out while the settings cannot be read, without naming a model", async () => {
  await mount();
  await send("hello");
  expect(sent).toEqual([{ message: "hello" }]);

  failure = null;
  await settle(() => window.dispatchEvent(new Event("focus")));
  await send("again");
  expect(sent[1]).toEqual({ message: "again", model: "saved-model" });
});

test("the saved model is read again when the desktop service answers again", async () => {
  await mount();
  failure = null;
  await settle(() => hostListeners.forEach((listener) => listener("ready")));
  await send("hello");
  expect(sent).toEqual([{ message: "hello", model: "saved-model" }]);
});

test("a failed second read keeps the known model on show", async () => {
  failure = null;
  await mount();
  expect(latest.chatModelKey).toBe("saved-model");
  failure = "settings.json is damaged";
  await settle(() => window.dispatchEvent(new Event("codeshell:settings-changed")));
  expect(latest.chatModelKey).toBe("saved-model");
  await send("hello");
  expect(sent).toEqual([{ message: "hello" }]);
});

test("a model choice that was not saved is said", async () => {
  failure = null;
  await mount();
  failure = "settings.json is read-only";
  await settle(() => latest.setChatModelKey("other-model"));
  expect(latest.chatModelKey).toBe("saved-model");
  expect(textOf(container)).toContain("settings.json is read-only");
  await send("hello");
  expect(sent).toEqual([{ message: "hello", model: "saved-model" }]);
});
