import { describe, expect, test } from "bun:test";
import {
  browserTabResponse,
  modelFacingResponse,
  sparseWebArea,
  WINDOW_STATE_TIMEOUT_MS,
  withGeometry,
  withReadBudget,
} from "./web-perception";

const state = (args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id: 3,
  method: "tools/call",
  params: { name: "get_window_state", arguments: { pid: 1, window_id: 2, ...args } },
});
const result = (elements: unknown[], isError = false) => ({
  isError,
  structuredContent: { elements },
});
const web = (children: number) => [
  { element_index: 0, role: "AXWindow" },
  { element_index: 1, parent_index: 0, role: "AXWebArea" },
  ...Array.from({ length: children }, (_, i) => ({
    element_index: 2 + i,
    parent_index: i === 0 ? 1 : 2,
    role: "AXButton",
  })),
];

describe("web perception", () => {
  test("a window-state read without a budget gets the default one", () => {
    expect((withReadBudget(state()) as any).params.arguments).toEqual({
      pid: 1,
      window_id: 2,
      timeout_ms: WINDOW_STATE_TIMEOUT_MS,
    });
    expect(withReadBudget(state({ timeout_ms: 500 }))).toBeUndefined();
    expect(withReadBudget(state({ include_accessibility_tree: false }))).toBeUndefined();
    expect(
      withReadBudget({ ...state(), params: { name: "click", arguments: {} } }),
    ).toBeUndefined();
    expect(withReadBudget({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBeUndefined();
  });

  test("duplicate AX strips collapse while identical titles in distinct tabs stay selectable", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      role: "AXRadioButton",
      subrole: "AXTabButton",
      element_index: i,
      element_token: `s00000001:${i}`,
      title: i % 3 === 1 ? "NASA" : "Same title",
      frame: { x: (i % 3) * 50, y: 0, w: 50, h: 30 },
      selected: i % 3 === 1,
    }));
    const view = (elements: typeof rows, search: string) => {
      const result = browserTabResponse(
        { result: { structuredContent: { elements, snapshot_id: "s00000001" } } },
        search,
        true,
      );
      return (
        result.result as {
          structuredContent: { observed_tabs: number; tabs: { element_token: string }[] };
        }
      ).structuredContent;
    };
    expect(view(rows, "NASA")).toMatchObject({
      observed_tabs: 3,
      tabs: [{ element_token: "s00000001:1" }],
    });
    expect(view(rows, "same").tabs.map((t) => t.element_token)).toEqual([
      "s00000001:0",
      "s00000001:2",
    ]);
    expect(view(rows, "same")).toHaveProperty(
      "selection_hint",
      expect.stringContaining("element_token"),
    );
    expect(view(rows, "NASA")).not.toHaveProperty("selection_hint");
    expect(view(rows, "absent")).not.toHaveProperty("selection_hint");
    expect(view(rows.slice(0, 8), "").observed_tabs).toBe(3);
    rows[10]!.title = "different tab";
    expect(view(rows, "").observed_tabs).toBe(12);
  });

  test("only an empty web area is sparse", () => {
    expect(sparseWebArea(result(web(0)))).toBe(true);
    expect(sparseWebArea(result(web(2)))).toBe(true);
    // Grandchildren count: one direct child holding the rest of the page.
    expect(sparseWebArea(result(web(5)))).toBe(false);
    expect(
      sparseWebArea(result([...web(5), { element_index: 8, parent_index: 1, role: "AXWebArea" }])),
    ).toBe(false);
    expect(sparseWebArea({ structuredContent: { elements: web(1), truncated: true } })).toBe(false);
    expect(sparseWebArea(result([{ element_index: 0, role: "AXWindow" }]))).toBe(false);
    expect(sparseWebArea(result(web(0), true))).toBe(false);
    expect(sparseWebArea({ content: [] })).toBe(false);
    expect(sparseWebArea(undefined)).toBe(false);
  });
});

describe("element geometry for presentation", () => {
  const call = (name: string, args: Record<string, unknown>) => ({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name, arguments: args },
  });

  test("a default read and a batch's end-of-batch read also ask for elements", () => {
    expect(withGeometry(call("get_window_state", { pid: 1, window_id: 2 }))).toMatchObject({
      path: "window",
      request: { params: { arguments: { pid: 1, window_id: 2, tree_format: "both" } } },
    });
    expect(
      withGeometry(call("run_steps", { steps: [], observe: { include_screenshot: true } })),
    ).toMatchObject({
      path: "batch",
      request: {
        params: { arguments: { observe: { include_screenshot: true, tree_format: "both" } } },
      },
    });
  });

  test("a caller's own format, a full output, a pixels-only read or a batch without a read stay as they are", () => {
    for (const args of [
      { tree_format: "markdown" },
      { tree_format: "elements" },
      { full_output: true },
      { include_accessibility_tree: false },
    ])
      expect(withGeometry(call("get_window_state", args))).toBeUndefined();
    expect(withGeometry(call("run_steps", { steps: [] }))).toBeUndefined();
    expect(
      withGeometry(
        call("run_steps", { steps: [], observe: { include_accessibility_tree: false } }),
      ),
    ).toBeUndefined();
    expect(
      withGeometry(call("run_steps", { steps: [], observe: { tree_format: "elements" } })),
    ).toBeUndefined();
    expect(withGeometry(call("click", {}))).toBeUndefined();
  });

  const tree = '- [0] AXWindow "Doc"\n  - [1] AXButton (OK)';
  const windowResponse = {
    jsonrpc: "2.0",
    id: 7,
    result: {
      content: [{ type: "text", text: `header\n${tree}` }],
      structuredContent: {
        snapshot_id: "s00000001",
        tree_format: "both",
        tree_markdown: tree,
        elements: [{ element_index: 1 }],
        observations: [{ role: "AXStaticText", label: "Doc" }],
        observations_truncated: false,
      },
    },
  };

  test("the model gets neither the added elements nor a second copy of the tree; input is untouched", () => {
    const facing = modelFacingResponse(windowResponse, "window", true)!;
    expect(facing.result).toMatchObject({ structuredContent: { snapshot_id: "s00000001" } });
    const structured = (facing.result as { structuredContent: Record<string, unknown> })
      .structuredContent;
    expect(structured.tree_format).toBe("markdown");
    expect(structured).not.toHaveProperty("elements");
    expect(structured).not.toHaveProperty("observations");
    expect(structured).not.toHaveProperty("observations_truncated");
    expect(structured).not.toHaveProperty("tree_markdown");
    expect(windowResponse.result.structuredContent.elements).toHaveLength(1);
    // A caller that requested structured rows keeps them, including display-only rows.
    const explicit = modelFacingResponse(windowResponse, undefined, true)!;
    expect(explicit.result).toMatchObject({
      structuredContent: {
        tree_format: "both",
        observations: windowResponse.result.structuredContent.observations,
      },
    });
    // External CLIs keep the structured tree; they may read only that copy.
    const external = modelFacingResponse(windowResponse, "window", false)!;
    expect(
      (external.result as { structuredContent: Record<string, unknown> }).structuredContent,
    ).toHaveProperty("tree_markdown", tree);
    expect(external.result).not.toHaveProperty("structuredContent.observations");
  });

  test("a tree the text does not carry is kept, and a response needing no change is not rebuilt", () => {
    const other = {
      ...windowResponse,
      result: { ...windowResponse.result, content: [{ type: "text", text: "summary only" }] },
    };
    const facing = modelFacingResponse(other, "window", true)!;
    expect(
      (facing.result as { structuredContent: Record<string, unknown> }).structuredContent,
    ).toHaveProperty("tree_markdown", tree);
    const plain = {
      jsonrpc: "2.0",
      id: 1,
      result: { content: [], structuredContent: { ok: true } },
    };
    expect(modelFacingResponse(plain, undefined, true)).toBeUndefined();
  });

  test("a batch keeps its report and loses only the read's elements", () => {
    const batch = {
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [{ type: "text", text: "executed 1" }],
        structuredContent: {
          executed: 1,
          observation: {
            ok: true,
            state: { snapshot_id: "s00000002", elements: [{}], tree_diff: "~ x" },
          },
        },
      },
    };
    const facing = modelFacingResponse(batch, "batch", true)!;
    expect(facing.result).toMatchObject({
      structuredContent: {
        executed: 1,
        observation: { ok: true, state: { snapshot_id: "s00000002", tree_diff: "~ x" } },
      },
    });
    expect(
      (facing.result as { structuredContent: { observation: { state: Record<string, unknown> } } })
        .structuredContent.observation.state,
    ).not.toHaveProperty("elements");
  });

  test("a diff read never triggers the sparse-page re-read", () => {
    expect(
      sparseWebArea({
        structuredContent: {
          since_status: "diff",
          elements: [{ element_index: 4, role: "AXWebArea", parent_index: 0 }],
        },
      }),
    ).toBe(false);
  });
});
