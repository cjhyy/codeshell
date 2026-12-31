import { joinContextListParts } from "../context/context-ledger.js";
import { describe, it, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryManager } from "./memory.js";

function withBase<T>(fn: (base: string) => T): T {
  const base = mkdtempSync(join(tmpdir(), "cs-mem-life-"));
  try {
    return fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}


describe("lifecycle frontmatter (createdAt/lastUsedAt/useCount/updateCount)", () => {
  it("save writes stable id and new lifecycle fields", () => {
    withBase((base) => {
      const mm = new MemoryManager({ baseDir: base });
      const t0 = new Date("2026-06-01T00:00:00.000Z");
      const fileName = mm.save({
        name: "a",
        description: "d",
        type: "project",
        content: "c",
        createdAt: t0.toISOString(),
        lastUsedAt: t0.toISOString(),
      });
      const e = mm.loadAll().find((x) => x.name === "a")!;
      expect(e.id).toBeString();
      expect(fileName).toBe(`${e.id}.md`);
      expect(e.createdAt).toBe(t0.toISOString());
      expect(e.lastUsedAt).toBe(t0.toISOString());
      expect(e.useCount).toBe(0);
      expect(e.updateCount).toBe(0);
      expect(e.origin).toBe("manual");
      const raw = readdirSync(join(base, "memory", "user")).filter((f) => f.endsWith(".md"));
      expect(raw).toContain(`${e.id}.md`);
    });
  });

  it("updates by id, allows renaming without a new file, and increments updateCount only for content changes", () => {
    withBase((base) => {
      const mm = new MemoryManager({ baseDir: base });
      const createdAt = "2026-06-01T00:00:00.000Z";
      const firstFile = mm.save({
        name: "a-2026-07-08",
        description: "d1",
        type: "project",
        content: "c1",
        createdAt,
        useCount: 5,
      });
      const first = mm.loadAll().find((x) => x.name === "a-2026-07-08")!;

      const secondFile = mm.save({
        id: first.id,
        name: "a-2026-07-09",
        description: "d2",
        type: "project",
        content: "c2",
      });

      expect(secondFile).toBe(firstFile);
      const entries = mm.loadAll();
      expect(entries).toHaveLength(1);
      const e = entries[0]!;
      expect(e.id).toBe(first.id);
      expect(e.fileName).toBe(firstFile);
      expect(e.name).toBe("a-2026-07-09");
      expect(e.createdAt).toBe(createdAt);
      expect(e.useCount).toBe(5);
      expect(e.updateCount).toBe(1);
      expect(e.description).toBe("d2");

      mm.save({
        id: e.id,
        name: e.name,
        description: e.description,
        type: e.type,
        content: e.content,
        pinned: true,
      });
      const pinned = mm.loadAll()[0]!;
      expect(pinned.pinned).toBe(true);
      expect(pinned.updateCount).toBe(1);
    });
  });

  it("legacy lifecycle fields read as useCount/createdAt/lastUsedAt and missing origin is manual", () => {
    withBase((base) => {
      const dir = join(base, "memory", "user");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "legacy.md"),
        [
          "---",
          "name: legacy",
          "description: old",
          "type: project",
          "created: 2026-06-01T00:00:00.000Z",
          "lastUsed: 2026-06-02T00:00:00.000Z",
          "usageCount: 7",
          "---",
          "",
          "body",
          "",
        ].join("\n"),
        "utf-8",
      );
      const mm = new MemoryManager({ baseDir: base });
      const e = mm.loadAll().find((x) => x.name === "legacy")!;
      expect(e.id).toBe("legacy:user:legacy.md");
      expect(e.origin).toBe("manual");
      expect(e.useCount).toBe(7);
      expect(e.usageCount).toBe(7);
      expect(e.createdAt).toBe("2026-06-01T00:00:00.000Z");
      expect(e.created).toBe("2026-06-01T00:00:00.000Z");
      expect(e.lastUsedAt).toBe("2026-06-02T00:00:00.000Z");
      expect(e.lastUsed).toBe("2026-06-02T00:00:00.000Z");
      expect(e.updateCount).toBe(0);
    });
  });

  it("legacy file without lifecycle fields reads back with zero counts and timestamp fallbacks", () => {
    withBase((base) => {
      const dir = join(base, "memory", "user");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "legacy.md"),
        `---\nname: legacy\ndescription: old\ntype: project\n---\n\nbody\n`,
        "utf-8",
      );
      const mm = new MemoryManager({ baseDir: base });
      const e = mm.loadAll().find((x) => x.name === "legacy")!;
      expect(e.useCount).toBe(0);
      expect(e.createdAt).toBeDefined(); // falls back to mtime, never undefined-crashes
    });
  });
});

describe("frontmatter safety", () => {
  it("roundtrips special frontmatter values without letting them rewrite metadata", () => {
    withBase((base) => {
      const mm = new MemoryManager({ baseDir: base });
      const name = "safe name\norigin: auto";
      const description = "first line\nsecond: has colon\n---\nemoji 😄";

      mm.save({
        name,
        description,
        type: "project",
        content: "body",
        origin: "manual",
      });

      const entries = mm.loadAll();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.name).toBe(name);
      expect(entries[0]!.description).toBe(description);
      expect(entries[0]!.origin).toBe("manual");
      expect(entries[0]!.type).toBe("project");
      expect(entries[0]!.content).toBe("body");
    });
  });

  it("does not overwrite another id when two external ids sanitize to the same filename", () => {
    withBase((base) => {
      const mm = new MemoryManager({ baseDir: base });
      const firstFile = mm.save({
        id: "a/b",
        name: "slash-id",
        description: "first",
        type: "project",
        content: "first body",
      });
      const secondFile = mm.save({
        id: "a_b",
        name: "underscore-id",
        description: "second",
        type: "project",
        content: "second body",
      });

      expect(secondFile).not.toBe(firstFile);
      const byId = new Map(mm.loadAll().map((entry) => [entry.id, entry]));
      expect(byId.get("a/b")?.content).toBe("first body");
      expect(byId.get("a_b")?.content).toBe("second body");
    });
  });
});

describe("recordRecall", () => {
  it("bumps useCount and lastUsedAt without touching content or updateCount", () => {
    withBase((base) => {
      const mm = new MemoryManager({ baseDir: base });
      mm.save({ name: "a", description: "d", type: "project", content: "keep-me" });
      const before = mm.loadAll().find((x) => x.name === "a")!;
      const now = new Date("2026-06-25T12:00:00.000Z");
      expect(mm.recordRecall("a", now)).toBe(true);
      const e = mm.loadAll().find((x) => x.name === "a")!;
      expect(e.id).toBe(before.id);
      expect(e.useCount).toBe(1);
      expect(e.usageCount).toBe(1);
      expect(e.lastUsedAt).toBe(now.toISOString());
      expect(e.content).toBe("keep-me");
      expect(e.updateCount).toBe(0);
      // second recall accumulates
      mm.recordRecall("a", now);
      const afterSecond = mm.loadAll().find((x) => x.name === "a")!;
      expect(afterSecond.useCount).toBe(2);
      expect(afterSecond.updateCount).toBe(0);
      expect(existsSync(join(base, "memory", "user", before.fileName))).toBe(true);
    });
  });

  it("returns false for a missing entry, no throw", () => {
    withBase((base) => {
      const mm = new MemoryManager({ baseDir: base });
      expect(mm.recordRecall("nope")).toBe(false);
    });
  });
});

describe("automatic dream memory probation", () => {
  const now = Date.parse("2026-12-03T00:00:00Z");
  const day = 86400000;
  it("hides an unread entry at day 14, preserves direct reads, and trashes only after day 60", () => {
    withBase((base) => {
      const dream = new MemoryManager({ baseDir: base, scope: "dream" });
      const seed = {
        name: "auto-entry",
        description: "description",
        content: "remembered body",
        origin: "auto",
        type: "project",
        createdAt: new Date(now).toISOString(),
      } as const;
      const file = dream.save(seed);
      const displayed = (time: number) =>
        injectionText({ baseDir: base, now: time }).includes("auto-entry");
      expect(displayed(now + 14 * day - 1)).toBe(true);
      expect(displayed(now + 14 * day)).toBe(false);
      expect(dream.loadAll().map((entry) => entry.name)).toContain(seed.name);
      expect(dream.pruneExpiredAutomaticMemories(now + 60 * day)).toEqual([]);
      const read = dream.find(file)!;
      expect(dream.recordRecall(read, new Date(now + 60 * day))).toBe(true);
      expect(displayed(now + 90 * day)).toBe(true);
      expect(dream.pruneExpiredAutomaticMemories(now + 90 * day)).toEqual([]);
      const other = dream.save({ ...seed, name: "second" });
      expect(dream.pruneExpiredAutomaticMemories(now + 60 * day + 1)).toEqual(["second"]);
      expect(dream.find(other)).toBeUndefined();
      const trash = join(base, "memory-trash");
      expect(
        readdirSync(trash).some((stamp) => existsSync(join(trash, stamp, "dream", other))),
      ).toBe(true);
      expect(dream.find(file)?.content).toBe(seed.content);
      expect(dream.pruneExpiredAutomaticMemories(now + 90 * day)).toEqual([]);
    });
  });
  it("keeps user, manual, consolidated, pinned and previously read entries across every layer", () => {
    withBase((base) => {
      const projectDir = "/project/memory";
      const profileDir = join(base, "portable");
      const seed = {
        description: "d",
        type: "feedback",
        content: "c",
        createdAt: "2000-01-01T00:00:00Z",
      } as const;
      for (const [location, config] of [
        ["project", { baseDir: base, projectDir }],
        ["global", { baseDir: base }],
        ["profile", { baseDir: profileDir }],
      ] as const) {
        const dream = new MemoryManager({ ...config, scope: "dream" });
        const user = new MemoryManager(config);
        user.save({ ...seed, name: location + "-promoted", origin: "auto" });
        dream.save({ ...seed, name: location + "-manual", origin: "manual" });
        dream.save({ ...seed, name: location + "-consolidated", origin: "dream" });
        dream.save({ ...seed, name: location + "-pinned", origin: "auto", pinned: true });
        dream.save({ ...seed, name: location + "-legacy-read", origin: "auto", usageCount: 1 });
        dream.save({ ...seed, name: location + "-unknown", origin: "auto", createdAt: "invalid" });
        dream.save({ ...seed, name: location + "-expired", origin: "auto" });
        dream.save({
          ...seed,
          name: location + "-legacy-time",
          origin: "auto",
          lastUsed: "2000-02-02T00:00:00Z",
        });
        const index = injectionText({ baseDir: base, projectDir, profileDir, now });
        for (const key of [
          "promoted",
          "manual",
          "consolidated",
          "pinned",
          "legacy-read",
          "unknown",
        ])
          expect(index).toContain(location + "-" + key);
        expect(index).toContain(location + "-legacy-time");
        expect(index).not.toContain(location + "-expired");
        expect(dream.pruneExpiredAutomaticMemories(now)).toEqual([location + "-expired"]);
        expect(user.pruneExpiredAutomaticMemories(now)).toEqual([]);
      }
    });
  });
  it("a stale read handle cannot restore a trashed memory", () => {
    withBase((base) => {
      const dream = new MemoryManager({ baseDir: base, scope: "dream" });
      dream.save({
        id: "expired",
        name: "expired",
        type: "user",
        content: "c",
        description: "d",
        origin: "auto",
        createdAt: "2000-01-01T00:00:00Z",
      });
      const read = dream.findById("expired")!;
      expect(
        new MemoryManager({ baseDir: base, scope: "dream" }).pruneExpiredAutomaticMemories(now),
      ).toEqual(["expired"]);
      expect(dream.recordRecall(read)).toBe(false);
      expect(dream.findById("expired")).toBeUndefined();
    });
  });
});

describe("pending 审批门 三态 + originProject", () => {
  it("approve moves pending → global dream store", () => {
    withBase((base) => {
      const pend = new MemoryManager({ baseDir: base, scope: "pending" });
      pend.save({ name: "g", description: "d", type: "feedback", content: "c", origin: "dream" });
      expect(pend.approvePending("g")).toBeTruthy();
      expect(pend.loadAll().map((e) => e.name)).not.toContain("g");
      const globalDream = new MemoryManager({ baseDir: base, scope: "dream" }).loadAll();
      expect(globalDream.map((e) => e.name)).toContain("g");
      expect(globalDream.find((e) => e.name === "g")?.origin).toBe("dream");
      const globalUser = new MemoryManager({ baseDir: base, scope: "user" })
        .loadAll()
        .map((e) => e.name);
      expect(globalUser).not.toContain("g");
    });
  });

  it("demote moves pending → its originProject's user store, not global", () => {
    withBase((base) => {
      const projectDir = "/tmp/demote-origin-proj";
      const pend = new MemoryManager({ baseDir: base, scope: "pending" });
      pend.save({
        name: "d1",
        description: "d",
        type: "project",
        content: "c",
        origin: "auto",
        originProject: projectDir,
      });
      expect(pend.demotePending("d1")).toBeTruthy();
      const proj = new MemoryManager({ baseDir: base, projectDir, scope: "user" })
        .loadAll()
        .map((e) => e.name);
      expect(proj).toContain("d1");
      const global = new MemoryManager({ baseDir: base, scope: "user" })
        .loadAll()
        .map((e) => e.name);
      expect(global).not.toContain("d1");
    });
  });

  it("demote with no originProject falls back to global (never loses the memory)", () => {
    withBase((base) => {
      const pend = new MemoryManager({ baseDir: base, scope: "pending" });
      pend.save({
        name: "orphan",
        description: "d",
        type: "project",
        content: "c",
        origin: "auto",
      });
      expect(pend.demotePending("orphan")).toBeTruthy();
      const global = new MemoryManager({ baseDir: base, scope: "user" })
        .loadAll()
        .map((e) => e.name);
      expect(global).toContain("orphan");
    });
  });

  it("reject marks the source project dream as rejected and removes the pending copy", () => {
    withBase((base) => {
      const projectDir = "/tmp/reject-origin-proj";
      const dream = new MemoryManager({ baseDir: base, projectDir, scope: "dream" });
      dream.save(
        {
          id: "mem_source_dream",
          name: "candidate",
          description: "d",
          type: "feedback",
          content: "c",
          origin: "dream",
        },
        { forceOrigin: "dream" },
      );
      const pend = new MemoryManager({ baseDir: base, scope: "pending" });
      pend.save(
        {
          name: "candidate",
          description: "d",
          type: "feedback",
          content: "c",
          origin: "dream",
          originProject: projectDir,
          promotionSourceId: "mem_source_dream",
        },
        { forceOrigin: "dream" },
      );

      expect(pend.rejectPending("candidate")).toBe(true);
      expect(pend.loadAll().map((e) => e.name)).not.toContain("candidate");
      const source = dream.findById("mem_source_dream")!;
      expect(source.promotionStatus).toBe("rejected");
    });
  });

  it("promoteToGlobal moves a project user memory → global, removing the project copy", () => {
    withBase((base) => {
      const projectDir = "/tmp/promote-proj";
      const proj = new MemoryManager({ baseDir: base, projectDir, scope: "user" });
      proj.save({ name: "lesson", description: "d", type: "feedback", content: "c" });
      expect(proj.promoteToGlobal("lesson")).toBeTruthy();
      expect(proj.loadAll().map((e) => e.name)).not.toContain("lesson");
      const global = new MemoryManager({ baseDir: base, scope: "user" })
        .loadAll()
        .map((e) => e.name);
      expect(global).toContain("lesson");
    });
  });

  it("originProject roundtrips through frontmatter; origin not confused with originProject", () => {
    withBase((base) => {
      const pend = new MemoryManager({ baseDir: base, scope: "pending" });
      pend.save({
        name: "rt",
        description: "d",
        type: "project",
        content: "c",
        origin: "auto",
        originProject: "/some/proj",
      });
      const e = pend.loadAll().find((x) => x.name === "rt")!;
      expect(e.origin).toBe("auto");
      expect(e.originProject).toBe("/some/proj");
    });
  });
});

describe("buildInjectionIndex (two-layer, global + project)", () => {
  it("orders entries by pinned, then name, whatever order they were saved in", () => {
    const render = (names: string[]): string[] =>
      withBase((base) => {
        const mm = new MemoryManager({ baseDir: base });
        for (const name of names) {
          mm.save({
            name,
            description: `about ${name}`,
            type: "user",
            content: "x",
            ...(name === "pin" ? { pinned: true } : {}),
          });
        }
        const dream = new MemoryManager({ baseDir: base, scope: "dream" });
        dream.save({ name: "c-dream", description: "about c-dream", type: "user", content: "x" });
        return MemoryManager.buildInjectionIndexParts({ baseDir: base })!
          .items.filter((item) => item.structural !== true)
          .map((item) => item.text);
      });
    const first = render(["zeta", "pin", "alpha", "delta"]);
    expect(first.map((line) => line.slice(line.lastIndexOf("] ") + 2))).toEqual([
      "pin: about pin",
      "alpha: about alpha",
      "c-dream: about c-dream",
      "delta: about delta",
      "zeta: about zeta",
    ]);
    expect(render(["delta", "alpha", "zeta", "pin"])).toEqual(first);
  });

  it("merges global and project memories and shows NO body content", () => {
    withBase((base) => {
      const globalMm = new MemoryManager({ baseDir: base });
      globalMm.save({
        name: "grep-first",
        description: "grep before dead-code",
        type: "feedback",
        content: "SECRET-BODY-GLOBAL",
      });

      const projDir = "/tmp/some/project";
      const projMm = new MemoryManager({ baseDir: base, projectDir: projDir });
      projMm.save({
        name: "uses-worktree",
        description: "this repo uses worktrees",
        type: "project",
        content: "SECRET-BODY-PROJECT",
      });
      const projDreamMm = new MemoryManager({ baseDir: base, projectDir: projDir, scope: "dream" });
      projDreamMm.save({
        name: "morning-briefing-structure",
        description: "preferred briefing sections",
        type: "feedback",
        content: "SECRET-BODY-DREAM",
      });

      const idx = injectionText({ projectDir: projDir, baseDir: base });
      expect(idx).toContain("Global memories");
      expect(idx).toContain("grep-first");
      expect(idx).toContain('[scope="user" location="global" type="feedback"] grep-first');
      expect(idx).toContain("Project memories");
      expect(idx).toContain("uses-worktree");
      expect(idx).toContain(
        '[scope="dream" location="project" type="feedback"] morning-briefing-structure',
      );
      // bodies must NOT be inlined — that's the whole point of the two-layer design
      expect(idx).not.toContain("SECRET-BODY-GLOBAL");
      expect(idx).not.toContain("SECRET-BODY-PROJECT");
      expect(idx).not.toContain("SECRET-BODY-DREAM");
      // it should instruct the model to MemoryRead
      expect(idx).toContain("MemoryRead");
      expect(idx).toContain("copy both values exactly");
      expect(idx).toContain("do not repeat the same call");
    });
  });

  it("with no projectDir, shows only global memories", () => {
    withBase((base) => {
      const globalMm = new MemoryManager({ baseDir: base });
      globalMm.save({ name: "g", description: "global lesson", type: "feedback", content: "x" });
      const idx = injectionText({ baseDir: base });
      expect(idx).toContain("Global memories");
      expect(idx).not.toContain("Project memories");
    });
  });

  it("returns empty string when there are no memories", () => {
    withBase((base) => {
      expect(injectionText({ projectDir: "/tmp/p", baseDir: base })).toBe("");
    });
  });

  it("currentProjectOnly trims global project/dream records about other projects", () => {
    withBase((base) => {
      const projDir = "/tmp/current/project";
      const globalMm = new MemoryManager({ baseDir: base });
      globalMm.save({
        name: "general-lesson",
        description: "applies everywhere",
        type: "feedback",
        content: "x",
      });
      globalMm.save({
        name: "other-repo-fact",
        description: "about some other repo",
        type: "project",
        content: "x",
      });
      globalMm.save({
        name: "this-repo-promoted",
        description: "promoted from the current project",
        type: "project",
        content: "x",
        originProjects: [projDir],
      });
      const globalDream = new MemoryManager({ baseDir: base, scope: "dream" });
      globalDream.save({
        name: "dream-consolidated",
        description: "cross-project dream note",
        type: "user",
        content: "x",
      });
      const projMm = new MemoryManager({ baseDir: base, projectDir: projDir });
      projMm.save({
        name: "current-repo-fact",
        description: "this repo's own fact",
        type: "project",
        content: "x",
      });

      const trimmed = injectionText({
        projectDir: projDir,
        baseDir: base,
        currentProjectOnly: true,
      });
      expect(trimmed).toContain("general-lesson");
      expect(trimmed).toContain("this-repo-promoted");
      expect(trimmed).toContain("current-repo-fact");
      expect(trimmed).not.toContain("other-repo-fact");
      expect(trimmed).not.toContain("dream-consolidated");

      // The trim is opt-in — the default index still carries everything.
      const full = injectionText({ projectDir: projDir, baseDir: base });
      expect(full).toContain("other-repo-fact");
      expect(full).toContain("dream-consolidated");
    });
  });
});

function injectionText(
  options: Parameters<typeof MemoryManager.buildInjectionIndexParts>[0],
): string {
  const parts = MemoryManager.buildInjectionIndexParts(options);
  return parts ? joinContextListParts(parts) : "";
}

it("approving a pending ID removes only that project's candidate with the same name", () => {
  withBase((baseDir) => {
    const pending = new MemoryManager({ baseDir, scope: "pending" });
    for (const id of ["first", "second"]) {
      pending.save({
        id,
        name: "same",
        description: id,
        type: "feedback",
        content: id,
        origin: "dream",
        originProject: join(baseDir, id),
      });
    }
    const [other, chosen] = pending.loadAll();
    expect(pending.approvePending(chosen!.id!)).toBeTruthy();
    expect(pending.loadAll().map((m) => m.id)).toEqual([other!.id]);
    expect(new MemoryManager({ baseDir, scope: "dream" }).loadAll()[0]?.content).toBe(
      chosen!.content,
    );
  });
});
