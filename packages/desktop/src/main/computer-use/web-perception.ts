/** Perception shaping for web content (Chromium, Electron, WebKit) on the
 * read path only. Imported by the CUA proxy, so no dependencies. */

/** The driver's own default walk budget is 1 s and returns a partial tree when
 * it runs out; web pages routinely need longer. Callers that set one keep it. */
export const WINDOW_STATE_TIMEOUT_MS = 3_000;
/** A web area with fewer descendants than this was read before the page's
 * accessibility tree existed (the driver: "retry once, it populates"). */
const SPARSE_WEB_AREA = 3;

type JsonRecord = Record<string, unknown>;

const record = (value: unknown): JsonRecord | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;

/** A `get_window_state` request with the default walk budget filled in, or
 * undefined when nothing changes (other tools, explicit budgets, no tree). */
export function withReadBudget(request: unknown): JsonRecord | undefined {
  const message = record(request);
  const params = record(message?.params);
  if (message?.method !== "tools/call" || params?.name !== "get_window_state") return;
  const args = record(params.arguments) ?? {};
  if (args.timeout_ms !== undefined || args.include_accessibility_tree === false) return;
  return {
    ...message,
    params: { ...params, arguments: { ...args, timeout_ms: WINDOW_STATE_TIMEOUT_MS } },
  };
}

/** A native tab inventory is one scoped stock accessibility read. Drop page-read
 * options (including a previous snapshot or screenshot) and keep the target. */
export function browserTabRequest(request: unknown): JsonRecord | undefined {
  const message = record(request);
  const params = record(message?.params);
  const args = record(params?.arguments);
  if (
    message?.method !== "tools/call" ||
    params?.name !== "get_window_state" ||
    typeof args?.browser_tab_search !== "string"
  )
    return;
  return {
    ...message,
    params: {
      ...params,
      arguments: {
        pid: args.pid,
        window_id: args.window_id,
        target: args.target,
        session: args.session,
        include_screenshot: false,
        tree_format: "elements",
        query: "AXRadioButton",
        max_depth: 8,
        max_elements: 1000,
        timeout_ms: WINDOW_STATE_TIMEOUT_MS,
      },
    },
  };
}

interface NativeChromeTab {
  title: string;
  selected: boolean;
  element_token: string;
  positionKey?: string;
}

/** Chrome can expose several copies of its whole tab strip in a single AX
 * window. Two occurrences of the same selected tab suggest a period. Only
 * discard rows when every subsequent title, selection and frame repeats in
 * strip order. This preserves actual same-title tabs, even in a dense strip. */
function firstTabStrip(rows: NativeChromeTab[]): NativeChromeTab[] {
  const first = rows.findIndex((tab) => tab.selected);
  const selected = rows[first];
  if (!selected?.positionKey) return rows;
  const next = rows.findIndex(
    (tab, i) =>
      i > first &&
      tab.selected &&
      tab.positionKey === selected.positionKey &&
      tab.title === selected.title,
  );
  if (next < 0) return rows;
  const period = next - first;
  for (let i = period; i < rows.length; i++) {
    const tab = rows[i]!;
    const previous = rows[i - period]!;
    if (
      !tab.positionKey ||
      tab.positionKey !== previous.positionKey ||
      tab.selected !== previous.selected ||
      tab.title !== previous.title
    )
      return rows;
  }
  return rows.slice(0, period);
}

/** Chrome also uses AXTabButton for tabs inside a web page. Only native
 * strip rows can select an actual browser tab. Tokens belong to this read. */
export function browserTabResponse(
  message: JsonRecord,
  search: string,
  chromium: boolean,
  useMenu = false,
): JsonRecord {
  const result = record(message.result);
  if (!result || result.isError === true) return message;
  const state = record(result.structuredContent) ?? {};
  const rows = Array.isArray(state.elements) ? state.elements : [];
  const nativeRows: NativeChromeTab[] = [];
  for (const row of rows) {
    const tab = record(row);
    if (
      !chromium ||
      tab?.role !== "AXRadioButton" ||
      tab.subrole !== "AXTabButton" ||
      tab.in_web_content === true ||
      typeof state.snapshot_id !== "string" ||
      !Number.isSafeInteger(tab.element_index) ||
      typeof tab.element_token !== "string" ||
      tab.element_token !== `${state.snapshot_id}:${tab.element_index}`
    )
      continue;
    const frame = record(tab.frame);
    const rect = frame && [frame.x, frame.y, frame.w, frame.h];
    nativeRows.push({
      title: String(tab.title || tab.label || ""),
      selected: tab.selected === true || tab.value === "1" || tab.value === 1,
      element_token: tab.element_token,
      positionKey:
        rect?.every(Number.isFinite) && Number(frame?.w) > 0 && Number(frame?.h) > 0
          ? rect.join(",")
          : undefined,
    });
  }
  const strip = firstTabStrip(nativeRows);
  const needle = search.trim().toLowerCase();
  const tabs = strip.filter((tab) => tab.title.toLowerCase().includes(needle));
  // Keep the selected tab in view even in a window with hundreds of tabs.
  tabs.sort((a, b) => Number(b.selected) - Number(a.selected));
  const inventory = {
    pid: state.pid,
    window_id: state.window_id,
    snapshot_id: state.snapshot_id,
    observed_tabs: strip.length,
    matching_tabs: tabs.length,
    tabs: tabs.slice(0, 40).map(({ title, selected, element_token }) => ({
      title: title.slice(0, 300),
      selected,
      ...(!useMenu && { element_token }),
    })),
    ...(tabs.length && !tabs.some((tab) => tab.selected)
      ? {
          selection_hint: useMenu
            ? "Chrome could not verify native controls in this window. Do not click a tab token or raise the window. Read Chrome's Tab menu with invoke_menu for this pid and window_id. Select only a uniquely matching entry in the same window, then read the tab strip again to verify. If ambiguous, ask the user to select the tab."
            : "Select the matching tab with a background click on its element_token in your next call (the token expires when this window is read again), then verify the selected tab. If the token is stale, search again. Use invoke_menu on Chrome's tab menu only when a click left the tab unselected.",
        }
      : {}),
    partial:
      !chromium ||
      !strip.length ||
      state.truncated === true ||
      state.elements_complete === false ||
      tabs.length > 40,
  };
  return {
    ...message,
    result: {
      ...result,
      structuredContent: inventory,
      content: [{ type: "text", text: JSON.stringify(inventory) }],
    },
  };
}

/** Retry a full read when the window's web content has not populated yet.
 * An empty child frame can coexist with a fully usable document. */
export function sparseWebArea(result: unknown): boolean {
  const value = record(result);
  if (!value || value.isError === true) return false;
  const content = record(value.structuredContent);
  // A diff read lists only changed rows: too few descendants proves nothing.
  if (
    content?.since_status === "diff" ||
    content?.since_status === "no_change" ||
    content?.truncated === true
  )
    return false;
  const elements = content?.elements;
  if (!Array.isArray(elements) || elements.length > 5_000) return false;
  const parents = new Map<unknown, unknown>();
  const descendants = new Map<unknown, number>();
  for (const raw of elements) {
    const element = record(raw);
    if (!element) continue;
    parents.set(element.element_index, element.parent_index);
    if (/web.?area/i.test(String(element.role))) descendants.set(element.element_index, 0);
  }
  if (!descendants.size) return false;
  for (const index of parents.keys()) {
    let parent = parents.get(index);
    for (let depth = 0; parent !== undefined && depth < 64; depth++) {
      const count = descendants.get(parent);
      if (count !== undefined) {
        if (count + 1 >= SPARSE_WEB_AREA) return false;
        descendants.set(parent, count + 1);
        break;
      }
      parent = parents.get(parent);
    }
  }
  return true;
}

/** Where a geometry-shaped response keeps the structured elements the model
 * did not ask for: a window read, or a `run_steps` end-of-batch read. */
export type GeometryPath = "window" | "batch";

/** The driver's default read is a Markdown tree without frames. CodeShell
 * needs element frames for presentation, but must not read the window a second
 * time (a new snapshot invalidates the model's element tokens). So the model's
 * own read asks for both formats; the elements are removed again before the
 * response reaches the model. Undefined when the request is left as it is:
 * other tools, or the caller chose its own format. */
export function withGeometry(
  request: unknown,
): { request: JsonRecord; path: GeometryPath } | undefined {
  const message = record(request);
  const params = record(message?.params);
  if (message?.method !== "tools/call" || !params) return;
  const args = record(params.arguments) ?? {};
  if (params.name === "get_window_state") {
    if (
      args.tree_format !== undefined ||
      args.full_output === true ||
      args.include_accessibility_tree === false
    )
      return;
    return {
      request: { ...message, params: { ...params, arguments: { ...args, tree_format: "both" } } },
      path: "window",
    };
  }
  if (params.name === "run_steps") {
    const observe = record(args.observe);
    if (
      !observe ||
      observe.tree_format !== undefined ||
      observe.full_output === true ||
      observe.include_accessibility_tree === false
    )
      return;
    return {
      request: {
        ...message,
        params: {
          ...params,
          arguments: { ...args, observe: { ...observe, tree_format: "both" } },
        },
      },
      path: "batch",
    };
  }
}

/** The window state inside a geometry-shaped response, if any. */
export function geometryState(response: unknown, path: GeometryPath): JsonRecord | undefined {
  const content = record(record(record(response)?.result)?.structuredContent);
  return path === "window" ? content : record(record(content?.observation)?.state);
}

/** The response the model sees: without the elements its request did not ask
 * for, and (when `dedupeTree`) without the structured copy of a Markdown tree
 * that the text content already carries. Never mutates its input. */
export function modelFacingResponse(
  response: unknown,
  path: GeometryPath | undefined,
  dedupeTree: boolean,
): JsonRecord | undefined {
  const message = record(response);
  const result = record(message?.result);
  const content = record(result?.structuredContent);
  if (!message || !result || !content) return;
  const text =
    dedupeTree && Array.isArray(result.content)
      ? result.content
          .map((part) => (record(part)?.type === "text" ? String(record(part)?.text ?? "") : ""))
          .join("\n")
      : "";
  const shape = (state: JsonRecord, stripElements: boolean): JsonRecord | undefined => {
    let next: JsonRecord | undefined;
    if (
      stripElements &&
      ("elements" in state || "observations" in state || "observations_truncated" in state)
    ) {
      // 0.66's Markdown view omits these structured rows. We only requested
      // both formats to place the character; the model already has the tree.
      const {
        elements: _elements,
        observations: _observations,
        observations_truncated: _truncated,
        ...rest
      } = state;
      next = rest;
    }
    // The stock driver reports the representation it produced. Reflect the
    // Markdown view actually delivered to this caller, including on a diff.
    if (stripElements && state.tree_format === "both")
      next = { ...(next ?? state), tree_format: "markdown" };
    if (!dedupeTree) return next;
    for (const key of ["tree_markdown", "tree_diff"] as const) {
      const tree = (next ?? state)[key];
      if (typeof tree === "string" && tree.length > 0 && text.includes(tree)) {
        const { [key]: _tree, ...rest } = next ?? state;
        next = rest;
      }
    }
    return next;
  };
  let structured: JsonRecord | undefined;
  if (path === "batch") {
    const observation = record(content.observation);
    const state = record(observation?.state);
    const shaped = state && shape(state, true);
    if (shaped) structured = { ...content, observation: { ...observation, state: shaped } };
  } else {
    structured = shape(content, path === "window");
  }
  return structured
    ? { ...message, result: { ...result, structuredContent: structured } }
    : undefined;
}
