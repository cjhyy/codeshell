import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ChatSessionManager } from "../../protocol/chat-session-manager.js";
import {
  agentOutputDir,
  agentOutputPath,
  writeAgentOutputFile,
  removeAgentOutputFile,
  clearAgentOutputFiles,
} from "./agent-output-file.js";

let previous: string | undefined;
let home: string;

beforeEach(async () => {
  previous = process.env.CODE_SHELL_HOME;
  home = await mkdtemp(join(tmpdir(), "agentout-"));
  process.env.CODE_SHELL_HOME = home;
});

afterEach(async () => {
  if (previous === undefined) delete process.env.CODE_SHELL_HOME;
  else process.env.CODE_SHELL_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

describe("agent-output-file", () => {
  it("resolves the path under CODE_SHELL_HOME", () => {
    expect(relative(home, agentOutputPath("agent-1"))).not.toStartWith("..");
    expect(agentOutputPath("agent-1")).toBe(join(agentOutputDir(), "agent-1.txt"));
  });

  it("sanitizes a hostile agentId so it can't escape the dir", () => {
    const p = agentOutputPath("../../etc/passwd");
    // Stays directly inside the agents dir — the separators were replaced, so
    // the basename has no path traversal even though "_.._" survives as text.
    expect(p.startsWith(agentOutputDir() + "/")).toBe(true);
    const rel = p.slice(agentOutputDir().length + 1);
    expect(rel).not.toContain("/");
  });

  it("writes the final text with a header", async () => {
    await writeAgentOutputFile("agent-7", {
      status: "completed",
      body: "the result",
      description: "do a thing",
      name: "Explore",
    });
    const text = await readFile(agentOutputPath("agent-7"), "utf8");
    expect(text).toContain("# agent agent-7 (Explore)");
    expect(text).toContain("# status: completed");
    expect(text).toContain("# task: do a thing");
    expect(text).toContain("the result");
  });

  it("overwrites on a second write", async () => {
    await writeAgentOutputFile("a", { status: "completed", body: "first" });
    await writeAgentOutputFile("a", { status: "failed", body: "second" });
    const text = await readFile(agentOutputPath("a"), "utf8");
    expect(text).toContain("second");
    expect(text).not.toContain("first");
    expect(text).toContain("# status: failed");
  });

  it("never throws on write failure (reports via onError)", async () => {
    // Point the home at a path whose parent can't be created (a file, not a dir).
    let errored = false;
    process.env.CODE_SHELL_HOME = "/dev/null/nope";
    await writeAgentOutputFile("x", {
      status: "completed",
      body: "y",
      onError: () => {
        errored = true;
      },
    });
    expect(errored).toBe(true);
  });

  it("removes a single file and clears all files", async () => {
    await writeAgentOutputFile("a", { status: "completed", body: "1" });
    await writeAgentOutputFile("b", { status: "completed", body: "2" });
    await removeAgentOutputFile("a");
    expect(await readdir(agentOutputDir())).toEqual(["b.txt"]);
    await clearAgentOutputFiles();
    expect(existsSync(agentOutputPath("b"))).toBe(false);
  });

  it("keeps the files of a process that still runs when another one shuts down", async () => {
    const other = spawn(
      process.execPath,
      [
        "-e",
        `const files = await import(${JSON.stringify(new URL("./agent-output-file.ts", import.meta.url).href)});
         await files.writeAgentOutputFile("other", { status: "completed", body: "audit result" });
         console.log(files.agentOutputPath("other"));
         setInterval(() => {}, 1000);`,
      ],
      { env: { ...process.env }, stdio: ["ignore", "pipe", "inherit"] },
    );
    const shutDown = () =>
      new ChatSessionManager({
        runtime: {} as never,
        engineFactory: () => ({}) as never,
      }).closeAllAsync();
    try {
      const [line] = (await once(other.stdout, "data")) as [Buffer];
      const kept = line.toString().trim();
      await writeAgentOutputFile("mine", { status: "completed", body: "done" });

      await shutDown();
      expect(await readFile(kept, "utf8")).toContain("audit result");
      expect(existsSync(agentOutputPath("mine"))).toBe(false);

      // Nobody else will tidy up after a process that was killed.
      other.kill("SIGKILL");
      await once(other, "exit");
      await shutDown();
      expect(existsSync(kept)).toBe(false);
    } finally {
      other.kill("SIGKILL");
    }
  });
});
