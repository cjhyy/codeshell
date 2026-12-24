import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HostBusinessCalls } from "./business-calls.js";
import { ExternalRuntimeDirectory } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { externalRuntimeSettingsOperation } from "./external-runtime-settings.js";
import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { createDesktopRuntimeLaunchResolver } from "../../main/runtime-launch-environment.js";
import type {
  RuntimeSettingsRequest,
  RuntimeSettingsSnapshot,
} from "../../shared/runtime-settings.js";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-settings-")));
  roots.push(root);
  const descriptors = join(root, "external-runtimes");
  const bin = join(root, "bin");
  mkdirSync(descriptors);
  mkdirSync(bin);
  const log = join(root, "wire.jsonl");
  const hold = join(root, "hold-version");
  const executable = join(bin, "fixture-runtime");
  writeFileSync(
    executable,
    `#!${process.execPath}
import { appendFileSync, existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
if (realpathSync(process.argv[1]) !== ${JSON.stringify(executable)}) process.exit(90);
const record = method => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ fixture: "cr7-settings", method, path: process.argv[1] }) + "\\n");
if (process.argv[2] === "--version") {
  record("--version");
  while (existsSync(${JSON.stringify(hold)})) await new Promise((resolve) => setTimeout(resolve, 10));
  console.log("synthetic 1.2.3");
  process.exit();
}
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id } = JSON.parse(line);
  record(method);
  if (method === "initialize") console.log(JSON.stringify({ id, result: { userAgent: "fixture/1.2.3" } }));
  else if (method === "model/list") console.log(JSON.stringify({ id, result: { data: [{ model: "fixture-model", displayName: "Fixture", supportsVision: false }], nextCursor: null } }));
  else if (method !== "initialized") process.exit(91);
}
`,
    { mode: 0o700 },
  );
  const file = join(descriptors, "runtime.json");
  const write = (changes: object = {}) =>
    writeFileSync(
      file,
      JSON.stringify({
        id: "fixture",
        displayName: "Fixture runtime",
        protocol: "codex-app-server",
        launch: { command: "fixture-runtime", args: ["app-server"] },
        minimumVersion: "1.0.0",
        options: ["model", "resume"],
        modelSource: "runtime",
        ...changes,
      }),
    );
  write();
  const directory = new ExternalRuntimeDirectory(root, { PATH: bin, HOME: root });
  const service = new HostBusinessCalls({
    "external-runtime/settings": externalRuntimeSettingsOperation(directory, () => true, root),
  });
  const invoke = (input: RuntimeSettingsRequest | Record<string, unknown>) =>
    service.run(
      crypto.randomUUID(),
      "external-runtime/settings",
      input,
    ) as Promise<RuntimeSettingsSnapshot>;
  const wire = () => {
    try {
      return readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  return { root, bin, file, directory, invoke, write, wire, executable, hold, log, service };
}

test("passive listing and approve execute nothing; explicit connection exercises the reviewed discovery protocol", async () => {
  const f = fixture();
  const pending = (await f.invoke({ action: "list" })).rows[0];
  expect(pending).toMatchObject({ state: "pending", id: "fixture", command: "fixture-runtime" });
  expect(pending.token).toMatch(/^[a-f0-9]{64}$/);
  await expect(f.invoke({ action: "test", token: pending.token })).rejects.toThrow();
  await expect(
    f.invoke({ action: "approve", token: pending.token, command: "/any" }),
  ).rejects.toThrow();
  const enabled = (await f.invoke({ action: "approve", token: pending.token })).rows[0];
  expect(f.wire()).toEqual([]);
  expect(enabled).toMatchObject({ state: "approved", availability: "version-unchecked" });
  const checked = await f.invoke({ action: "test", token: enabled.token });
  expect(checked.rows[0]).toMatchObject({ check: "discovery", availability: "eligible" });
  expect(f.wire().map(({ method }) => method)).toEqual([
    "--version",
    "initialize",
    "initialized",
    "model/list",
  ]);
  for (const row of f.wire())
    expect(row).toMatchObject({ fixture: "cr7-settings", path: f.executable });
  expect(JSON.stringify(checked)).not.toContain(f.bin);
});

test("changed bytes, rename, old approve, and old revoke never affect a newer review", async () => {
  const f = fixture();
  const first = (await f.invoke({ action: "list" })).rows[0];
  f.write({ displayName: "Replacement" });
  await expect(f.invoke({ action: "approve", token: first.token })).rejects.toThrow();
  const next = (await f.invoke({ action: "list" })).rows[0];
  renameSync(f.file, join(f.root, "external-runtimes", "moved.json"));
  await expect(f.invoke({ action: "approve", token: next.token })).rejects.toThrow();
  f.write();
  const seen = (await f.invoke({ action: "list" })).rows.find(
    ({ source }) => source === "runtime.json",
  );
  expect(seen?.state).toBe("invalid");
  rmSync(join(f.root, "external-runtimes", "moved.json"));
  const pending = (await f.invoke({ action: "list" })).rows[0];
  const enabled = (await f.invoke({ action: "approve", token: pending.token })).rows[0];
  const revoked = (await f.invoke({ action: "revoke", token: enabled.token })).rows[0];
  await expect(f.invoke({ action: "approve", token: pending.token })).rejects.toThrow();
  const reapproved = (await f.invoke({ action: "approve", token: revoked.token })).rows[0];
  await expect(f.invoke({ action: "revoke", token: enabled.token })).rejects.toThrow();
  expect(reapproved.token).not.toBe(enabled.token);
  expect(f.wire()).toEqual([]);
});

test("too old is unavailable in passive presentation and only encounters a version command", async () => {
  const f = fixture();
  f.write({ minimumVersion: "3.1.1", modelSource: "static", models: [{ id: "pick" }] });
  const { token } = (await f.invoke({ action: "list" })).rows[0];
  const approved = (await f.invoke({ action: "approve", token })).rows[0];
  const result = await f.invoke({ action: "test", token: approved.token });
  expect(result.rows[0]).toMatchObject({ availability: "version-too-old", version: "1.2.3" });
  expect(f.wire().map(({ method }) => method)).toEqual(["--version"]);
  expect(
    f.directory.modelPresentation("external-runtime/codex-app-server/fixture/pick", "", true),
  ).toEqual([]);
  expect(await f.directory.modelEntries("", true)).toEqual([]);
});

test("default ACP can be approved but no probe or process is allowed", async () => {
  const f = fixture();
  f.write({
    protocol: "acp",
    launch: { command: "fixture-runtime" },
    modelSource: "none",
    options: ["resume"],
  });
  const { token } = (await f.invoke({ action: "list" })).rows[0];
  const approved = (await f.invoke({ action: "approve", token })).rows[0];
  expect(approved).toMatchObject({ state: "approved", availability: "acp-isolation" });
  expect((await f.invoke({ action: "test", token: approved.token })).rows[0].availability).toBe(
    "acp-isolation",
  );
  expect(f.wire()).toEqual([]);
  const reloaded = new ExternalRuntimeDirectory(f.root, { PATH: f.bin });
  expect(reloaded.inspect()[0]).toMatchObject({ state: "approved" });
});

test("revocation and reapproval invalidate a delayed connection result from the prior grant", async () => {
  const f = fixture();
  const pending = (await f.invoke({ action: "list" })).rows[0];
  const approved = (await f.invoke({ action: "approve", token: pending.token })).rows[0];
  writeFileSync(f.hold, "");
  const result = f.invoke({ action: "test", token: approved.token }).catch((error) => error);
  const deadline = Date.now() + 3000;
  while (!existsSync(f.log) && Date.now() < deadline) await Bun.sleep(10);
  expect(f.wire().map(({ method }) => method)).toEqual(["--version"]);
  const revoked = (await f.invoke({ action: "revoke", token: approved.token })).rows[0];
  const reapproved = (await f.invoke({ action: "approve", token: revoked.token })).rows[0];
  expect(await result).toBeInstanceOf(Error);
  expect(reapproved).toMatchObject({ state: "approved", availability: "version-unchecked" });
  expect(reapproved.check).toBeUndefined();
  expect(f.wire().map(({ method }) => method)).toEqual(["--version"]);
});

test("unsafe entries never reach a version or connection process", async () => {
  const f = fixture();
  f.write({ credentials: ["OPENAI_API_KEY"] });
  const row = (await f.invoke({ action: "list" })).rows[0];
  const enabled = (await f.invoke({ action: "approve", token: row.token })).rows[0];
  expect((await f.invoke({ action: "test", token: enabled.token })).rows[0]).toMatchObject({
    availability: "credentials",
  });
  f.write({ protocol: "unrecognized" });
  expect((await f.invoke({ action: "list" })).rows[0]).toMatchObject({
    state: "invalid",
    reason: "unsupported-protocol",
  });
  await expect(f.invoke({ action: "test", token: enabled.token })).rejects.toThrow();
  expect(f.wire()).toEqual([]);
});

test("the built-in retry resolver gets its path only from the owned login fixture", async () => {
  const f = fixture();
  const shell = join(f.bin, "refresh-fixture");
  const program = join(f.bin, "codex");
  writeFileSync(program, "#!/" + "no-real-runtime\n", { mode: 0o700 });
  writeFileSync(
    shell,
    `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(f.log)}, require("node:fs").realpathSync(process.argv[1]));
console.log("PATH=" + ${JSON.stringify(f.bin)});
`,
    { mode: 0o700 },
  );
  const launch = createDesktopRuntimeLaunchResolver({
    env: { PATH: "", HOME: f.root, SHELL: shell },
  });
  const resolved = await launch(f.root, builtinExternalRuntimes.get("codex")!);
  // A real launch would be refused here before passing an unrecognized path to spawn.
  expect(realpathSync(resolved.command)).toBe(program);
  expect(resolved.env.PATH).toBe(f.bin);
  expect(readFileSync(f.log, "utf8")).toBe(shell);
});
