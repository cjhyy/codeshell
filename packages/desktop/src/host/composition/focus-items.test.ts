import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { storeFocusItems } from "./focus-items.js";

const paths: string[] = [];
function root() {
  const directory = mkdtempSync(join(tmpdir(), "focus-items-"));
  paths.push(directory);
  return directory;
}
afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
const permit = () => new Int32Array(new SharedArrayBuffer(4));

test("persists scope-local links, exclusions and checklists with optimistic revisions", () => {
  const primary = root(),
    independent = root();
  const keys = ["session:test-one", "session:test-two", "session:test-three"];
  const created = storeFocusItems(
    primary,
    { type: "create", title: "Release", taskKeys: keys },
    permit(),
  );
  if (!("item" in created)) throw Error("No Focus item");
  const edited = storeFocusItems(
    primary,
    {
      type: "edit",
      id: created.item.id,
      expectedRevision: 1,
      detach: [keys[0]],
      checklist: [{ id: "smoke", title: "Verify desktop build", completed: false }],
    },
    permit(),
  );
  expect(edited).toMatchObject({
    status: "saved",
    item: { revision: 2, taskKeys: keys.slice(1), excludedTaskKeys: [keys[0]], completed: false },
  });
  const stale = storeFocusItems(
    primary,
    { type: "edit", id: created.item.id, expectedRevision: 1, completed: true },
    permit(),
  );
  expect(stale).toMatchObject({ status: "stale", item: { revision: 2, completed: false } });
  expect(storeFocusItems(independent, { type: "list" }, permit())).toEqual({ items: [] });
  expect(storeFocusItems(primary, { type: "list" }, permit())).toMatchObject({
    items: [{ excludedTaskKeys: [keys[0]], checklist: [{ id: "smoke", completed: false }] }],
  });
});

test("an expired document commit cannot create an item", () => {
  const directory = root();
  const revoked = permit();
  Atomics.store(revoked, 0, 2);
  expect(() =>
    storeFocusItems(directory, { type: "create", title: "Old window", taskKeys: [] }, revoked),
  ).toThrow("revoked");
  expect(storeFocusItems(directory, { type: "list" }, permit())).toEqual({ items: [] });
});
