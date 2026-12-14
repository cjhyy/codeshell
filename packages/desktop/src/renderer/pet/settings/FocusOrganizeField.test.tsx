import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../../test-utils/renderHook";
import type { ModelOption } from "../../chat/ModelPill";

// Radix layout effects bind at import time: install the DOM before the field loads.
ensureMiniDom();
const { createRoot } = await import("react-dom/client");
const { FocusOrganizeField } = await import("./FocusOrganizeField");

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

/** Closed Radix menus live outside the mini-DOM; inspect the selector contract. */
function selectPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactFiber$"));
  let fiber = key ? current[key] : undefined;
  while (fiber) {
    if (fiber.type?.name === "SimpleSelect") return fiber.memoizedProps;
    fiber = fiber.return;
  }
  throw new Error("Expected a rendered SimpleSelect");
}

function find(node: any, attribute: string, value?: string): any[] {
  const own = node.getAttribute?.(attribute);
  return [
    ...(own !== null && own !== undefined && (value === undefined || own === value) ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child: any) => find(child, attribute, value)),
  ];
}

/** React writes a lone string child as `textContent`, without a text node. */
function text(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  const children = node.childNodes ?? [];
  return children.length > 0 ? children.map(text).join("") : (node.textContent ?? "");
}

/** The texts a control's `aria-describedby` names, in order. */
function descriptions(container: any, control: any): string[] {
  const ids = String(control.getAttribute("aria-describedby") ?? "").split(" ");
  return ids.filter(Boolean).map((id) => {
    const [described] = find(container, "id", id);
    return described ? text(described) : `<no #${id}>`;
  });
}

const MODELS: ModelOption[] = [
  { key: "main", label: "GPT-4o", provider: "OpenAI" },
  { key: "claude-code/sonnet", label: "Claude Code · Sonnet", provider: "Claude Code" },
  // App's own marker for a key it cannot resolve: not one to offer here.
  { key: "ghost", label: "ghost（当前不可用）", provider: "" },
];

/** `pet.focus.organize` in the user settings, written the way main merges a patch. */
function settingsFake(initial: Record<string, unknown> = {}) {
  let organize: Record<string, unknown> = { ...initial };
  const writes: Array<Record<string, unknown>> = [];
  let listener: (() => void) | undefined;
  let failure: string | undefined;
  return {
    writes,
    api: {
      read: async () => ({ pet: { focus: { organize: { ...organize } } } }),
      write: async (patch: Record<string, any>) => {
        const change = patch.pet.focus.organize as Record<string, unknown>;
        writes.push(change);
        if (failure) throw new Error(failure);
        for (const [key, value] of Object.entries(change))
          if (value === null) delete organize[key];
          else organize[key] = value;
      },
      onChanged: (next: () => void) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    },
    stored: () => organize,
    /** Another writer (the rule list, the phone) changed the settings. */
    changeElsewhere: async (next: Record<string, unknown>) => {
      organize = next;
      await act(async () => {
        listener?.();
        for (let index = 0; index < 4; index += 1) await flushMicrotasks();
      });
    },
    failWith: (message: string | undefined) => {
      failure = message;
    },
  };
}

describe("Mimi settings › 记忆 › Focus 与日报", () => {
  let root: Root | null = null;
  afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
  });

  async function mount(fake: ReturnType<typeof settingsFake>, models = MODELS) {
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root!.render(<FocusOrganizeField api={fake.api} modelOptions={models} />);
      for (let index = 0; index < 4; index += 1) await flushMicrotasks();
    });
    const parts = () => ({
      toggle: find(container, "role", "switch")[0],
      time: find(container, "data-focus-organize-time")[0],
      model: selectPropsOf(find(container, "data-focus-organize-model")[0]),
    });
    return { container, parts };
  }

  async function settle(run: () => void) {
    await act(async () => {
      run();
      for (let index = 0; index < 4; index += 1) await flushMicrotasks();
    });
  }

  test("off by default at 22:30, following Mimi; the time can be set before switching on", async () => {
    const fake = settingsFake();
    const { container, parts } = await mount(fake);
    expect(text(container)).toContain("Focus 与日报");
    expect(text(container)).toContain("每天自动整理");
    expect(parts().toggle.getAttribute("aria-checked")).toBe("false");
    expect(reactPropsOf(parts().time).value).toBe("22:30");
    expect(reactPropsOf(parts().time).disabled).toBeFalsy();
    expect(parts().model.value).toBe("");
    expect(parts().model.options).toEqual([
      { value: "", label: "跟随 Mimi" },
      { value: "main", label: "OpenAI · GPT-4o" },
      { value: "claude-code/sonnet", label: "Claude Code · Sonnet" },
    ]);
    expect(fake.writes).toEqual([]);
  });

  test("the switch writes only itself; a whole time is saved, a half-typed one never", async () => {
    const fake = settingsFake({ modelKey: "main" });
    const { container, parts } = await mount(fake);
    await settle(() =>
      reactPropsOf(parts().toggle).onClick({ defaultPrevented: false, preventDefault() {} }),
    );
    expect(fake.writes).toEqual([{ enabled: true }]);
    expect(parts().toggle.getAttribute("aria-checked")).toBe("true");

    await settle(() => reactPropsOf(parts().time).onChange({ target: { value: "07:1" } }));
    expect(parts().time.getAttribute("aria-invalid")).toBe("true");
    expect(text(find(container, "role", "alert")[0])).toContain("时间没填完整");
    await settle(() => reactPropsOf(parts().time).onBlur());
    expect(fake.writes).toEqual([{ enabled: true }]);

    await settle(() => reactPropsOf(parts().time).onChange({ target: { value: "07:15" } }));
    await settle(() => reactPropsOf(parts().time).onBlur());
    expect(fake.writes).toEqual([{ enabled: true }, { time: "07:15" }]);
    // The model the owner chose is untouched by either write.
    expect(fake.stored()).toEqual({ enabled: true, time: "07:15", modelKey: "main" });
  });

  test("a chosen model, and back to following Mimi", async () => {
    const fake = settingsFake();
    const { parts } = await mount(fake);
    await settle(() => parts().model.onChange("claude-code/sonnet"));
    expect(parts().model.value).toBe("claude-code/sonnet");
    await settle(() => parts().model.onChange(""));
    expect(fake.writes).toEqual([{ modelKey: "claude-code/sonnet" }, { modelKey: null }]);
    expect(fake.stored()).toEqual({});
    expect(parts().model.value).toBe("");
  });

  test("a chosen model that is gone stays shown, marked unavailable, never silently replaced", async () => {
    const fake = settingsFake({ modelKey: "removed" });
    const { container, parts } = await mount(fake);
    expect(parts().model.value).toBe("removed");
    expect(parts().model.options.at(-1)).toEqual({
      value: "removed",
      label: "removed（当前不可用）",
      disabled: true,
    });
    expect(text(find(container, "data-focus-organize-missing")[0])).toContain("整理和周报会失败");
    expect(fake.writes).toEqual([]);
  });

  test("a malformed key remains unavailable until the owner clears it", async () => {
    const fake = settingsFake({ modelKey: "claude-code/sonnet ", time: "19:15" });
    const { container, parts } = await mount(fake);
    const item = parts().model.options.find(({ value }) => value === parts().model.value);
    expect(item?.disabled).toBe(true);
    expect(text(find(container, "data-focus-organize-missing")[0])).toContain("整理和周报会失败");
    await settle(() => parts().model.onChange(""));
    expect(fake.writes).toEqual([{ modelKey: null }]);
    expect(fake.stored()).toEqual({ time: "19:15" });
    expect(parts().model.value).toBe("");
  });

  test("a failed write puts the switch back and says why", async () => {
    const fake = settingsFake();
    fake.failWith("settings locked");
    const { container, parts } = await mount(fake);
    await settle(() =>
      reactPropsOf(parts().toggle).onClick({ defaultPrevented: false, preventDefault() {} }),
    );
    expect(fake.writes).toEqual([{ enabled: true }]);
    expect(parts().toggle.getAttribute("aria-checked")).toBe("false");
    expect(text(container)).toContain("没有保存：settings locked");
  });

  test("a time that was not saved goes back to the stored one and says why", async () => {
    const fake = settingsFake({ enabled: true, time: "06:00" });
    const { container, parts } = await mount(fake);
    fake.failWith("settings locked");
    await settle(() => reactPropsOf(parts().time).onChange({ target: { value: "07:15" } }));
    await settle(() => reactPropsOf(parts().time).onBlur());
    await settle(() => {});
    expect(fake.writes).toEqual([{ time: "07:15" }]);
    expect(reactPropsOf(parts().time).value).toBe("06:00");
    expect(text(container)).toContain("没有保存：settings locked");
    // Nothing writes the time the field no longer shows: not on blur, not on leaving.
    fake.failWith(undefined);
    await settle(() => reactPropsOf(parts().time).onBlur());
    await act(async () => root?.unmount());
    root = null;
    expect(fake.writes).toEqual([{ time: "07:15" }]);
    expect(fake.stored()).toEqual({ enabled: true, time: "06:00" });
  });

  test("a read still in flight does not undo a switch or model just changed", async () => {
    const fake = settingsFake();
    const { parts } = await mount(fake);
    // A change elsewhere starts a read that answers late, with what was stored before the clicks.
    let answer: (() => void) | undefined;
    const read = fake.api.read;
    fake.api.read = async () => {
      const before = await read();
      await new Promise<void>((resolve) => (answer = resolve));
      return before;
    };
    await fake.changeElsewhere({});
    expect(answer).toBeDefined();
    await settle(() =>
      reactPropsOf(parts().toggle).onClick({ defaultPrevented: false, preventDefault() {} }),
    );
    await settle(() => parts().model.onChange("claude-code/sonnet"));
    expect(fake.writes).toEqual([{ enabled: true }, { modelKey: "claude-code/sonnet" }]);
    await settle(() => answer!());
    expect(parts().toggle.getAttribute("aria-checked")).toBe("true");
    expect(parts().model.value).toBe("claude-code/sonnet");
  });

  test("a change made elsewhere shows at once; a time being typed is kept", async () => {
    const fake = settingsFake();
    const { parts } = await mount(fake);
    // Switched on from the rule list.
    await fake.changeElsewhere({ enabled: true, time: "06:00" });
    expect(parts().toggle.getAttribute("aria-checked")).toBe("true");
    expect(reactPropsOf(parts().time).value).toBe("06:00");

    await settle(() => reactPropsOf(parts().time).onChange({ target: { value: "05:4" } }));
    await fake.changeElsewhere({ enabled: false, time: "06:00" });
    expect(parts().toggle.getAttribute("aria-checked")).toBe("false");
    expect(reactPropsOf(parts().time).value).toBe("05:4");
    // Switched off meanwhile, the half-typed time can still be finished: never stuck.
    expect(reactPropsOf(parts().time).disabled).toBeFalsy();
    await settle(() => reactPropsOf(parts().time).onChange({ target: { value: "05:45" } }));
    await settle(() => reactPropsOf(parts().time).onBlur());
    expect(fake.writes).toEqual([{ time: "05:45" }]);
    expect(fake.stored()).toEqual({ enabled: false, time: "05:45" });
  });

  test("each control names the text that explains it, the time's error included", async () => {
    const fake = settingsFake({ modelKey: "removed" });
    const { container, parts } = await mount(fake);
    const daily =
      "每天这个时间整理一次，会调用下面的模型。电脑睡着或没开错过了，下次打开时补一次。默认关闭。";
    expect(descriptions(container, parts().toggle)).toEqual([daily]);
    expect(descriptions(container, parts().time)).toEqual([daily]);
    await settle(() => reactPropsOf(parts().time).onChange({ target: { value: "07:1" } }));
    expect(descriptions(container, parts().time)).toEqual([
      daily,
      "时间没填完整，改好之前不会保存。",
    ]);
    const model = find(container, "data-focus-organize-model")[0];
    expect(descriptions(container, model)).toEqual([
      "手动整理、每天自动整理和周报都用它。选的模型用不了时会直接失败，不会换用其他模型。",
      "这个模型现在用不了，整理和周报会失败。请换一个，或改回跟随 Mimi。",
    ]);
  });

  test("unreadable settings say so and can be read again", async () => {
    const fake = settingsFake({ enabled: true });
    let fail = true;
    const read = fake.api.read;
    fake.api.read = async () => {
      if (fail) throw new Error("settings.json is not valid JSON");
      return read();
    };
    const { container } = await mount(fake);
    expect(text(container)).toContain("Focus 设置读取失败：settings.json is not valid JSON");
    fail = false;
    const [retry] = find(find(container, "role", "alert")[0], "type", "button");
    await settle(() => reactPropsOf(retry).onClick());
    expect(find(container, "role", "switch")[0].getAttribute("aria-checked")).toBe("true");
  });
});
