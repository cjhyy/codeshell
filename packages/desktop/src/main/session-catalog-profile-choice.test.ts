import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionCatalogStore } from "./session-catalog-store";

const directories: string[] = [];
let lastFile = "";
function store() {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-catalog-choice-"));
  directories.push(directory);
  lastFile = join(directory, "session-catalog.json");
  return new SessionCatalogStore({ file: lastFile, now: () => 1 });
}
const row = { id: "s", title: "t", createdAt: 1, updatedAt: 2 };
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("SessionCatalogStore profileChoice", () => {
  test("keeps none / inherit / named through apply and a fresh reader (restart)", async () => {
    const catalog = store();
    await catalog.apply({
      projectKey: "p",
      upserts: [
        { id: "s", values: { ...row, profileChoice: { kind: "none" } } },
        {
          id: "n",
          values: {
            ...row,
            id: "n",
            profileChoice: { kind: "profile", name: "pm" },
            workspaceProfile: "pm",
          },
        },
        { id: "i", values: { ...row, id: "i", profileChoice: { kind: "inherit" } } },
        { id: "l", values: { ...row, id: "l", workspaceProfile: "legacy" } },
      ],
    });
    // A fresh reader over the same file stands in for an app restart.
    const restarted = new SessionCatalogStore({ file: lastFile, now: () => 1 });
    for (const reader of [catalog, restarted]) {
      const sessions = reader.snapshotSync().indices.p!.sessions;
      const byId = (id: string) => sessions.find((s) => s.id === id)!;
      expect(byId("s").profileChoice).toEqual({ kind: "none" });
      expect(byId("n").profileChoice).toEqual({ kind: "profile", name: "pm" });
      expect(byId("i").profileChoice).toEqual({ kind: "inherit" });
      expect("profileChoice" in byId("l")).toBe(false);
      expect(byId("l").workspaceProfile).toBe("legacy");
    }
  });

  test("removeFields clears a choice back to 'no field'", async () => {
    const catalog = store();
    await catalog.apply({
      projectKey: "p",
      upserts: [{ id: "s", values: { ...row, profileChoice: { kind: "none" } } }],
    });
    await catalog.apply({
      projectKey: "p",
      upserts: [{ id: "s", values: {}, removeFields: ["profileChoice"] }],
    });
    expect("profileChoice" in catalog.snapshotSync().indices.p!.sessions[0]!).toBe(false);
  });

  test("an invalid choice is rejected without overwriting", async () => {
    const catalog = store();
    await catalog.apply({ projectKey: "p", upserts: [{ id: "s", values: row }] });
    await expect(
      catalog.apply({
        projectKey: "p",
        upserts: [{ id: "s", values: { profileChoice: { kind: "all" } as never } }],
      }),
    ).rejects.toThrow(/invalid workspace profile choice/);
    expect("profileChoice" in catalog.snapshotSync().indices.p!.sessions[0]!).toBe(false);
  });

  test("modelSource keeps the first run's source basis and rejects unknown values", async () => {
    const catalog = store();
    await catalog.apply({
      projectKey: "p",
      upserts: [{ id: "s", values: { ...row, modelSource: "profile" } }],
    });
    expect(
      new SessionCatalogStore({ file: lastFile, now: () => 1 }).snapshotSync().indices.p!
        .sessions[0]!.modelSource,
    ).toBe("profile");
    await expect(
      catalog.apply({
        projectKey: "p",
        upserts: [{ id: "s", values: { modelSource: "guess" } as never }],
      }),
    ).rejects.toThrow(/invalid modelSource/);
  });
});
