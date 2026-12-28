import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteAgent, listAgents, readAgentBody, saveAgent } from "./agents-service.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codeshell-agent-save-"));
  roots.push(root);
  return root;
}

test("an agent linked outside the readable roots is skipped without hiding the others", async () => {
  const cwd = await projectRoot();
  const outside = await projectRoot();
  const text = (name: string) => `---\nname: ${name}\ndescription: ${name}\n---\nPrompt\n`;
  const dir = join(cwd, ".code-shell", "agents");
  await mkdir(dir, { recursive: true });
  await fs.writeFile(join(dir, "kept.md"), text("kept"));
  await fs.writeFile(join(outside, "linked.md"), text("linked"));
  await symlink(join(outside, "linked.md"), join(dir, "linked.md"));

  const project = listAgents(cwd).filter((agent) => agent.source === "project");
  expect(project.map((agent) => agent.name)).toEqual(["kept"]);
});

describe("saveAgent atomic writes", () => {
  test("an edit re-reads the listed file and preserves hidden limits and an empty tool list", async () => {
    const cwd = await projectRoot();
    const dir = join(cwd, ".code-shell", "agents", "reviewers");
    await mkdir(dir, { recursive: true });
    const target = join(dir, "original-file.md");
    const raw = [
      "---",
      "name: 审查A",
      "description: before",
      "tools: []",
      "mcp: []",
      "skills: [audit]",
      "sandbox: auto",
      "codex_role: strict",
      "custom: { keep: true }",
      "---",
      "Original prompt",
      "",
    ].join("\n");
    await fs.writeFile(target, raw);
    const original = listAgents(cwd).find((row) => row.name === "审查A")!;
    await fs.writeFile(
      target,
      raw.replace("audit", "updated").replace("Original prompt", "New prompt"),
    );
    const edit = { name: original.name, filePath: original.filePath, fields: ["description"] };
    await saveAgent({ ...original, description: "after", edit }, { scope: "project", cwd });
    const next = listAgents(cwd).find((row) => row.name === original.name);
    expect(next).toMatchObject({
      description: "after",
      tools: [],
      skills: ["updated"],
      sandbox: "auto",
      mcp: [],
      systemPrompt: "New prompt",
    });
    const saved = await readFile(target, "utf8");
    expect(saved).toContain("codex_role: strict");
    expect(saved).toContain("keep: true");
    expect(await readdir(dir)).toEqual(["original-file.md"]);
    await fs.writeFile(target, "---\ninvalid: [");
    await expect(saveAgent({ ...original, edit }, { scope: "project", cwd })).rejects.toThrow();
    expect(await readFile(target, "utf8")).toBe("---\ninvalid: [");
  });

  test("Unicode names survive creation, collisions and a safe rename and delete", async () => {
    const cwd = await projectRoot();
    const opts = { scope: "project" as const, cwd };
    const create = (name: string) =>
      saveAgent({ name, description: "role", systemPrompt: name }, opts);
    const a = await create("A");
    const review = await create("审查A");
    const first = await create("前端 reviewer");
    const second = await create("后端 reviewer");
    expect(first.filePath).not.toBe(second.filePath);
    const edit = { name: first.name, filePath: first.filePath, fields: ["name"] };
    await expect(create("前端-reviewer")).rejects.toThrow(/前端 reviewer/);
    await expect(saveAgent({ ...first, name: second.name, edit }, opts)).rejects.toThrow();
    expect(await readFile(first.filePath, "utf8")).toContain("前端 reviewer");
    expect(await readFile(second.filePath, "utf8")).toContain("后端 reviewer");
    const renamed = await saveAgent({ ...first, name: "纯中文", edit }, opts);
    expect(renamed.name).toBe("纯中文");
    await expect(fs.stat(first.filePath)).rejects.toThrow();
    await expect(deleteAgent(review.name, { ...opts, filePath: a.filePath })).rejects.toThrow();
    await deleteAgent(review.name, { ...opts, filePath: review.filePath });
    expect(await readFile(a.filePath, "utf8")).toContain("name: A");
    await expect(fs.stat(review.filePath)).rejects.toThrow();
    expect(listAgents(cwd).some((row) => row.name === "纯中文")).toBe(true);
  });

  test("a new role becomes readable only after its temporary name is removed", async () => {
    const cwd = await projectRoot();
    const target = join(cwd, ".code-shell", "agents", "writer.md");
    let readableDuringCleanup: boolean | undefined;
    const remove = fs.rm;
    const cleanup = spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (String(path).endsWith(".tmp")) {
        readableDuringCleanup = await readAgentBody(target).then(
          () => true,
          () => false,
        );
      }
      return remove(path, options);
    });
    try {
      const row = await saveAgent(
        { name: "writer", description: "role", systemPrompt: "draft" },
        { scope: "project", cwd },
      );
      expect(readableDuringCleanup).toBe(false);
      expect(await readAgentBody(row.filePath)).toContain("draft");
    } finally {
      cleanup.mockRestore();
    }
  });

  test("two concurrent creates cannot replace an existing definition", async () => {
    const cwd = await projectRoot();
    const results = await Promise.allSettled(
      ["one", "two"].map((description) =>
        saveAgent(
          { name: "same", description, systemPrompt: description },
          { scope: "project", cwd },
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await readdir(join(cwd, ".code-shell", "agents"))).toEqual(["same.md"]);
  });

  test("a file replaced while committing is preserved on both edit and delete", async () => {
    const cwd = await projectRoot();
    const opts = { scope: "project" as const, cwd };
    const row = await saveAgent(
      { name: "first", description: "active", systemPrompt: "prompt" },
      opts,
    );
    const change = () =>
      fs.writeFile(row.filePath, "---\nname: first\ndescription: changed\n---\nincoming");
    await expect(saveAgent({ ...row, edit: row }, opts, change)).rejects.toThrow(/changed/);
    await expect(
      deleteAgent(row.name, { ...opts, filePath: row.filePath }, async () => {
        await fs.rename(row.filePath, row.filePath + ".backup");
        await change();
      }),
    ).rejects.toThrow(/changed/);
    expect(await readFile(row.filePath, "utf8")).toContain("incoming");
  });

  test("a revoked document cannot replace or delete an active role", async () => {
    const cwd = await projectRoot();
    const scope = { scope: "project" as const, cwd };
    const original = { name: "reviewer", description: "Original", systemPrompt: "Review" };
    const row = await saveAgent(original, scope);
    const denied = async () => {
      throw Error("Document write was revoked");
    };
    await expect(
      saveAgent({ ...original, description: "New", edit: row }, scope, denied),
    ).rejects.toThrow("revoked");
    await expect(
      deleteAgent(original.name, { ...scope, filePath: row.filePath }, denied),
    ).rejects.toThrow("revoked");
    expect(await readFile(row.filePath, "utf8")).toContain("Original");
    expect(await readdir(join(cwd, ".code-shell", "agents"))).toEqual(["reviewer.md"]);
  });

  test("keeps the next same-agent write queued until replacement registration finishes", async () => {
    const cwd = await projectRoot();
    const edit = await saveAgent(
      { name: "reviewer", description: "initial", systemPrompt: "initial" },
      { scope: "project", cwd },
    );
    const realpath = fs.realpath;
    const writeFile = fs.writeFile;
    const rename = fs.rename;
    let rootsResolved = 0;
    let writes = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstRename!: () => void;
    const firstReachedRename = new Promise<void>((resolve) => (firstRename = resolve));
    let secondRoot!: () => void;
    const secondRootResolved = new Promise<void>((resolve) => (secondRoot = resolve));
    const rootRead = spyOn(fs, "realpath").mockImplementation(async (...args) => {
      const result = await realpath(...args);
      if (args[0] === cwd && ++rootsResolved === 2) secondRoot();
      return result;
    });
    const writesStarted = spyOn(fs, "writeFile").mockImplementation((...args) => {
      writes++;
      return writeFile(...args);
    });
    const replacement = spyOn(fs, "rename").mockImplementationOnce(async (...args) => {
      firstRename();
      await firstGate;
      return rename(...args);
    });
    replacement.mockImplementation(rename);
    const saves: ReturnType<typeof saveAgent>[] = [];
    try {
      saves.push(
        saveAgent(
          { edit, name: "reviewer", description: "first", systemPrompt: "first" },
          { scope: "project", cwd },
        ),
      );
      await firstReachedRename;
      saves.push(
        saveAgent(
          { edit, name: "reviewer", description: "second", systemPrompt: "second" },
          { scope: "project", cwd },
        ),
      );
      await secondRootResolved;
      // Root validation has finished. Drain its promise continuations before
      // checking that the second save cannot enter the replacement operation.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(writes).toBe(1);
      releaseFirst();
      const results = await Promise.all(saves);
      expect(writes).toBe(2);
      expect(await readAgentBody(results[1].filePath)).toContain("second");
    } finally {
      releaseFirst();
      await Promise.allSettled(saves);
      rootRead.mockRestore();
      writesStarted.mockRestore();
      replacement.mockRestore();
    }
  });

  test("concurrent saves of one agent both complete and leave one intact definition", async () => {
    const cwd = await projectRoot();
    const edit = await saveAgent(
      { name: "reviewer", description: "initial", systemPrompt: "initial" },
      { scope: "project", cwd },
    );
    const definitions = [
      {
        name: "reviewer",
        description: "first complete definition",
        systemPrompt: "A".repeat(32_000),
      },
      {
        name: "reviewer",
        description: "second complete definition",
        systemPrompt: "B".repeat(32_000),
      },
    ];

    const summaries = await Promise.all(
      definitions.map((definition) =>
        saveAgent({ ...definition, edit }, { scope: "project", cwd }),
      ),
    );

    const agentDir = join(cwd, ".code-shell", "agents");
    const saved = await readFile(join(agentDir, "reviewer.md"), "utf8");
    const isFirst =
      saved.includes("first complete definition") && saved.includes("A".repeat(1_000));
    const isSecond =
      saved.includes("second complete definition") && saved.includes("B".repeat(1_000));
    expect(isFirst || isSecond).toBe(true);
    for (const summary of summaries) expect(await readAgentBody(summary.filePath)).toBe(saved);
    expect((await readdir(agentDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("a failed replacement releases the next save of the same agent", async () => {
    const cwd = await projectRoot();
    const edit = await saveAgent(
      { name: "reviewer", description: "initial", systemPrompt: "initial" },
      { scope: "project", cwd },
    );
    const rename = fs.rename;
    const replacement = spyOn(fs, "rename").mockImplementationOnce(async () => {
      throw new Error("injected replacement failure");
    });
    replacement.mockImplementation(rename);
    try {
      const results = await Promise.allSettled([
        saveAgent(
          { edit, name: "reviewer", description: "first", systemPrompt: "first" },
          { scope: "project", cwd },
        ),
        saveAgent(
          { edit, name: "reviewer", description: "second", systemPrompt: "second" },
          { scope: "project", cwd },
        ),
      ]);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
      const completed = results.find((result) => result.status === "fulfilled");
      expect(completed?.status).toBe("fulfilled");
      if (completed?.status !== "fulfilled") throw new Error("queued save did not complete");
      expect(await readAgentBody(completed.value.filePath)).toContain(completed.value.systemPrompt);
      expect((await readdir(join(cwd, ".code-shell", "agents"))).sort()).toEqual(["reviewer.md"]);
    } finally {
      replacement.mockRestore();
    }
  });

  test("removes its unique temp file when replacement fails", async () => {
    const cwd = await projectRoot();
    const target = join(cwd, ".code-shell", "agents", "reviewer.md");
    await mkdir(target, { recursive: true });

    await expect(
      saveAgent(
        { name: "reviewer", description: "cannot replace a directory", systemPrompt: "review" },
        { scope: "project", cwd },
      ),
    ).rejects.toBeDefined();
    expect(
      (await readdir(join(cwd, ".code-shell", "agents"))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  test("rejects a project agents directory symlink that escapes the project", async () => {
    const cwd = await projectRoot();
    const outside = await projectRoot();
    await mkdir(join(cwd, ".code-shell"), { recursive: true });
    await symlink(outside, join(cwd, ".code-shell", "agents"));

    await expect(
      saveAgent(
        { name: "escape", description: "must stay local", systemPrompt: "review" },
        { scope: "project", cwd },
      ),
    ).rejects.toThrow(/escapes the project/i);
    await expect(readFile(join(outside, "escape.md"), "utf8")).rejects.toBeDefined();
  });

  test("rejects unbounded definitions before writing", async () => {
    const cwd = await projectRoot();
    await expect(
      saveAgent(
        { name: "huge", description: "ok", systemPrompt: "x".repeat(1024 * 1024 + 1) },
        { scope: "project", cwd },
      ),
    ).rejects.toThrow(/unbounded/i);
  });
});
