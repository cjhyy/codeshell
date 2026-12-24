import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const host = join(import.meta.dir, "__fixtures__", "node-host.mjs");

test("a plain Node Host runs a Mimi turn and restores her state after a restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-mimi-host-"));
  try {
    const start = async (clientMessageId: string) =>
      JSON.parse(
        (
          await promisify(execFile)("node", [host, root, clientMessageId], {
            env: { ...process.env, HOME: root, CODE_SHELL_HOME: root },
          })
        ).stdout,
      );
    const first = await start("message-1");
    expect(first).toMatchObject({
      electron: null,
      restored: { memories: [], rules: 0 },
      reply: { ok: true, type: "chat", result: { text: "scripted reply" } },
      runs: [{ method: "agent/run", sessionId: first.petSessionId, task: "hello" }],
    });
    const second = await start("message-2");
    expect(second).toMatchObject({
      petSessionId: first.petSessionId,
      restored: { memories: ["likes short reports"], rules: 1 },
      reply: { ok: true },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
