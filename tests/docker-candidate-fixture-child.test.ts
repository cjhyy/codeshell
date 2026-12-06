import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const node = Bun.which("node")!;
const exec = promisify(execFile);

for (const correctParent of [true, false]) {
  test(`a detached Node child ${correctParent ? "is handed off after startup proof" : "is rejected with a different parent"}`, async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "candidate-fixture-child-")));
    const entry = join(dir, "entry.mjs");
    const receipt = join(dir, "receipt.jsonl");
    const launcher = join(dir, "launcher.mjs");
    const helper = new URL("../scripts/docker-candidate-fixture-child.mjs", import.meta.url).href;
    const policyHash = "a".repeat(64);
    try {
      writeFileSync(receipt, "");
      writeFileSync(
        entry,
        `
        import { createHash } from "node:crypto";
        import { appendFileSync } from "node:fs";
        await new Promise((resolve) => setTimeout(resolve, 100));
        const row = {
          event: "pre-core", pid: process.pid, ppid: process.ppid + ${correctParent ? 0 : 1},
          policyHash: process.env.CODESHELL_DOCKER_CANDIDATE_CONFIG_HASH,
          argvHash: createHash("sha256").update(JSON.stringify(process.argv.slice(1))).digest("hex"),
        };
        appendFileSync(${JSON.stringify(receipt)}, JSON.stringify(row) + "\\n");
        setTimeout(() => {}, 2500);
      `,
      );
      writeFileSync(
        launcher,
        `
        import { once } from "node:events";
        import { openSync } from "node:fs";
        import { startDetachedCandidateNode } from ${JSON.stringify(helper)};
        const output = openSync(${JSON.stringify(join(dir, "output"))}, "w");
        const child = await startDetachedCandidateNode(
          ${JSON.stringify(entry)}, output, ${JSON.stringify(receipt)}, ${correctParent ? 2500 : 800},
        );
        const closed = once(child, "exit");
        child.ref();
        child.kill("SIGKILL");
        await closed;
        console.log(JSON.stringify({ pid: child.pid, ppid: process.pid }));
      `,
      );
      const start = exec(node, [launcher], {
        timeout: 5_000,
        env: { ...process.env, CODESHELL_DOCKER_CANDIDATE_CONFIG_HASH: policyHash },
      });
      if (correctParent) {
        const { stdout } = await start;
        expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({
          ...JSON.parse(stdout),
          policyHash,
        });
      } else {
        await expect(start).rejects.toThrow("Fixture child preload proof timed out");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
