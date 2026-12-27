import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInProcessTransport, createIpcCredentialAccess } from "@cjhyy/code-shell-core";
import {
  buildCredentialSnapshot,
  resolveCredentialValueForWorker,
} from "./credential-access-service.js";
import { WorkerCredentialInputs } from "./worker-credential-inputs.js";

let root: string;
let healthy: string;
let damaged: string;
let previousHome: string | undefined;
let close = () => {};

const token = (id: string, value: string) => ({
  id,
  type: "token",
  label: id,
  secret: value,
  exposeAsEnv: `${id.toUpperCase()}_TOKEN`,
});
const store = (...credentials: unknown[]) => JSON.stringify({ version: 1, credentials });
const file = (folder: string) => join(folder, ".code-shell", "credentials.json");
function write(folder: string, content: string) {
  mkdirSync(join(folder, ".code-shell"), { recursive: true });
  writeFileSync(file(folder), content);
}

beforeEach(() => {
  previousHome = process.env.HOME;
  root = mkdtempSync(join(tmpdir(), "credential-snapshot-"));
  const home = join(root, "home");
  healthy = join(root, "healthy");
  damaged = join(root, "damaged");
  for (const folder of [home, healthy, damaged]) mkdirSync(folder);
  process.env.HOME = home;
  write(home, store(token("shared", "user-value")));
  write(healthy, store(token("own", "healthy-value")));
});
afterEach(() => {
  close();
  close = () => {};
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

/** The one worker that serves both projects, reached the way the Desktop bridge reaches it. */
async function worker() {
  const [main, child] = createInProcessTransport();
  close = () => {
    main.close();
    child.close();
  };
  const access = createIpcCredentialAccess(child);
  main.onMessage((message) => {
    if (!("method" in message) || !("id" in message)) return;
    void resolveCredentialValueForWorker(message.params as never, () => {}).then(
      (result) => main.send({ jsonrpc: "2.0", id: message.id!, result }),
      (error: Error) =>
        main.send({
          jsonrpc: "2.0",
          id: message.id!,
          error: { code: -32603, message: error.message },
        }),
    );
  });
  await new WorkerCredentialInputs().publish(
    1,
    () => buildCredentialSnapshot([healthy, damaged], 1, true),
    () => 1,
    (line) => {
      main.send(JSON.parse(line));
      return true;
    },
  );
  const seen = (cwd: string, scope: "full" | "project" = "full") => {
    const { credentials, readable } = access.listMaskedWithStatus!(cwd, scope);
    return { ids: credentials.map(({ id }) => id), readable, env: access.envExposures(cwd, scope) };
  };
  const value = (cwd: string, id: string) =>
    access.resolveValue!({ cwd, id, scope: "full", purpose: "use" });
  return { seen, value };
}

test.each<[string, () => void]>([
  ["invalid JSON", () => write(damaged, "<<<<<<< ours")],
  ["no version", () => write(damaged, JSON.stringify({ credentials: [] }))],
  [
    "a linked file",
    () => {
      write(damaged, store());
      rmSync(file(damaged));
      symlinkSync(file(healthy), file(damaged));
    },
  ],
  [
    "a linked folder",
    () => symlinkSync(join(healthy, ".code-shell"), join(damaged, ".code-shell")),
  ],
])("a project whose credentials are %s affects only its own Sessions", async (_kind, damage) => {
  damage();
  const { seen, value } = await worker();
  expect(seen(healthy)).toEqual({
    ids: ["shared", "own"],
    readable: true,
    env: { SHARED_TOKEN: "user-value", OWN_TOKEN: "healthy-value" },
  });
  expect(await value(healthy, "shared")).toBe("user-value");

  // The user's record may be one this project replaces, so it is listed but never handed out.
  expect(seen(damaged)).toEqual({ ids: ["shared"], readable: false, env: {} });
  expect(seen(damaged, "project")).toEqual({ ids: [], readable: false, env: {} });
  await expect(value(damaged, "shared")).rejects.toThrow(join(damaged, ".code-shell"));
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a project folder this user cannot write keeps its own credentials",
  async () => {
    write(damaged, store(token("shared", "project-value")));
    chmodSync(join(damaged, ".code-shell"), 0o555);
    chmodSync(damaged, 0o555);
    try {
      const { seen, value } = await worker();
      expect(seen(healthy).readable).toBe(true);
      expect(seen(damaged)).toEqual({
        ids: ["shared"],
        readable: true,
        env: { SHARED_TOKEN: "project-value" },
      });
      expect(await value(damaged, "shared")).toBe("project-value");
    } finally {
      chmodSync(damaged, 0o755);
      chmodSync(join(damaged, ".code-shell"), 0o755);
    }
  },
);
