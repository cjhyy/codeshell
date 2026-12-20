// Display scenarios removed from app/useHostSubscriptions.test.tsx when the
// hook stopped folding stream events into renderer buckets, checked on the v3
// read path. Mapping: docs/todo/session-v2-step6-test-migration/useHostSubscriptions.test.md
import { expect, test } from "bun:test";
import { done, project, user, type Frame } from "../../../../../scripts/session-items-fixture";
import { all, content, mount, props } from "../../../test-utils/v3Host.fixture";

const edit: Frame[] = [
  user("edit", "u"),
  {
    type: "tool_use_start",
    toolCall: {
      id: "edit",
      toolName: "Edit",
      presentation: "fileChange",
      args: { file_path: "example.ts", old_string: "a", new_string: "b" },
    },
  },
  { type: "tool_result", result: { id: "edit", toolName: "Edit", result: "Successfully edited" } },
];
const snapshotOf: Frame = {
  type: "turn_diff",
  turnId: "run",
  cwd: "workspace",
  complete: true,
  omissions: [],
  files: [
    {
      path: "example.ts",
      status: "modified",
      added: 1,
      removed: 1,
      diff: "diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-a\n+b",
    },
  ],
};
const filesCards = (f: Awaited<ReturnType<typeof mount>>) =>
  f.find("data-item-type", "fileChange").filter((n) => content(n).includes("本轮改动"));

for (const mode of ["live", "cold", "reconnect"] as const)
  test(`the turn's changed files show once from the Host snapshot (${mode})`, async () => {
    const frames = [...edit, snapshotOf, done("")];
    const f = await mount({ s: mode === "live" ? edit : frames });
    if (mode === "live") await f.act(() => f.append("s", frames.slice(edit.length)));
    if (mode === "reconnect") {
      await f.act(() => f.reconnect());
      await f.select("s");
    }
    // A repeated terminal delivery cannot add a second card.
    const items = project(frames).open.turns.flatMap((t) => t.items ?? []);
    for (const item of items) await f.act(() => f.send("s", "session-v2/item/completed", { item }));
    expect(filesCards(f)).toHaveLength(1);
    const file = all(filesCards(f)[0]).find((n) => props(n)["data-file"] === "example.ts");
    expect(content(file)).toContain("+1");
    expect(content(file)).toContain("−1");
  });

test("DIFFERS: an Edit without a Host turn snapshot shows no changed-files card", async () => {
  // Old: the renderer derived files_changed from the Edit arguments at turn end.
  // Observed: the card comes only from the Host's turn_diff; the Edit stays a tool row.
  const f = await mount({ s: [...edit, done("")] });
  expect(filesCards(f)).toHaveLength(0);
  expect(f.text()).not.toContain("本轮改动");
});
