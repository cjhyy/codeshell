import { expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, renderHook } from "../src/test-utils/renderHook.js";
import { usePanelDock } from "./usePanelDock.js";
import { submitWorkbenchPanelPrompt } from "./Workbench.js";
import type { WorkbenchController } from "./workbench-types.js";

function fixture(patch: Partial<WorkbenchController> = {}) {
  const calls: string[] = [];
  const controller = {
    workspaceKey: "workspace-original",
    activeId: "session-original",
    panelSessionId: "session-original",
    connection: "open",
    chat: { run: "idle" },
    running: false,
    approvals: [],
    uncertain: false,
    uploading: false,
    uploadBusy: false,
    draft: "",
    files: [],
    hasUnsent: false,
    setDraft: (text: string) => calls.push(`draft:${text}`),
    send: () => {
      calls.push("send");
      return true;
    },
    ...patch,
  } as WorkbenchController;
  return { controller, calls };
}
const request = {
  workspaceKey: "workspace-original",
  sessionId: "session-original",
  prompt: "A confirmed panel task",
};

test("confirmed panel tasks set the synchronous draft store before sending", () => {
  const { controller, calls } = fixture();
  expect(submitWorkbenchPanelPrompt(controller, request)).toEqual({ accepted: true });
  expect(calls).toEqual(["draft:A confirmed panel task", "send"]);
});

test.each([
  ["other workspace", { workspaceKey: "workspace-later" }],
  ["other conversation", { activeId: "session-later" }],
  ["other panel conversation", { panelSessionId: "session-later" }],
  ["no canonical conversation", { panelSessionId: undefined }],
  ["offline", { connection: "closed" }],
  ["loading", { loading: true }],
  ["read only", { readOnly: true }],
  ["running", { running: true }],
  ["approval pending", { approvals: [{ id: "approval", sessionId: "session-original" }] }],
  ["delivery uncertain", { uncertain: true }],
  ["uploading", { uploadBusy: true }],
  ["draft text", { draft: "My existing draft" }],
  ["whitespace draft", { draft: " " }],
  ["attachments", { files: [{ id: "attachment" }] }],
] as const)("%s blocks panel submission without changing the composer", (_label, patch) => {
  const { controller, calls } = fixture(patch as Partial<WorkbenchController>);
  expect(() => submitWorkbenchPanelPrompt(controller, request)).toThrow();
  expect(calls).toEqual([]);
});

test.each(["room:cli-original", "desktop-new-original", ""])(
  "an unbound Panel cannot submit through UI bucket %s",
  (activeId) => {
    const { controller, calls } = fixture({ activeId, panelSessionId: undefined });
    expect(() =>
      submitWorkbenchPanelPrompt(controller, { ...request, sessionId: activeId }),
    ).toThrow();
    expect(calls).toEqual([]);
  },
);

test("drafts belonging to other conversations do not block an empty current composer", () => {
  const { controller, calls } = fixture({ hasUnsent: true });
  expect(submitWorkbenchPanelPrompt(controller, request)).toEqual({ accepted: true });
  expect(calls).toEqual(["draft:A confirmed panel task", "send"]);
});

test("a question that can be answered later does not block a confirmed panel task", () => {
  const { controller, calls } = fixture({
    approvals: [{ id: "optional", sessionId: "session-original", asynchronous: true }],
  });
  expect(submitWorkbenchPanelPrompt(controller, request)).toEqual({ accepted: true });
  expect(calls).toEqual(["draft:A confirmed panel task", "send"]);
});

test("a sender that declines its private guard clears only the newly inserted panel draft", () => {
  const { controller, calls } = fixture({ send: () => false });
  expect(() => submitWorkbenchPanelPrompt(controller, request)).toThrow("暂时无法接收任务");
  expect(calls).toEqual(["draft:A confirmed panel task", "draft:"]);
});

test("confirmed Panel source is forwarded as observation metadata to the current sender", () => {
  let options: unknown;
  const { controller } = fixture({
    send: (value) => {
      options = value;
      return true;
    },
  });
  submitWorkbenchPanelPrompt(controller, { ...request, modelTraceSource: "panel:design-studio" });
  expect(options).toEqual({ modelTraceSource: "panel:design-studio" });
});

test("expanding one docked Panel does not carry over to the next Panel", async () => {
  ensureMiniDom();
  const media = { matches: true, addEventListener() {}, removeEventListener() {} };
  const previous = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => media });
  let panel = "workspace:first";
  const view = await renderHook(() => usePanelDock(true, false, panel));
  try {
    expect(view.result.current.docked).toBe(true);
    await act(async () => view.result.current.toggle());
    expect(view.result.current.docked).toBe(false);
    panel = "workspace:second";
    await view.rerender();
    expect(view.result.current.docked).toBe(true);
    panel = "workspace:first";
    await view.rerender();
    expect(view.result.current.docked).toBe(true);
  } finally {
    await view.unmount();
    if (previous) Object.defineProperty(window, "matchMedia", previous);
    else delete (window as { matchMedia?: unknown }).matchMedia;
  }
});
