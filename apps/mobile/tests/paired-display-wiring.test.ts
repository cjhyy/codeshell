import { phoneTranslate, type PhoneTranslate } from "../src/phone-messages";
// The real Mimi settings page and avatar over the real paired-display hook. React Native
// primitives come from the shared fixture; the computer is a scripted in-memory API and
// disk is an in-memory storage. Synthetic identities only.
import { afterEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom } from "../../../packages/web/src/test-utils/renderHook";
import { displayOwner, DisplayStore, HostAccessLost } from "../src/display-state";
import {
  PAIRED_DISPLAY_KEY,
  PairedDisplayStore,
  usePairedDisplayStore,
  type PairedStorage,
} from "../src/paired-display";
import "./react-native-fixture";

type Props = Record<string, any>;
mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("../src/phone-language", () => ({
  usePhoneLanguage: () => ({
    language: "zh",
    t: ((key, args) => phoneTranslate("zh", key, args)) satisfies PhoneTranslate,
  }),
}));
// The bundled portraits are images; tests only need to tell them apart.
for (const name of ["mimi", "shiro", "maki"])
  mock.module("../assets/mimi-avatars/" + name + ".png", () => ({ default: name + ".png" }));
const { MimiSettings } = await import("../src/MimiSettings");
const { MimiAvatar } = await import("../src/MimiAvatar");

const sha256 = async (text: string) => createHash("sha256").update(text).digest("hex");
const A = displayOwner("http://192.0.2.20:4000", "direct", "env-a", "auth-a")!;
const B = displayOwner("http://192.0.2.20:4000", "direct", "env-a", "auth-b")!;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function memoryDisk() {
  const data = new Map<string, string>();
  const storage: PairedStorage = {
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => void data.set(key, value),
    removeItem: async (key) => void data.delete(key),
  };
  return { storage, text: () => data.get(PAIRED_DISPLAY_KEY) };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => ((resolve = ok), (reject = fail)));
  return { promise, resolve, reject };
}
const character = (value?: string) => ({
  fields: [
    {
      group: "外观",
      id: "presence.visible",
      label: "在桌面显示 Mimi",
      kind: "toggle",
      value: true,
    },
    ...(value
      ? [
          {
            group: "外观",
            id: "presence.appearance",
            label: "桌面角色",
            kind: "choice",
            value,
            options: [
              { label: "Mimi", value: "mimi-sprite" },
              { label: "Shiro", value: "shiro-sprite" },
              { label: "Maki", value: "maki-sprite" },
            ],
          },
        ]
      : []),
  ],
});

function walk(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(walk)];
}
function textOf(node: any): string {
  // React assigns a lone string child through textContent rather than a text node.
  return `${node.nodeValue ?? (node.childNodes?.length ? "" : (node.textContent ?? ""))}${Array.from(
    node.childNodes ?? [],
  )
    .map(textOf)
    .join("")}`;
}
function reactProps(node: any): Props {
  return node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!] ?? {};
}

const roots: Root[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
});

async function mount(store: PairedDisplayStore, initial: string | undefined) {
  ensureMiniDom();
  const reads: Array<ReturnType<typeof deferred<unknown>>> = [];
  const puts: Array<{ body: unknown; reply: ReturnType<typeof deferred<unknown>> }> = [];
  const state = { owner: initial, settings: false, online: true };
  // Like RemoteScreen: every authorized connection gets a fresh API and DisplayStore.
  const apis = new Map<string, unknown>();
  let connection = 0;
  const apiFor = (owner: string | undefined) => {
    const key = JSON.stringify([owner ?? null, state.online ? connection : "offline"]);
    if (!apis.has(key))
      apis.set(key, {
        display: new DisplayStore(owner),
        onAccessLost: () => () => {},
        read() {
          const reply = deferred<unknown>();
          reads.push(reply);
          return reply.promise;
        },
        put(_path: string, body: unknown) {
          const reply = deferred<unknown>();
          puts.push({ body, reply });
          return reply.promise;
        },
      });
    return apis.get(key);
  };
  let paired!: ReturnType<typeof usePairedDisplayStore>;
  // RemoteScreen's order: the identity is confirmed by a layout effect after the render
  // that authorized it, so the first online render still has no bound identity.
  function Screen() {
    const shown = state.online ? state.owner : undefined;
    const [pairedOwner, setPairedOwner] = React.useState<string>();
    React.useLayoutEffect(() => setPairedOwner(shown), [shown]);
    paired = usePairedDisplayStore(store, pairedOwner);
    const app = { status: state.online ? "online" : "offline", runtimeModels: [] };
    return React.createElement(
      "div",
      null,
      React.createElement(MimiAvatar, {
        appearance: paired.appearanceReady ? paired.appearance : null,
      }),
      state.settings &&
        React.createElement(MimiSettings as any, {
          key: state.owner,
          api: apiFor(state.owner),
          app,
          identityReady: pairedOwner === shown,
          beginAppearanceRead: paired.beginAppearanceRead,
          beginAppearanceWrite: paired.beginAppearanceWrite,
          onClose: () => {},
        }),
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container as never);
  roots.push(root);
  const draw = (next: Partial<typeof state> = {}) =>
    act(async () => {
      if (next.online && !state.online) connection++;
      Object.assign(state, next);
      root.render(React.createElement(Screen));
      await tick();
    });
  await draw();
  const nodes = () => walk(container);
  const button = (label: string) => {
    const found = nodes().find(
      (node: any) => node.tagName?.toLowerCase() === "button" && textOf(node) === label,
    );
    if (!found) throw new Error("No button " + label + " in " + textOf(container));
    return found;
  };
  const press = (label: string) =>
    act(async () => {
      reactProps(button(label)).onClick?.();
      await tick();
    });
  const portrait = () => {
    const img = nodes().find((node: any) => node.tagName?.toLowerCase() === "img");
    return img ? (reactProps(img).src as string).match(/(mimi|shiro|maki)\.png/)?.[1] : "blank";
  };
  const settle = (reply: ReturnType<typeof deferred<unknown>>, value: unknown) =>
    act(async () => {
      reply.resolve(value);
      await tick();
    });
  const fail = (reply: ReturnType<typeof deferred<unknown>>, message: string) =>
    act(async () => {
      reply.reject(new Error(message));
      await tick();
    });
  return {
    draw,
    reads,
    puts,
    press,
    button,
    portrait,
    settle,
    fail,
    text: () => textOf(container),
    loading: () =>
      nodes().some((node: any) => reactProps(node)["aria-label"] === "正在读取 Mimi 设置"),
    paired: () => paired,
  };
}

test("the avatar stays blank until this identity's character is known, then never flashes", async () => {
  const disk = memoryDisk();
  const seed = new PairedDisplayStore(disk.storage, sha256);
  await seed.restore(A);
  seed.confirmAppearance(A, "shiro-sprite");
  await seed.flush();

  const view = await mount(new PairedDisplayStore(disk.storage, sha256), undefined);
  expect(view.portrait()).toBe("blank"); // Not yet authorized: no default portrait.
  await view.draw({ owner: A });
  expect(view.portrait()).toBe("shiro");
  await view.draw({ owner: B }); // Another pairing: its own (empty) record, the default.
  expect(view.portrait()).toBe("mimi");
  await view.draw({ owner: A });
  expect(view.portrait()).toBe("shiro");
});

test("settings: a read without the character row changes nothing, a saved character shows at once", async () => {
  const disk = memoryDisk();
  const seed = new PairedDisplayStore(disk.storage, sha256);
  await seed.restore(A);
  seed.confirmAppearance(A, "shiro-sprite");
  await seed.flush();
  const store = new PairedDisplayStore(disk.storage, sha256);
  const view = await mount(store, A);
  // A Mimi page read already in flight (begun before the save).
  const workbench = view.paired().beginAppearanceRead();

  await view.draw({ settings: true });
  expect(view.loading()).toBe(true);
  await view.settle(view.reads[0], character());
  expect(view.portrait()).toBe("shiro"); // No presence.appearance row: unchanged.

  // Reopening shows the last verified view at once, read-only until the computer answers.
  await view.draw({ settings: false });
  await view.draw({ settings: true });
  expect(view.loading()).toBe(false);
  await view.press("外观");
  expect(view.text()).toContain("在桌面显示 Mimi");
  await view.settle(view.reads[1], character("shiro-sprite"));
  await view.press("桌面角色Shiro");
  await view.draw({ settings: false });
  await view.draw({ settings: true }); // Cached again: shown, but nothing can be saved yet.
  await view.press("外观");
  expect(reactProps(view.button("桌面角色Shiro")).disabled).toBe(true);
  await view.settle(view.reads[2], character("shiro-sprite"));
  expect(reactProps(view.button("桌面角色Shiro")).disabled).toBe(false);
  await view.press("桌面角色Shiro");

  // A failed save records nothing.
  await view.press("Maki");
  expect(view.puts.length).toBe(1);
  await act(async () => {
    view.puts[0].reply.reject(new Error("保存失败"));
    await tick();
  });
  expect(view.portrait()).toBe("shiro");
  await store.flush();
  expect(disk.text()).not.toContain("maki");

  // A confirmed save shows everywhere at once and is remembered; the older read cannot undo it.
  await view.press("Maki");
  expect(view.puts[1].body).toMatchObject({ id: "presence.appearance", value: "maki-sprite" });
  await view.settle(view.puts[1].reply, character("maki-sprite"));
  expect(view.portrait()).toBe("maki");
  await act(async () => workbench("shiro-sprite"));
  expect(view.portrait()).toBe("maki");
  await store.flush();
  const cold = new PairedDisplayStore(disk.storage, sha256);
  await cold.restore(A);
  expect(cold.get(A).appearance).toBe("maki-sprite");
});

test("settings: answers that arrive after the identity changed are dropped, including A → B → A", async () => {
  const disk = memoryDisk();
  const store = new PairedDisplayStore(disk.storage, sha256);
  const view = await mount(store, A);
  await view.draw({ settings: true });
  await view.settle(view.reads[0], character("shiro-sprite"));
  expect(view.portrait()).toBe("shiro");
  await view.press("外观");
  await view.press("桌面角色Shiro");
  await view.press("Maki");
  const late = view.puts[0].reply;

  await view.draw({ owner: B }); // Re-paired while the save was in flight.
  await view.draw({ owner: A });
  await view.settle(late, character("maki-sprite"));
  expect(view.portrait()).toBe("shiro");
  await view.draw({ owner: B });
  expect(view.portrait()).toBe("mimi");
  await store.flush();
  const cold = new PairedDisplayStore(disk.storage, sha256);
  await Promise.all([cold.restore(A), cold.restore(B)]);
  expect([cold.get(A).appearance, cold.get(B).appearance]).toEqual(["shiro-sprite", undefined]);
});

test("settings: lost access clears this connection's remembered view", async () => {
  const store = new PairedDisplayStore(memoryDisk().storage, sha256);
  const view = await mount(store, A);
  await view.draw({ settings: true });
  await view.settle(view.reads[0], character("shiro-sprite"));
  await view.draw({ settings: false });
  await view.draw({ settings: true });
  await act(async () => {
    view.reads[1].reject(new HostAccessLost("读取权限已失效"));
    await tick();
  });
  await view.draw({ settings: false });
  await view.draw({ settings: true });
  expect(view.loading()).toBe(true);
});

/** Shiro on disk and on the computer, the settings page open on its 外观 group. */
async function onAppearancePage() {
  const disk = memoryDisk();
  const seed = new PairedDisplayStore(disk.storage, sha256);
  await seed.restore(A);
  seed.confirmAppearance(A, "shiro-sprite");
  await seed.flush();
  const store = new PairedDisplayStore(disk.storage, sha256);
  const view = await mount(store, A);
  await view.draw({ settings: true });
  await view.settle(view.reads[0], character("shiro-sprite"));
  await view.press("外观");
  expect([view.portrait(), view.text().includes("桌面角色Shiro")]).toEqual(["shiro", true]);
  const flap = async () => {
    await view.draw({ online: false });
    await view.draw({ online: true });
  };
  /** Visible row, avatar, loading and what a brand-new store restores from the same disk. */
  const outcome = async () => {
    await store.flush();
    const cold = new PairedDisplayStore(disk.storage, sha256);
    await cold.restore(A);
    const row = view.text().match(/桌面角色(Mimi|Shiro|Maki)/)?.[1];
    return {
      gets: view.reads.length,
      puts: view.puts.length,
      loading: view.loading(),
      row,
      avatar: view.portrait(),
      disk: cold.get(A).appearance,
    };
  };
  return { view, store, flap, outcome };
}

test("reconnect: the same pairing's re-read reaches the row, every avatar and disk", async () => {
  const { view, flap, outcome } = await onAppearancePage();
  await flap();
  expect(view.reads.length).toBe(2); // Exactly one re-read for the reconnected pairing.
  await view.settle(view.reads[1], character("maki-sprite"));
  expect(await outcome()).toEqual({
    gets: 2,
    puts: 0,
    loading: false,
    row: "Maki",
    avatar: "maki",
    disk: "maki-sprite",
  });
});

test("reconnect twice: only the latest connection's answer counts", async () => {
  const { view, flap, outcome } = await onAppearancePage();
  await flap();
  await flap();
  expect(view.reads.length).toBe(3);
  await view.settle(view.reads[2], character("maki-sprite"));
  await view.settle(view.reads[1], character("mimi-sprite")); // The first reconnect, late.
  expect(await outcome()).toMatchObject({
    gets: 3,
    row: "Maki",
    avatar: "maki",
    disk: "maki-sprite",
  });
});

for (const result of ["succeeds", "fails"] as const)
  test(`a save that ${result} only after a reconnect re-reads once instead of loading forever`, async () => {
    const { view, flap, outcome } = await onAppearancePage();
    await view.press("桌面角色Shiro");
    await view.press("Maki");
    await flap();
    // While the write is unresolved nothing stale is offered and no second write is sent.
    expect([view.reads.length, view.puts.length, view.loading()]).toEqual([1, 1, true]);
    if (result === "succeeds") await view.settle(view.puts[0].reply, character("maki-sprite"));
    else await view.fail(view.puts[0].reply, "旧连接已断开");
    expect(view.reads.length).toBe(2);
    // The computer has meanwhile chosen Mimi: the re-read, not the old write, is the fact.
    await view.settle(view.reads[1], character("mimi-sprite"));
    expect(await outcome()).toEqual({
      gets: 2,
      puts: 1,
      loading: false,
      row: "Mimi",
      avatar: "mimi",
      disk: "mimi-sprite",
    });
  });

test("a save that settles while offline is followed by one read when back online", async () => {
  const { view, outcome } = await onAppearancePage();
  await view.press("桌面角色Shiro");
  await view.press("Maki");
  await view.draw({ online: false });
  await view.settle(view.puts[0].reply, character("maki-sprite"));
  expect(view.reads.length).toBe(1); // Nothing is read while offline.
  await view.draw({ online: true });
  expect(view.reads.length).toBe(2);
  await view.settle(view.reads[1], character("maki-sprite"));
  expect(await outcome()).toEqual({
    gets: 2,
    puts: 1,
    loading: false,
    row: "Maki",
    avatar: "maki",
    disk: "maki-sprite",
  });
});

test("a failed re-read stops loading, shows retry, and retrying recovers", async () => {
  const { view, flap, outcome } = await onAppearancePage();
  await flap();
  await view.fail(view.reads[1], "本次重新读取失败");
  expect([view.loading(), view.text().includes("重试")]).toEqual([false, true]);
  await view.press("重试");
  expect(view.reads.length).toBe(3);
  await view.settle(view.reads[2], character("maki-sprite"));
  expect(await outcome()).toEqual({
    gets: 3,
    puts: 0,
    loading: false,
    row: "Maki",
    avatar: "maki",
    disk: "maki-sprite",
  });
});

test("closing the page during an interrupted save sends no further request", async () => {
  const { view, flap, outcome } = await onAppearancePage();
  await view.press("桌面角色Shiro");
  await view.press("Maki");
  await flap();
  await view.draw({ settings: false });
  await view.settle(view.puts[0].reply, character("maki-sprite"));
  expect(await outcome()).toMatchObject({
    gets: 1,
    puts: 1,
    avatar: "shiro",
    disk: "shiro-sprite",
  });
});
