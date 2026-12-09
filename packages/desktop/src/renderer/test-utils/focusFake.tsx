/**
 * Tests of the Focus views only: a fake `window.codeshell.taskInbox` with the
 * four Focus calls (five with the week report's), a mount under the real
 * ToastProvider (its toasts render inside the container), and lookups in the
 * mini DOM. The app never imports it.
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  FocusEditInput,
  FocusEditReply,
  FocusItemSummary,
  FocusOrganizeStatus,
  FocusOverview,
  FocusViewQuery,
} from "../../shared/focus-log";
import type { FocusWeekRequest, FocusWeekStatus } from "../../shared/focus-week";
import { ToastProvider } from "../ui/ToastProvider";
import { ensureMiniDom, flushMicrotasks, waitForRender } from "./renderHook";

export function reactPropsOf(node: unknown): Record<string, any> {
  const current = (node ?? {}) as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

/** The first element whose prop is set (and equals `value` when given). */
export function findByProp(node: unknown, prop: string, value?: string): any {
  const found = reactPropsOf(node)[prop];
  if (found !== undefined && (value === undefined || String(found) === value)) return node;
  for (const child of (node as { childNodes?: unknown[] }).childNodes ?? []) {
    const hit = findByProp(child, prop, value);
    if (hit) return hit;
  }
  return undefined;
}

export function findAllByProp(node: unknown, prop: string): any[] {
  const own = reactPropsOf(node)[prop] !== undefined ? [node] : [];
  const children = (node as { childNodes?: unknown[] }).childNodes ?? [];
  return [...own, ...children.flatMap((child) => findAllByProp(child, prop))];
}

export function textOf(node: unknown): string {
  const current = node as { data?: string; textContent?: string; childNodes?: unknown[] };
  if (current.data !== undefined) return current.data;
  const children = (current.childNodes ?? []).map(textOf).join("");
  return children || current.textContent || "";
}

export function focusItem(
  id: string,
  title: string,
  extra: Partial<FocusItemSummary> = {},
): FocusItemSummary {
  return {
    id,
    title,
    note: "",
    closed: false,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    lastAt: 1,
    sessions: 0,
    ...extra,
  };
}

export function focusOverview(
  extra: Omit<Partial<FocusOverview>, "status"> & {
    status?: Partial<FocusOverview["status"]>;
  } = {},
): FocusOverview {
  return {
    items: [],
    other: { lastAt: 0, sessions: 0 },
    ignored: [],
    ...extra,
    status: { left: 0, skipped: 0, bytes: 0, full: false, ...extra.status },
  };
}

export interface FocusFake {
  reads: FocusViewQuery[];
  organizes: Array<"start" | "status">;
  edits: FocusEditInput[];
  read: (query: FocusViewQuery) => Promise<unknown>;
  organize: (action: "start" | "status") => Promise<FocusOrganizeStatus>;
  edit: (input: FocusEditInput) => Promise<FocusEditReply>;
  /** Only with `{ week: true }`. */
  weeks: FocusWeekRequest[];
  week: (request: FocusWeekRequest) => Promise<FocusWeekStatus>;
  /** Main's change notice, inside act. */
  changed(): Promise<void>;
}

/**
 * Replaces `window.codeshell` with the Focus calls plus `extra`; `restore`
 * puts it back. `week` adds the week report's call; without it 日报 shows no
 * week section and reads nothing for one.
 */
export function installFocusFake(
  extra: Record<string, unknown> = {},
  options: { week?: boolean } = {},
) {
  ensureMiniDom();
  const testWindow = window as unknown as Record<string, any>;
  const original = testWindow.codeshell;
  const listeners = new Set<() => void>();
  const fake: FocusFake = {
    reads: [],
    organizes: [],
    edits: [],
    read: async () => focusOverview(),
    organize: async () => ({ state: "idle" }),
    edit: async () => ({ status: "saved" }),
    weeks: [],
    week: async () => ({ state: "idle" }),
    changed: () =>
      act(async () => {
        for (const listener of [...listeners]) listener();
        await flushMicrotasks();
      }),
  };
  testWindow.codeshell = {
    ...extra,
    taskInbox: {
      focusRead: (query: FocusViewQuery) => {
        fake.reads.push(query);
        return fake.read(query);
      },
      focusOrganize: (action: "start" | "status") => {
        fake.organizes.push(action);
        return fake.organize(action);
      },
      focusEdit: (input: FocusEditInput) => {
        fake.edits.push(input);
        return fake.edit(input);
      },
      onFocusChanged: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ...(options.week
        ? {
            focusWeek: (request: FocusWeekRequest) => {
              fake.weeks.push(request);
              return fake.week(request);
            },
          }
        : {}),
    },
  };
  const restore = () => {
    if (original === undefined) delete testWindow.codeshell;
    else testWindow.codeshell = original;
  };
  return { fake, restore };
}

export async function mountWithToasts(element: React.ReactElement) {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const render = (next: React.ReactElement) =>
    act(async () => {
      root.render(<ToastProvider>{next}</ToastProvider>);
      await flushMicrotasks();
    });
  await render(element);
  const find = (prop: string, value?: string) => {
    const node = findByProp(container, prop, value);
    if (!node) throw new Error(`No element with ${prop}${value === undefined ? "" : `=${value}`}`);
    return node;
  };
  return {
    container,
    render,
    text: () => textOf(container),
    has: (prop: string, value?: string) => findByProp(container, prop, value) !== undefined,
    props: (prop: string, value?: string) => reactPropsOf(find(prop, value)),
    click: (prop: string, value?: string) =>
      act(async () => {
        reactPropsOf(find(prop, value)).onClick();
        await flushMicrotasks();
      }),
    type: (prop: string, text: string, value?: string) =>
      act(async () => {
        reactPropsOf(find(prop, value)).onChange({ target: { value: text } });
        await flushMicrotasks();
      }),
    waitFor: (label: string, ready: () => boolean) => waitForRender(label, ready),
    waitForText: (text: string) =>
      waitForRender(`the text "${text}"`, () => textOf(container).includes(text)),
    unmount: () => act(async () => root.unmount()),
  };
}
