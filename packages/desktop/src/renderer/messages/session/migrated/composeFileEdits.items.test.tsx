import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import { fixture, type Frame } from "../../../../../scripts/session-items-fixture";
import { SessionMessages } from "../SessionMessages";

// Migrated from `renderer/diff/composeFileEdits.containment.test.ts`. The old
// card composed Edit snippets into a guessed patch; v3 never does. Each Edit
// stays its own item with its own arguments, and the only patch is the
// execution capture (`turn_diff`). Mapping:
// docs/todo/session-v2-step6-test-migration/composeFileEdits.containment.test.md.

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});
const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
const tree = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(tree)];
const textOf = (n: any): string =>
  n.childNodes?.length
    ? Array.from(n.childNodes).map(textOf).join("")
    : (n.nodeValue ?? n.textContent ?? "");

async function mount(frames: Frame[]) {
  ensureMiniDom();
  const f = await fixture(frames);
  const el = document.createElement("div"),
    root = createRoot(el);
  const review: any[] = [];
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(
      <SessionMessages client={f.client} actions={{ onReview: (args) => review.push(args) }} />,
    );
    await f.client.open("s");
  });
  const find = (key: string, value?: string) =>
    tree(el).filter((n) =>
      value === undefined ? props(n)[key] !== undefined : props(n)[key] === value,
    );
  const click = async (node: any) =>
    act(async () => props(node).onClick({ currentTarget: node, stopPropagation() {} }));
  for (let round = 0; round < 6; round++) {
    const closed = find("aria-expanded").filter(
      (n) =>
        (props(n)["data-process"] !== undefined || props(n)["data-disclosure"] !== undefined) &&
        props(n)["aria-expanded"] === false,
    );
    if (!closed.length) break;
    for (const node of closed) await click(node);
  }
  return { ...f, review, find, click, text: () => textOf(el) };
}

// The same two Edit payloads as the old experiment; the real Core Edit leaf
// applied each one to a globally unique location.
const args = [
  { file_path: "sample.ts", old_string: "before();", new_string: "shared();" },
  { file_path: "sample.ts", old_string: "// later\nshared();", new_string: "// later\nfinal();" },
];
const edits: Frame[] = args.flatMap((input, index) => [
  {
    type: "tool_use_start",
    toolCall: {
      id: `owned-edit-${index}`,
      toolName: "Edit",
      presentation: "fileChange",
      args: input,
    },
  },
  {
    type: "tool_result",
    result: {
      id: `owned-edit-${index}`,
      toolName: "Edit",
      result: "The file sample.ts has been updated (1 replacement).",
    },
  },
]);
const user: Frame = {
  type: "session_user_message",
  sessionId: "s",
  clientMessageId: "owned-user",
  text: "Edit owned file",
};
const complete: Frame = { type: "turn_complete", reason: "completed" };
// Original-to-final captures of the two real files of the old experiment.
const scenarios = {
  "different-locations": [
    "@@ -1,3 +1,3 @@",
    "-before();",
    "+shared();",
    " // later",
    "-shared();",
    "+final();",
  ],
  "same-location-control": ["@@ -1,2 +1,2 @@", " // later", "-before();", "+final();"],
};
const capture = (hunk: string[]): Frame => ({
  type: "turn_diff",
  turnId: "run",
  cwd: "/owned",
  trackedPaths: ["/owned/sample.ts"],
  toolCallIds: ["owned-edit-0", "owned-edit-1"],
  complete: true,
  omissions: [],
  files: [
    {
      path: "/owned/sample.ts",
      status: "modified",
      added: hunk.filter((l) => l.startsWith("+")).length,
      removed: hunk.filter((l) => l.startsWith("-")).length,
      diff: [
        "diff --git a/sample.ts b/sample.ts",
        "--- a/sample.ts",
        "+++ b/sample.ts",
        ...hunk,
        "",
      ].join("\n"),
    },
  ],
});

test("different-location aggregation must preserve the independently added first shared line", async () => {
  const m = await mount([user, ...edits, complete]);
  const items = m.client.current!.state.visibleItems.filter((i) => i.type === "fileChange");
  // Each Edit is its own item with its own payload; nothing merges or drops the first.
  expect(items.map((i) => (i as any).args.value)).toEqual(args);
  const cards = m.find("data-item-type", "fileChange").map(textOf);
  expect(cards).toHaveLength(2);
  expect(cards[0]).toContain('"new_string": "shared();"');
  expect(cards[1]).toContain('"new_string": "// later\\nfinal();"');
  // No fabricated net patch is offered without an execution capture.
  expect(m.find("data-disclosure", "diff")).toHaveLength(0);
  expect(m.find("data-review-path")).toHaveLength(0);
});

test("actual renderer completion must not hide the first independent Edit in its Review snapshot", async () => {
  for (const [name, hunk] of Object.entries(scenarios)) {
    const m = await mount([user, ...edits, capture(hunk), complete]);
    expect(m.find("data-item-type", "fileChange")).toHaveLength(3);
    await m.click(m.find("data-review-path", "/owned/sample.ts")[0]);
    const diff = m.review[0].item.files[0].diff.text as string;
    expect(m.text()).toContain(hunk.slice(1).join(""));
    if (name === "different-locations") {
      expect(diff).toContain("+shared();");
      expect(diff).toContain("+final();");
    } else {
      // The same snippets on a different file: the capture, not the snippets, decides.
      expect(diff).not.toContain("+shared();");
      expect(diff).toContain("+final();");
    }
  }
});
