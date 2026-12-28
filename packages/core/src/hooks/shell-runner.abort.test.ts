import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runPluginCommandHook } from "../plugins/pluginCommandHook.js";
import { runShellHook } from "./shell-runner.js";

describe("runShellHook abort propagation", () => {
  it("settles immediately when an in-flight hook is aborted", async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = runShellHook(
      { event: "on_turn_start", command: "sleep 5", timeout_ms: 10_000 },
      { eventName: "on_turn_start", data: { signal: controller.signal } },
    );
    setTimeout(() => controller.abort(), 30);

    await expect(pending).resolves.toEqual({});
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });
});

describe.skipIf(process.platform === "win32")("hook process groups", () => {
  for (const source of ["user", "plugin"]) {
    it.each(["abort", "timeout"])(`${source} hook stops the program behind its shell on %s`, async (reason) => {
      const dir = mkdtempSync(join(tmpdir(), "hook-stop-"));
      const controller = new AbortController();
      try {
        const file = join(dir, "progress");
        const script = join(dir, "task.cjs");
        writeFileSync(script, `
          const fs = require("node:fs");
          process.on("SIGTERM", () => {});
          const file = __dirname + "/progress";
          fs.writeFileSync(file, "x");
          setInterval(() => {
            if (!fs.existsSync(file)) process.exit(0);
            fs.appendFileSync(file, "x");
          }, 25);
          setTimeout(() => process.exit(0), 15000);
        `);
        const command = `node '${script.replaceAll("'", "'\\''")}'; :`;
        const timeout = reason === "timeout" ? 2_500 : 15_000;
        const ctx = { eventName: "post_tool_use", data: { toolName: "Edit" } } as const;
        const pending = source === "user"
          ? runShellHook({ event: "post_tool_use", command, timeout_ms: timeout }, ctx, controller.signal)
          : runPluginCommandHook({
              command, installPath: dir, dataPath: join(dir, "data"), pluginKey: "fixture@test", timeoutMs: timeout,
            }, ctx, controller.signal);
        const deadline = Date.now() + 8_000;
        while (!existsSync(file) && Date.now() < deadline) await delay(25);
        expect(existsSync(file)).toBe(true);
        if (reason === "abort") controller.abort();
        await expect(pending).resolves.toEqual({});
        const before = statSync(file).size;
        await delay(250);
        expect(statSync(file).size).toBe(before);
      } finally {
        controller.abort();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
