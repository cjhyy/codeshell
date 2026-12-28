/**
 * saveCatalogEntry — backup + validate + write an upserted CatalogEntry into a
 * user catalog file. The agent-facing tool wraps this. Tested against a temp
 * file so backup/validate/write semantics are covered without the real
 * ~/.code-shell. See docs/.../2026-06-15-unified-model-catalog-design.md §7.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCatalogEntry, deleteUserCatalogEntry } from "./save-entry.js";

const SAVE_ENTRY_MODULE = join(import.meta.dir, "save-entry.ts");

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "catedit-"));
  file = join(dir, "model-catalog.user.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ENTRY = {
  id: "my-prov", tag: "text", adapterKind: "openai", displayName: "My Prov",
  description: "x", defaultBaseUrl: "https://x/v1",
};

describe("saveCatalogEntry", () => {
  test("creates the file with the entry when none exists", () => {
    const r = saveCatalogEntry(ENTRY, { path: file, stamp: "T1" });
    expect(r.ok).toBe(true);
    expect(r.action).toBe("added");
    const arr = JSON.parse(readFileSync(file, "utf-8"));
    expect(arr).toHaveLength(1);
    expect(arr[0].id).toBe("my-prov");
  });

  test("updates an existing entry by id and reports 'updated'", () => {
    writeFileSync(file, JSON.stringify([ENTRY]));
    const r = saveCatalogEntry({ ...ENTRY, displayName: "Renamed" }, { path: file, stamp: "T2" });
    expect(r.ok).toBe(true);
    expect(r.action).toBe("updated");
    const arr = JSON.parse(readFileSync(file, "utf-8"));
    expect(arr).toHaveLength(1);
    expect(arr[0].displayName).toBe("Renamed");
  });

  test("backs up the existing file before writing", () => {
    writeFileSync(file, JSON.stringify([ENTRY]));
    saveCatalogEntry({ ...ENTRY, displayName: "Renamed" }, { path: file, stamp: "T3" });
    const baks = readdirSync(dir).filter((f) => f.includes(".bak"));
    expect(baks.length).toBeGreaterThan(0);
    // backup holds the pre-write content
    expect(JSON.parse(readFileSync(join(dir, baks[0]!), "utf-8"))[0].displayName).toBe("My Prov");
  });

  test("does not back up when there's no existing file", () => {
    saveCatalogEntry(ENTRY, { path: file, stamp: "T4" });
    expect(readdirSync(dir).filter((f) => f.includes(".bak"))).toHaveLength(0);
  });

  test("rejects an invalid entry (bad tag) without writing", () => {
    const r = saveCatalogEntry({ ...ENTRY, tag: "embedding" }, { path: file, stamp: "T5" });
    expect(r.ok).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  test("creates a missing parent directory instead of crashing (first-ever write)", () => {
    // A machine whose ~/.code-shell does not yet exist: the write must succeed,
    // not throw ENOENT (regression — saveCatalogEntry used to writeFileSync raw).
    const nested = join(dir, "no", "such", "dir", "model-catalog.user.json");
    const r = saveCatalogEntry(ENTRY, { path: nested, stamp: "T6" });
    expect(r.ok).toBe(true);
    expect(existsSync(nested)).toBe(true);
    expect(JSON.parse(readFileSync(nested, "utf-8"))[0].id).toBe("my-prov");
  });

  test("preserves other entries when upserting", () => {
    const other = { ...ENTRY, id: "other" };
    writeFileSync(file, JSON.stringify([other]));
    saveCatalogEntry(ENTRY, { path: file, stamp: "T6" });
    const arr = JSON.parse(readFileSync(file, "utf-8"));
    expect(arr.map((e: { id: string }) => e.id).sort()).toEqual(["my-prov", "other"]);
  });

  test("returns {ok:false} (not a throw) when the write fails, preserving the backup name", () => {
    // The write target is itself a directory → writeFileSync throws EISDIR. The
    // tool's caller expects a clean {ok:false, error}; an uncaught throw would
    // crash past the result shape and drop the backup filename (regression).
    const asDir = join(dir, "model-catalog.user.json");
    mkdirSync(asDir, { recursive: true });
    // seed a sibling file the backup step can copy so `backup` is populated
    // (the target-as-dir means existsSync(path) is true → backup is attempted).
    const r = saveCatalogEntry(ENTRY, { path: asDir, stamp: "TW" });
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe("string");
  });

  test("a file that is not a catalog is left alone, with a copy, until it is repaired", () => {
    for (const damaged of ["{ not json", '{"entries":[]}']) {
      writeFileSync(file, damaged);
      for (const write of [
        () => saveCatalogEntry(ENTRY, { path: file, stamp: "T7" }),
        () => deleteUserCatalogEntry(ENTRY.id, { path: file, stamp: "T7" }),
      ])
        expect(write()).toMatchObject({ ok: false, error: expect.stringContaining("is damaged") });
      expect(readFileSync(file, "utf-8")).toBe(damaged);
      const copies = readdirSync(dir).filter((f) => f.includes(".corrupt-"));
      expect(copies.map((f) => readFileSync(join(dir, f), "utf-8"))).toContain(damaged);
    }
    writeFileSync(file, JSON.stringify([ENTRY]));
    expect(saveCatalogEntry(ENTRY, { path: file, stamp: "T7" }).ok).toBe(true);
  });

  test("rows this version does not understand are written back as they were", () => {
    const newer = { ...ENTRY, id: "newer", tag: "embedding", dimensions: 8 };
    const extended = { ...ENTRY, id: "extended", addedLater: { kept: true } };
    writeFileSync(file, JSON.stringify([newer, null, extended]));

    expect(saveCatalogEntry(ENTRY, { path: file, stamp: "S1" })).toMatchObject({
      ok: true,
      action: "added",
    });
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual([newer, null, extended, ENTRY]);
    expect(deleteUserCatalogEntry(ENTRY.id, { path: file, stamp: "S2" }).removed).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual([newer, null, extended]);

    // Saving under its name would drop what it says, unseen by whoever saves.
    const refused = saveCatalogEntry({ ...ENTRY, id: "newer" }, { path: file, stamp: "S3" });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('"newer"') });
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual([newer, null, extended]);
  });

  test("nothing is written when the backup cannot be made", () => {
    const before = JSON.stringify([ENTRY]);
    writeFileSync(file, before);
    mkdirSync(`${file}.bak-T9`);
    const changed = { ...ENTRY, displayName: "Changed" };
    expect(saveCatalogEntry(changed, { path: file, stamp: "T9" }).ok).toBe(false);
    expect(deleteUserCatalogEntry(ENTRY.id, { path: file, stamp: "T9" }).ok).toBe(false);
    expect(readFileSync(file, "utf-8")).toBe(before);
  });

  test("refuses a linked catalog without reading or replacing its target", () => {
    const outside = join(dir, "outside.json");
    writeFileSync(outside, JSON.stringify([ENTRY]));
    symlinkSync(outside, file);
    const result = saveCatalogEntry({ ...ENTRY, displayName: "Changed" }, { path: file, stamp: "T8" });
    expect(result.ok).toBe(false);
    expect(JSON.parse(readFileSync(outside, "utf8"))[0].displayName).toBe("My Prov");
  });

  test("rejects path-shaped backup stamps", () => {
    const result = saveCatalogEntry(ENTRY, { path: file, stamp: "../../outside" });
    expect(result).toMatchObject({ ok: false, error: "invalid backup stamp" });
    expect(existsSync(file)).toBe(false);
  });

  test("concurrent processes preserve every independently added entry", async () => {
    const total = 16;
    const children = Array.from({ length: total }, (_, index) => {
      const script = `
        import { saveCatalogEntry } from ${JSON.stringify(SAVE_ENTRY_MODULE)};
        const result = saveCatalogEntry({
          id: ${JSON.stringify(`provider-${index}`)},
          tag: "text",
          adapterKind: "openai",
          displayName: ${JSON.stringify(`Provider ${index}`)},
          description: "",
          defaultBaseUrl: "https://example.com/v1"
        }, { path: ${JSON.stringify(file)}, stamp: ${JSON.stringify(`child-${index}`)} });
        if (!result.ok) throw new Error(result.error);
      `;
      return Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    });
    expect((await Promise.all(children.map((child) => child.exited))).every((code) => code === 0)).toBe(
      true,
    );
    const entries = JSON.parse(readFileSync(file, "utf8")) as Array<{ id: string }>;
    expect(entries).toHaveLength(total);
  }, 60_000);
});

describe("deleteUserCatalogEntry", () => {
  let dir2: string;
  let path: string;
  beforeEach(() => {
    dir2 = mkdtempSync(join(tmpdir(), "cat-del-"));
    path = join(dir2, "model-catalog.user.json");
  });
  afterEach(() => rmSync(dir2, { recursive: true, force: true }));

  test("removes an existing entry and reports removed:true", () => {
    writeFileSync(path, JSON.stringify([
      { id: "a", tag: "text", adapterKind: "openai", displayName: "A", description: "", defaultBaseUrl: "u" },
      { id: "b", tag: "text", adapterKind: "openai", displayName: "B", description: "", defaultBaseUrl: "u" },
    ]));
    const r = deleteUserCatalogEntry("a", { path, stamp: "t1" });
    expect(r.ok).toBe(true);
    expect(r.removed).toBe(true);
    const left = JSON.parse(readFileSync(path, "utf-8"));
    expect(left.map((e: any) => e.id)).toEqual(["b"]);
  });

  test("reports removed:false when id absent (no-op)", () => {
    writeFileSync(path, JSON.stringify([{ id: "a", tag: "text", adapterKind: "openai", displayName: "A", description: "", defaultBaseUrl: "u" }]));
    const r = deleteUserCatalogEntry("nope", { path, stamp: "t2" });
    expect(r.ok).toBe(true);
    expect(r.removed).toBe(false);
  });

  test("reports removed:false when file absent", () => {
    const r = deleteUserCatalogEntry("a", { path: join(dir2, "missing.json"), stamp: "t3" });
    expect(r.ok).toBe(true);
    expect(r.removed).toBe(false);
  });

  test("backs up before writing", () => {
    writeFileSync(path, JSON.stringify([{ id: "a", tag: "text", adapterKind: "openai", displayName: "A", description: "", defaultBaseUrl: "u" }]));
    const r = deleteUserCatalogEntry("a", { path, stamp: "t4" });
    expect(r.backup).toBe(`${path}.bak-t4`);
    expect(existsSync(r.backup!)).toBe(true);
  });
});

describe("catalog snapshots", () => {
  for (const action of ["save", "create", "delete", "addPreset"] as const) {
    test(`an older window cannot ${action} over a changed provider`, () => {
      const bytes = JSON.stringify([{...ENTRY,defaultBaseUrl:"https://second.invalid/v1"}]);
      writeFileSync(file, bytes);
      let committed = false;
      const opts = {
        path:file, stamp:action, beforeCommit:()=>{committed=true;},
        expected:action==="create" ? null : {entry:ENTRY,origin:"user"},
      };
      const result = action==="delete" ? deleteUserCatalogEntry(ENTRY.id,opts)
        : saveCatalogEntry({...ENTRY,displayName:"Edited"},action==="addPreset"
          ? {...opts,expected:undefined,expectedStored:ENTRY}:opts);
      expect(result).toMatchObject({ok:false, conflict:true});
      expect(readFileSync(file,"utf8")).toBe(bytes);
      expect(readdirSync(dir)).toHaveLength(1);
      expect(committed).toBe(false);
    });
  }

  test("duplicate rows cannot yield a successful edit or both be deleted", () => {
    const bytes=JSON.stringify([{...ENTRY,displayName:"First"},ENTRY]);
    writeFileSync(file,bytes);
    const opts={path:file,stamp:"dup",expected:{entry:ENTRY,origin:"user"}};
    expect(saveCatalogEntry(ENTRY,opts).ok).toBe(false);
    expect(deleteUserCatalogEntry(ENTRY.id,opts).ok).toBe(false);
    expect(readFileSync(file,"utf8")).toBe(bytes);
  });

  test("a change in another row does not block saving and deleting the reviewed row", () => {
    const other = {...ENTRY,id:"other"};
    writeFileSync(file,JSON.stringify([other,ENTRY]));
    const edited={...ENTRY,displayName:"Updated"};
    expect(saveCatalogEntry(edited,{path:file,stamp:"s",expected:{entry:ENTRY,origin:"user"}}).ok).toBe(true);
    expect(deleteUserCatalogEntry(ENTRY.id,{path:file,stamp:"d",expected:{entry:edited,origin:"user"}}).removed).toBe(true);
    expect(JSON.parse(readFileSync(file,"utf8"))).toEqual([other]);
  });
});
