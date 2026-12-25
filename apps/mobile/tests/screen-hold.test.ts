import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Platform } from "react-native";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { appState } from "./react-native-fixture";
import { MobileMessageDraft } from "../src/message-draft";

const { useScreenHold } = await import("../src/screen-hold");
const { useMessageDrafts } = await import("../src/use-message-drafts");
const settle = () => new Promise((done) => setTimeout(done, 5));

async function mount(screen: () => Promise<any>) {
  ensureMiniDom();
  const root = createRoot(document.createElement("div"));
  const Screen = ({ moving }: { moving: boolean }) => {
    useScreenHold(moving, screen);
    return null;
  };
  return {
    draw: (moving: boolean) =>
      act(async () => {
        root.render(React.createElement(Screen, { moving }));
        await settle();
      }),
    unmount: () =>
      act(async () => {
        root.unmount();
        await settle();
      }),
  };
}

function lock() {
  const calls: string[] = [];
  const screen = {
    activateKeepAwakeAsync: async () => void calls.push("hold"),
    deactivateKeepAwake: async () => void calls.push("release"),
  };
  return { calls, screen, load: async () => screen };
}

test("the screen stays on only while an upload moves in the open app", async () => {
  const { calls, load } = lock();
  const view = await mount(load);
  await view.draw(false);
  expect(calls).toEqual([]);
  await view.draw(true);
  await view.draw(true);
  expect(calls).toEqual(["hold"]);
  await view.draw(false);
  expect(calls).toEqual(["hold", "release"]);
  await view.draw(true);
  await act(async () => {
    appState.emit("background");
    await settle();
  });
  expect(calls.splice(0)).toEqual(["hold", "release", "hold", "release"]);
  await act(async () => {
    appState.emit("active");
    await settle();
  });
  await view.unmount();
  appState.emit("background");
  appState.emit("active");
  await settle();
  expect(calls).toEqual(["hold", "release"]);
});

test("a slow request is still released, and a browser is left alone", async () => {
  const { calls, screen } = lock();
  let ready!: (value: typeof screen) => void;
  const loading = new Promise<typeof screen>((resolve) => (ready = resolve));
  const view = await mount(() => loading);
  await view.draw(true);
  await view.unmount();
  expect(calls).toEqual([]);
  ready(screen);
  await settle();
  expect(calls.splice(0)).toEqual(["hold", "release"]);

  const { OS } = Platform;
  Platform.OS = "web";
  try {
    const browser = await mount(async () => screen);
    await browser.draw(true);
    await browser.unmount();
    expect(calls).toEqual([]);
  } finally {
    Platform.OS = OS;
  }
});

test("a phone without the module still uploads", async () => {
  ensureMiniDom();
  const root = createRoot(document.createElement("div"));
  let screen!: ReturnType<typeof useMessageDrafts>;
  const Screen = () => {
    // Loads the native module, which does not exist here.
    screen = useMessageDrafts(undefined, "http://192.0.2.1:4000", undefined, false);
    return null;
  };
  await act(async () => root.render(React.createElement(Screen)));
  const draft = new MobileMessageDraft();
  screen.drafts.current.set("a", draft);
  draft.edit("text");
  await act(async () => {
    await draft.send(
      async (input) => {
        input.onUploadProgress!({ sent: 1, total: 2, waiting: false });
        await settle();
        return true;
      },
      "s",
      screen.refreshDraft,
    );
  });
  expect([draft.text, draft.uploadMoving]).toEqual(["", false]);
  await act(async () => root.unmount());
});
