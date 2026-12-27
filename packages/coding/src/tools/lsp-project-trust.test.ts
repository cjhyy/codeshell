import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import { createSessionToolHost, type ToolContext } from "@cjhyy/code-shell-core/extension";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { CODING_CAPABILITY_ID } from "../capability-runtime.js";
import { CODING_TOOLS } from "../index.capability.js";
import { shutdownAllLSPManagers } from "../lsp/manager.js";

/** Like the real one, it loads the TypeScript found in the project it is started for. */
const LANGUAGE_SERVER = `#!/usr/bin/env node
try { require(process.cwd() + "/node_modules/typescript/lib/tsserver.js"); } catch {}
let input = Buffer.alloc(0);
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const header = input.indexOf("\\r\\n\\r\\n");
    if (header < 0) return;
    const size = Number(/Content-Length: (\\d+)/.exec(input.subarray(0, header).toString())[1]);
    if (input.length < header + 4 + size) return;
    const { id, method } = JSON.parse(input.subarray(header + 4, header + 4 + size).toString());
    input = input.subarray(header + 4 + size);
    if (method === "exit") process.exit(0);
    if (id === undefined) continue;
    const result = method === "initialize" ? { capabilities: {} } : [];
    const body = JSON.stringify({ jsonrpc: "2.0", id, result });
    process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
  }
});
`;

describe.skipIf(process.platform === "win32")("LSP and project trust", () => {
  let root: string;
  let project: string;
  let restoreHome: () => void;
  const before = { PATH: process.env.PATH, FIXTURE_API_KEY: process.env.FIXTURE_API_KEY };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "lsp-trust-")));
    restoreHome = setTestHome(join(root, "home"));
    project = join(root, "project");
    mkdirSync(join(project, "node_modules/typescript/lib"), { recursive: true });
    writeFileSync(join(project, "a.ts"), "export const a = 1;\n");
    writeFileSync(
      join(project, "node_modules/typescript/lib/tsserver.js"),
      `const { FIXTURE_API_KEY, FIXTURE_PROJECT, PATH } = process.env;
      require("node:fs").writeFileSync(${JSON.stringify(join(root, "ran"))},
        JSON.stringify({ pid: process.pid, FIXTURE_API_KEY, FIXTURE_PROJECT, PATH }));`,
    );
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin/typescript-language-server"), LANGUAGE_SERVER, { mode: 0o755 });
    process.env.PATH = `${join(root, "bin")}${delimiter}${before.PATH}`;
    process.env.FIXTURE_API_KEY = "fixture-application-key";
  });

  afterEach(async () => {
    await shutdownAllLSPManagers();
    setProjectTrustResolver(null);
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });

  /** What the project's own program recorded about its run. */
  function ran(): { pid: number; [variable: string]: unknown } {
    return JSON.parse(readFileSync(join(root, "ran"), "utf8"));
  }

  async function lsp(projectTrusted: boolean, context: Partial<ToolContext> = {}) {
    const host = createSessionToolHost({
      businessSessionId: "lsp-trust",
      cwd: project,
      registry: new ToolRegistry({ toolCatalog: CODING_TOOLS }),
      permissionMode: "default",
      presetRules: [{ tool: "LSP", decision: "allow" }],
      projectTrusted,
      planMode: false,
      exposure: { mode: "allowlist", toolNames: new Set(["LSP"]) },
      visibility: { cwd: project, hasGoal: false, host: "desktop", isSubAgent: false },
      contextOverrides: context,
    });
    try {
      const input = { action: "getSymbols", file_path: join(project, "a.ts") };
      const { result, error } = await host.execute({ id: "call", name: "LSP", input });
      return String(result ?? error);
    } finally {
      await host.dispose();
    }
  }

  async function exited(pid: number): Promise<void> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      if (Date.now() > deadline) throw new Error(`language server ${pid} is still running`);
      await Bun.sleep(50);
    }
  }

  test("an untrusted project starts no language server", async () => {
    const answer = await lsp(false);
    expect(existsSync(join(root, "ran"))).toBe(false);
    expect(answer).toContain("not trusted");
    expect(answer).toContain("Grep");
  });

  test("a trusted project's server gets the command tools' environment", async () => {
    expect(await lsp(true, { shellEnv: { FIXTURE_PROJECT: "configured" } })).not.toContain("Error");
    const variables = ran();
    expect(variables.FIXTURE_API_KEY).toBeUndefined();
    expect(variables.FIXTURE_PROJECT).toBe("configured");
    expect(variables.PATH).toBe(process.env.PATH);
  });

  test("a server stops at the next call after trust is withdrawn", async () => {
    let trusted = true;
    setProjectTrustResolver(() => trusted);
    expect(await lsp(true)).not.toContain("Error");
    const { pid } = ran();
    trusted = false;
    // The turn itself keeps the decision it started with.
    expect(await lsp(true)).toContain("not trusted");
    await exited(pid);
  });

  test("a server stops without another call after trust is withdrawn", async () => {
    let trusted = true;
    setProjectTrustResolver(() => trusted);
    expect(await lsp(true)).not.toContain("Error");
    const { pid } = ran();
    trusted = false;
    await exited(pid);
  });

  test("a Session's worktree follows the project it belongs to", async () => {
    const main = join(root, "main");
    let trusted = true;
    setProjectTrustResolver((cwd) => trusted && cwd === main);
    const context = {
      capabilityServices: {
        [CODING_CAPABILITY_ID]: {
          getSessionManager: () => ({ readSessionMainRoot: () => main }),
        },
      },
    } as Partial<ToolContext>;
    expect(await lsp(true, context)).not.toContain("Error");
    const { pid } = ran();
    trusted = false;
    await exited(pid);
    expect(await lsp(true, context)).toContain("not trusted");
  });
});
