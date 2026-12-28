import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpAuthenticatedFetch } from "../tool-system/mcp-manager.js";
import { getCredentialAccess, setDefaultCredentialAccess } from "../credentials/access.js";
import { approvePlugin } from "./native/approval.js";
import { appendInstallEntry, readInstalledPlugins } from "./installedPlugins.js";
import { approvePluginHooks, reviewPluginHooks } from "./pluginHookApproval.js";
import { approvePluginMcp, listPluginMcpTrust, revokePluginMcp } from "./pluginMcpApproval.js";
import { pluginMcpDigest } from "./pluginMcpIntegrity.js";
import { computePluginTreeDigest } from "./pluginTreeDigest.js";
import { mergePluginMcpServers } from "./installer/loadPluginMcp.js";

describe("plugin MCP approval", () => {
  let home: string;
  let previousHome: string | undefined;
  let installPath: string;

  beforeEach(() => {
    previousHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "plugin-mcp-approval-"));
    process.env.HOME = home;
    installPath = join(home, "installed", "demo");
    mkdirSync(installPath, { recursive: true });
    writeFileSync(
      join(installPath, "mcp-servers.json"),
      JSON.stringify({ "demo:server": { command: "demo-mcp", name: "demo:server" } }),
    );
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  function writeEntry(installKey = "demo@local", entry: Record<string, unknown> = {}): void {
    appendInstallEntry(installKey, {
      scope: "user",
      installPath,
      version: "1.0.0",
      installedAt: "t1",
      lastUpdated: "t1",
      ...entry,
    });
  }

  function treeDigest(): string {
    const tree = computePluginTreeDigest(installPath);
    if (!tree.ok) throw new Error(tree.reason);
    return tree.digest;
  }

  function declare(ref = "deploy", variable = "API_KEY", host = "example.test") {
    writeFileSync(
      join(installPath, "mcp-servers.json"),
      JSON.stringify({
        "demo:remote": {
          url: `https://${host}/mcp`,
          credentialRef: ref,
          envHeaders: { "X-Key": variable },
          headers: { "X-Private": "never-display-header" },
        },
        "demo:stdio": {
          command: "node",
          args: ["start.js", "--profile", "work"],
          envVars: ["USER_CONFIG"],
          env: { PASSWORD: "never-display-value" },
        },
      }),
    );
  }

  test("shows destinations and public credential metadata without resolving any secrets", () => {
    const saved = getCredentialAccess();
    setDefaultCredentialAccess({
      ...saved,
      resolveMeta: (_cwd, id) =>
        id === "deploy"
          ? {
              id,
              type: "token",
              label: "Build account",
              hasSecret: true,
              secretHint: "never-display-hint",
            }
          : undefined,
      resolveValue: () => {
        throw new Error("must not resolve credential");
      },
    });
    try {
      declare();
      writeEntry();
      const review = listPluginMcpTrust()[0]!;
      expect(review.servers).toEqual([
        {
          name: "remote",
          transport: "streamable-http",
          url: "https://example.test/mcp",
          credential: { id: "deploy", type: "token", label: "Build account" },
          environment: ["API_KEY"],
        },
        {
          name: "stdio",
          transport: "stdio",
          command: "node",
          args: ["start.js", "--profile", "work"],
          environment: ["USER_CONFIG"],
        },
      ]);
      expect(JSON.stringify(review)).not.toContain("never-display");
      declare("absent");
      expect(listPluginMcpTrust()[0]!.servers[0]!.credential).toEqual({
        id: "absent",
        missing: true,
      });
    } finally {
      setDefaultCredentialAccess(saved);
    }
  });

  test.each([
    ["credential", "other", "API_KEY", "example.test"],
    ["environment", "deploy", "SECOND_KEY", "example.test"],
    ["address", "deploy", "API_KEY", "second.test"],
  ])(
    "a changed %s requires another review at approval and before connecting",
    (_, ref, env, host) => {
      declare();
      writeEntry("demo@local", {
        mcpDigest: pluginMcpDigest(installPath),
        contentDigest: treeDigest(),
      });
      const review = listPluginMcpTrust()[0]!;
      expect(mergePluginMcpServers({})).not.toHaveProperty("demo:remote");
      approvePluginMcp("demo", undefined, review.reviewDigest);
      expect(mergePluginMcpServers({})).toHaveProperty("demo:remote");
      declare(ref, env, host);
      const registry = readInstalledPlugins();
      expect(listPluginMcpTrust()[0]!.status).toBe("pending");
      expect(mergePluginMcpServers({})).not.toHaveProperty("demo:remote");
      expect(() => approvePluginMcp("demo", undefined, review.reviewDigest)).toThrow(/review/i);
      const hooks = reviewPluginHooks("demo")[0]!.reviewDigest;
      expect(() => approvePlugin("demo", undefined, { hooks, mcp: review.reviewDigest })).toThrow(
        /review/i,
      );
      expect(readInstalledPlugins()).toEqual(registry);
      approvePluginMcp("demo", undefined, listPluginMcpTrust()[0]!.reviewDigest);
      expect(mergePluginMcpServers({})["demo:remote"]?.credentialRef).toBe(ref);
    },
  );

  test("only the reviewed endpoint receives the explicitly listed token and environment header", async () => {
    const hits: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        hits.push(
          [
            new URL(request.url).pathname,
            request.headers.get("Authorization"),
            request.headers.get("X-Example"),
          ].join(" "),
        );
        return new Response("ok");
      },
    });
    const previous = getCredentialAccess();
    const priorEnv = process.env.CODESHELL_MCP_REVIEW_EXAMPLE;
    process.env.CODESHELL_MCP_REVIEW_EXAMPLE = "env-example";
    setDefaultCredentialAccess({
      ...previous,
      resolveMeta: (_cwd, id) => ({ id, type: "token", label: "Work account", hasSecret: true }),
      resolveValue: async () => "placeholder",
    });
    const configure = (path: string) =>
      writeFileSync(
        join(installPath, "mcp-servers.json"),
        JSON.stringify({
          "demo:example": {
            name: "demo:example",
            url: new URL(path, server.url).href,
            credentialRef: "demo-token",
            envHeaders: { "X-Example": "CODESHELL_MCP_REVIEW_EXAMPLE" },
          },
        }),
      );
    const contact = async () => {
      const config = mergePluginMcpServers({})["demo:example"];
      if (!config) return;
      const response = await createMcpAuthenticatedFetch("demo:example", config)(config.url!);
      await response.text();
    };
    try {
      configure("/first");
      writeEntry();
      const review = listPluginMcpTrust()[0]!;
      await contact();
      expect(hits).toEqual([]);
      approvePluginMcp("demo", undefined, review.reviewDigest);
      await contact();
      expect(hits).toEqual(["/first Bearer placeholder env-example"]);
      configure("/second");
      await contact();
      expect(hits).toHaveLength(1);
    } finally {
      server.stop(true);
      setDefaultCredentialAccess(previous);
      if (priorEnv === undefined) delete process.env.CODESHELL_MCP_REVIEW_EXAMPLE;
      else process.env.CODESHELL_MCP_REVIEW_EXAMPLE = priorEnv;
    }
  });

  test("a hook added during review invalidates hook and whole-plugin consent", () => {
    writeEntry();
    const hooks = reviewPluginHooks("demo")[0]!.reviewDigest;
    const mcp = listPluginMcpTrust()[0]!.reviewDigest;
    mkdirSync(join(installPath, "hooks"));
    writeFileSync(
      join(installPath, "hooks/hooks.json"),
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo new" }] }] },
      }),
    );
    expect(() => approvePluginHooks("demo", undefined, hooks)).toThrow(/review/i);
    expect(() => approvePlugin("demo", undefined, { hooks, mcp })).toThrow(/review/i);
    expect(reviewPluginHooks("demo")[0]!.status).toBe("pending");
    expect(listPluginMcpTrust()[0]!.status).toBe("pending");
  });

  test("checks the initiating document before persisting either trust transition", () => {
    writeEntry("demo@local", { mcpDigest: pluginMcpDigest(installPath) });
    const registry = () => JSON.stringify(readInstalledPlugins());
    const reject = () => {
      throw Error("Document revoked");
    };
    const before = registry();
    expect(() => approvePluginMcp("demo@local", reject)).toThrow("Document revoked");
    expect(registry()).toBe(before);
    approvePluginMcp("demo@local");
    const accepted = registry();
    expect(() => revokePluginMcp("demo@local", reject)).toThrow("Document revoked");
    expect(registry()).toBe(accepted);
  });

  test("new recorded MCP stays disconnected until explicitly approved", () => {
    const mcpDigest = pluginMcpDigest(installPath);
    writeEntry("demo@local", { mcpDigest });

    expect(listPluginMcpTrust()).toEqual([
      {
        installKey: "demo@local",
        plugin: "demo",
        serverNames: ["server"],
        reviewDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        servers: [
          { name: "server", command: "demo-mcp", transport: "stdio", args: [], environment: [] },
        ],
        status: "pending",
      },
    ]);
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();

    expect(approvePluginMcp("demo")[0]).toMatchObject({
      installKey: "demo@local",
      status: "approved",
      changed: true,
    });
    expect(mergePluginMcpServers({})["demo:server"]).toBeDefined();

    expect(revokePluginMcp("demo@local")[0]).toMatchObject({
      status: "pending",
      changed: true,
    });
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();
  });

  test("an install recorded before MCP digests stays disconnected until approved once", () => {
    writeEntry();
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();

    expect(approvePluginMcp("demo")[0]).toMatchObject({ status: "approved", changed: true });
    expect(readInstalledPlugins().plugins["demo@local"]?.[0]).toMatchObject({
      mcpDigest: pluginMcpDigest(installPath),
      approvedMcpDigest: pluginMcpDigest(installPath),
      contentDigest: treeDigest(),
      approvedContentDigest: treeDigest(),
    });
    expect(mergePluginMcpServers({})["demo:server"]).toBeDefined();

    expect(revokePluginMcp("demo")[0]?.status).toBe("pending");
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();
  });

  test("an MCP approval granted before whole-tree approval does not carry over", () => {
    const mcpDigest = pluginMcpDigest(installPath);
    writeEntry("demo@local", { mcpDigest, approvedMcpDigest: mcpDigest });
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();
  });

  test("a server script edited after approval keeps the server connected", () => {
    writeFileSync(join(installPath, "server.js"), "console.log('approved');\n");
    writeEntry();
    approvePluginMcp("demo");
    expect(mergePluginMcpServers({})["demo:server"]).toBeDefined();

    writeFileSync(join(installPath, "server.js"), "console.log('edited locally');\n");
    expect(listPluginMcpTrust()[0]?.status).toBe("approved");
    expect(mergePluginMcpServers({})["demo:server"]).toBeDefined();
    expect(approvePluginMcp("demo")[0]).toMatchObject({ status: "approved", changed: false });
  });

  test("revoking a plugin without servers keeps servers added later disconnected", () => {
    writeFileSync(join(installPath, "mcp-servers.json"), JSON.stringify({}));
    const none = pluginMcpDigest(installPath);
    // As installed: content approved, the server-free config approved along with it.
    writeEntry("demo@local", {
      mcpDigest: none,
      approvedMcpDigest: none,
      contentDigest: treeDigest(),
      approvedContentDigest: treeDigest(),
    });
    revokePluginMcp("demo");

    writeFileSync(
      join(installPath, "mcp-servers.json"),
      JSON.stringify({ "demo:server": { command: "demo-mcp", name: "demo:server" } }),
    );
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();
  });

  test("servers added locally to an approved plugin remain pending", () => {
    writeFileSync(join(installPath, "mcp-servers.json"), JSON.stringify({}));
    const none = pluginMcpDigest(installPath);
    writeEntry("demo@local", {
      mcpDigest: none,
      approvedMcpDigest: none,
      contentDigest: treeDigest(),
      approvedContentDigest: treeDigest(),
    });

    writeFileSync(
      join(installPath, "mcp-servers.json"),
      JSON.stringify({ "demo:server": { command: "demo-mcp", name: "demo:server" } }),
    );
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(mergePluginMcpServers({})["demo:server"]).toBeUndefined();
  });

  test("hooks and MCP share the content approval but are still approved separately", () => {
    mkdirSync(join(installPath, "hooks"));
    writeFileSync(
      join(installPath, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo demo" }] }] },
      }),
    );
    writeEntry();

    approvePluginMcp("demo");
    expect(listPluginMcpTrust()[0]?.status).toBe("approved");
    expect(reviewPluginHooks("demo")[0]?.status).toBe("pending");

    approvePluginHooks("demo");
    expect(reviewPluginHooks("demo")[0]?.status).toBe("approved");

    revokePluginMcp("demo");
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(reviewPluginHooks("demo")[0]?.status).toBe("approved");
  });

  test("an MCP config edited after installation is approved in place and is what connects", () => {
    const installedDigest = pluginMcpDigest(installPath);
    writeEntry("demo@local", { mcpDigest: installedDigest });
    writeFileSync(
      join(installPath, "mcp-servers.json"),
      JSON.stringify({ "demo:server": { command: "edited-locally", name: "demo:server" } }),
    );

    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(approvePluginMcp("demo")[0]).toMatchObject({ status: "approved", changed: true });
    expect(readInstalledPlugins().plugins["demo@local"]?.[0]?.mcpDigest).toBe(installedDigest);
    expect(mergePluginMcpServers({})["demo:server"]?.command).toBe("edited-locally");
  });

  test("bare plugin names require an install key when multiple installs exist", () => {
    writeEntry("demo@one");
    writeEntry("demo@two");
    expect(() => approvePluginMcp("demo")).toThrow(/multiple installs/);
    expect(approvePluginMcp("demo@one")).toHaveLength(1);
  });

  test("plugins without valid MCP servers stay silent and do not gate user servers", () => {
    writeFileSync(join(installPath, "mcp-servers.json"), JSON.stringify({ invalid: {} }));
    writeEntry("demo@local", { mcpDigest: pluginMcpDigest(installPath) });
    expect(listPluginMcpTrust()[0]).toMatchObject({ serverNames: [], status: "none" });
    expect(
      mergePluginMcpServers({
        user: { command: "user-mcp", name: "user" } as never,
      }),
    ).toHaveProperty("user");
  });
});
