import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { I18nProvider } from "../i18n";
import { DialogProvider } from "../ui/DialogProvider";
import { loadThemePackId, saveThemePackId } from "../theme";
import { DEFAULT_PET_SPRITE, usePetSprite } from "../petSprite";
import { __setInstalledThemes } from "../installedThemes";
import { AppearanceSection } from "./AppearanceSection";

function wrap(node: React.ReactNode): React.ReactElement {
  return (
    <I18nProvider>
      <DialogProvider>{node}</DialogProvider>
    </I18nProvider>
  );
}

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function findByAttr(node: unknown, attr: string): any[] {
  const current = node as { getAttribute?: (n: string) => string | null; childNodes?: unknown[] };
  const self = typeof current.getAttribute === "function" && current.getAttribute(attr) !== null;
  return [
    ...(self ? [current] : []),
    ...(current.childNodes ?? []).flatMap((child) => findByAttr(child, attr)),
  ];
}

function findElements(node: unknown, tagName: string): any[] {
  const current = node as { tagName?: string; childNodes?: unknown[] };
  return [
    ...(current.tagName === tagName ? [current] : []),
    ...(current.childNodes ?? []).flatMap((child) => findElements(child, tagName)),
  ];
}

function installLocalStorage(): void {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
    } satisfies Storage,
  });
}

let root: Root | null = null;

beforeEach(() => {
  ensureMiniDom();
  installLocalStorage();
  __setInstalledThemes([]);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
  }
  root = null;
});

describe("AppearanceSection theme packs", () => {
  test("restores a saved custom pet when installed themes finish loading after mount", async () => {
    saveThemePackId("custom");
    const hook = await renderHook(() => usePetSprite());
    try {
      expect(hook.result.current).toBe(DEFAULT_PET_SPRITE);
      const idle = "cstheme://custom/idle.png";
      await act(async () => {
        __setInstalledThemes([
          {
            id: "custom",
            name: "Custom",
            source: "installed",
            swatch: "120 50% 40%",
            colors: { light: {}, dark: {} },
            pet: { idle },
          },
        ]);
      });
      expect(hook.result.current).toBe(idle);
      await act(async () => __setInstalledThemes([]));
      expect(hook.result.current).toBe(DEFAULT_PET_SPRITE);
    } finally {
      await hook.unmount();
      __setInstalledThemes([]);
    }
  });

  test("renders a card per built-in pack and selecting one persists + applies it", async () => {
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(wrap(<AppearanceSection />));
      await flushMicrotasks();
    });

    const packCards = findByAttr(container, "data-theme-pack");
    const ids = packCards.map((card) => card.getAttribute("data-theme-pack"));
    expect(ids).toEqual([
      "default",
      "ocean",
      "forest",
      "grape",
      "maki",
      "miku",
      "muse",
      "onodera",
      "misaka",
    ]);
    expect(findByAttr(container, "data-theme-preview")).toHaveLength(ids.length);

    // The bundled artwork theme is available without an installed-theme cache.
    const makiCard = packCards.find((card) => card.getAttribute("data-theme-pack") === "maki");
    const makiButton = findElements(makiCard, "BUTTON")[0];
    await act(async () => {
      reactPropsOf(makiButton).onClick();
      await flushMicrotasks();
    });

    // Persisted to localStorage and reflected in the managed override style.
    expect(loadThemePackId()).toBe("maki");
    expect(document.getElementById("cs-theme-pack")?.textContent).toContain(
      "--cs-primary: 349 72% 43%;",
    );
  });

  test("shows installed packs after the builtins with an uninstall control", async () => {
    __setInstalledThemes([
      {
        id: "acme-neon",
        name: "Acme Neon",
        swatch: "310 80% 50%",
        colors: { light: { "--cs-primary": "310 80% 50%" }, dark: {} },
        pet: { idle: "cstheme://acme-neon/.cs-theme-assets/pet-idle.png" },
        surfaces: {
          chat: {
            light: "cstheme://acme-neon/.cs-theme-assets/surface-chat-light.png",
            dark: "cstheme://acme-neon/.cs-theme-assets/surface-chat-dark.png",
            fit: "contain",
            position: "right",
            opacity: 0.3,
          },
        },
        frame: { width: 2, light: "310 80% 50%" },
        source: "installed",
      },
    ]);
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(wrap(<AppearanceSection />));
      await flushMicrotasks();
    });

    const ids = findByAttr(container, "data-theme-pack").map((c) =>
      c.getAttribute("data-theme-pack"),
    );
    expect(ids).toEqual([
      "default",
      "ocean",
      "forest",
      "grape",
      "maki",
      "miku",
      "muse",
      "onodera",
      "misaka",
      "acme-neon",
    ]);
    // Only the installed pack exposes an uninstall control.
    const uninstall = findByAttr(container, "data-theme-uninstall");
    expect(uninstall.map((b) => b.getAttribute("data-theme-uninstall"))).toEqual(["acme-neon"]);
    const preview = findByAttr(container, "data-theme-preview").find(
      (node) => node.getAttribute("data-theme-preview") === "acme-neon",
    );
    expect(findElements(preview, "IMG").map((node) => reactPropsOf(node).src)).toEqual([
      "cstheme://acme-neon/.cs-theme-assets/surface-chat-light.png",
      "cstheme://acme-neon/.cs-theme-assets/surface-chat-dark.png",
    ]);
  });
});
