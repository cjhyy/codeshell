import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** The real worker entry point in its own process, with its own HOME and data root. */
test("a worker starts with a damaged task file, leaves it alone and uses it once repaired", async () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "stdio-cron-")));
  const home = join(fixture, "home");
  const dataRoot = join(fixture, "worker-data");
  const file = join(dataRoot, "cron.json");
  mkdirSync(join(home, ".code-shell"), { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(
    join(home, ".code-shell", "settings.json"),
    JSON.stringify({
      credentials: [
        {
          id: "fixture-key",
          catalogId: "deepseek",
          apiKey: "fixture-key",
          baseUrl: "http://127.0.0.1:9/v1",
        },
      ],
      modelConnections: [
        {
          id: "fixture-model",
          catalogId: "deepseek",
          tag: "text",
          model: "deepseek-v4-flash",
          credentialId: "fixture-key",
        },
      ],
      defaults: { text: "fixture-model" },
    }),
  );
  const row = (id: string) => ({
    id,
    name: id,
    schedule: "1d",
    prompt: "report",
    enabled: true,
    runCount: 0,
    createdAt: 1,
  });
  const saved = JSON.stringify({ version: 1, jobs: [row("daily"), row("weekly")] });
  const damaged = saved.slice(0, -20);
  writeFileSync(file, damaged);

  const source = (path: string) =>
    JSON.stringify(pathToFileURL(resolve(import.meta.dir, path)).href);
  const result = join(fixture, "result.json");
  const probe = join(fixture, "probe.ts");
  writeFileSync(
    probe,
    `
import { readFileSync, writeFileSync } from "node:fs";
const file = ${JSON.stringify(file)};
await import(${source("../agent-server-stdio.ts")});
const { cronDeleteTool, cronListTool } = await import(${source("../../tool-system/builtin/cron.ts")});
const report = (error) => "Error: " + error.message;
const use = async () => ({
  remove: await cronDeleteTool({ jobId: "daily" }).catch(report),
  list: await cronListTool({}).catch(report),
  file: readFileSync(file, "utf8"),
});
const whileDamaged = await use();
writeFileSync(file, ${JSON.stringify(saved)});
const repaired = await use();
writeFileSync(${JSON.stringify(result)}, JSON.stringify({ whileDamaged, repaired }));
process.emit("SIGTERM");
`,
  );
  const child = spawn(process.execPath, [probe], {
    cwd: fixture,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      AGENT_CWD: fixture,
      CODE_SHELL_DATA_ROOT: dataRoot,
      CODE_SHELL_CAPABILITY_MODULES: "",
    },
    stdio: ["pipe", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  try {
    const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
    const code = await new Promise((done) => child.on("exit", done));
    clearTimeout(timer);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    const seen = JSON.parse(readFileSync(result, "utf8"));
    expect(seen.whileDamaged.file).toBe(damaged);
    expect(seen.whileDamaged.list).toContain("cron.json is damaged");
    expect(seen.whileDamaged.remove).toContain("cron.json is damaged");
    expect(seen.repaired.remove).toContain("deleted");
    expect(seen.repaired.list).toContain("weekly");
    expect(seen.repaired.list).not.toContain("daily");
  } finally {
    child.kill("SIGKILL");
    rmSync(fixture, { recursive: true, force: true });
  }
}, 30_000);
