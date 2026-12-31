import { beforeAll as installHostFixture } from "bun:test";
import { installTestLinkProviders } from "../../../../tests/helpers/link-providers.js";
installHostFixture(installTestLinkProviders);
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asGlobalFetch } from "../testing/fetch-stub.js";
import { setDefaultCredentialAccess, type CredentialAccess } from "../credentials/access.js";
import type { ToolContext } from "../tool-system/context.js";
import { linkActionTool } from "./link-action-tool.js";
import { executeCliLinkAction, runCliLinkCommand } from "./cli.js";
import { prepareRemoteLinkAction } from "./remote-adapters.js";
import { createSessionOperationController } from "../operations/controller.js";
import { CapabilityResolver } from "../operations/resolver.js";
import {
  getLocalLinkProvider,
  listLocalLinkProviders,
  validateLocalLinkToken,
} from "./providers.js";

const cwd = "/repo";
const operationRoots: string[] = [];

function context(askUser?: ToolContext["askUser"]): ToolContext {
  return { cwd, askUser, signal: new AbortController().signal } as unknown as ToolContext;
}

function cancellableWriteContext(askUser: NonNullable<ToolContext["askUser"]>): ToolContext {
  const root = mkdtempSync(join(tmpdir(), "link-cancel-controller-"));
  operationRoots.push(root);
  return {
    ...context(askUser),
    operations: {
      controller: createSessionOperationController(root, "cancel-session", undefined),
      resolver: new CapabilityResolver(),
      sessionId: "cancel-session",
      runId: "trusted-run",
    },
    executeBoundTool: async () => {
      throw new Error("Cancelled writes must not execute a bound tool");
    },
  };
}

interface GithubState {
  connected: boolean;
  resolveCalls: number;
  listeners?: Set<() => void>;
}

function githubAccess(
  state: GithubState,
  backend: "http-token" | "cli" = "http-token",
): CredentialAccess {
  const credential = {
    id: "link-github-fine-grained-pat",
    type: "link" as const,
    label: "GitHub local",
    hasSecret: true,
    meta: {
      linkProvider: "github",
      linkConnectionMethod: "fine-grained-pat",
      linkExecutionRuntime: "local" as const,
      linkExecutionBackend: backend,
      agentExposable: false,
      linkAccountId: "42",
      linkAccountLabel: "octocat",
      linkLastVerifiedAt: "2026-08-02T00:00:00.000Z",
    },
  };
  return {
    listMasked: () => (state.connected ? [credential] : []),
    resolveMeta: () => (state.connected ? credential : undefined),
    envExposures: () => ({}),
    subscribe: (listener) => {
      (state.listeners ??= new Set()).add(listener);
      return () => state.listeners?.delete(listener);
    },
    resolveValue: async () => {
      state.resolveCalls += 1;
      if (!state.connected) throw new Error("credential disconnected");
      return "github_pat_private";
    },
  };
}

afterEach(() => {
  for (const root of operationRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  setDefaultCredentialAccess(null);
  delete process.env.CODESHELL_CLI_LINK_HANG;
  delete process.env.CODESHELL_CLI_LINK_MARKER;
});

function installFakeGithubCli(directory: string): void {
  const command = join(directory, "gh");
  writeFileSync(
    command,
    `#!${process.execPath}\n` +
      `const fs = require("node:fs");\n` +
      `const args = process.argv.slice(2);\n` +
      `const endpoint = args[1] || "";\n` +
      `if (endpoint === "user") { process.stdout.write(JSON.stringify({ id: 42, login: "octocat" })); process.exit(0); }\n` +
      `if (process.env.CODESHELL_CLI_LINK_HANG === "1") { fs.writeFileSync(process.env.CODESHELL_CLI_LINK_MARKER, "started"); setInterval(() => {}, 1000); }\n` +
      `else { process.stdout.write(JSON.stringify([{ id: 1, full_name: "acme/repo" }])); }\n`,
  );
  chmodSync(command, 0o755);
}

describe("local Link providers", () => {
  test("registers eleven unique local-first providers with actions", () => {
    const providers = listLocalLinkProviders();
    expect(providers).toHaveLength(11);
    expect(new Set(providers.map((provider) => provider.id)).size).toBe(11);
    expect(providers.map((provider) => provider.id)).toEqual([
      "github",
      "gitlab",
      "figma",
      "notion",
      "linear",
      "slack",
      "sentry",
      "airtable",
      "todoist",
      "vercel",
      "feishu",
    ]);
    expect(providers.every((provider) => provider.actions.length >= 2)).toBe(true);
  });

  test("validates GitHub through the real endpoint contract without returning the token", async () => {
    let authorization = "";
    const validation = await validateLocalLinkToken("github", " github_pat_private ", {
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization") ?? "";
        if (String(url).startsWith("https://api.github.com/user/repos?")) {
          return new Response(
            JSON.stringify([
              { id: 1, full_name: "octocat/hello-world" },
              { id: 2, full_name: "acme/private-repo" },
            ]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        expect(String(url)).toBe("https://api.github.com/user");
        return new Response(JSON.stringify({ id: 42, login: "octocat", name: "Octo Cat" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    expect(authorization).toBe("Bearer github_pat_private");
    expect(validation.identity).toMatchObject({ externalAccountId: "42", label: "octocat" });
    expect(validation.identity.resourceLabels).toEqual([
      "octocat/hello-world",
      "acme/private-repo",
    ]);
    expect(JSON.stringify(validation)).not.toContain("github_pat_private");
    expect(validation.capabilityIds).toContain("github.list_repositories");
    expect(validation.capabilityIds).toContain("github.get_file");
    expect(validation.capabilityIds).toContain("github.get_issue");
    expect(validation.capabilityIds).toContain("github.get_pull_request");
  });

  test("pins documented GitHub and Notion API versions", async () => {
    let githubVersion = "";
    await validateLocalLinkToken("github", "github_pat_private", {
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        githubVersion = new Headers(init?.headers).get("x-github-api-version") ?? "";
        return new Response(JSON.stringify([]), { status: 200 });
      }) as typeof fetch,
    });
    expect(githubVersion).toBe("2022-11-28");

    let notionVersion = "";
    await executeProviderAction("notion", "get_page", { page_id: "page-1" }, (async (
      _url: string | URL | Request,
      init?: RequestInit,
    ) => {
      notionVersion = new Headers(init?.headers).get("notion-version") ?? "";
      return new Response(JSON.stringify({ object: "page", id: "page-1" }), { status: 200 });
    }) as typeof fetch);
    expect(notionVersion).toBe("2022-06-28");
  });
});

function executeProviderAction(
  providerId: string,
  actionId: string,
  params: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const provider = getLocalLinkProvider(providerId);
  const action = provider?.actions.find((candidate) => candidate.id === actionId);
  if (!action) throw new Error(`missing action ${providerId}.${actionId}`);
  return action.execute({ token: "test-token", params, fetchImpl });
}

function recordingFetch(makeResponse: () => Response): { urls: string[]; fetchImpl: typeof fetch } {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return makeResponse();
  }) as typeof fetch;
  return { urls, fetchImpl };
}

describe("path template hardening", () => {
  test("rejects a dot-segment Sentry organization without sending any request", async () => {
    const { urls, fetchImpl } = recordingFetch(() => new Response("[]", { status: 200 }));
    let error: unknown;
    try {
      await executeProviderAction("sentry", "list_projects", { organization: ".." }, fetchImpl);
    } catch (caught) {
      error = caught;
    }
    // The fixed path template must stay fixed: no request may leave the process.
    expect(urls).toEqual([]);
    expect(String(error)).toContain("organization");
  });

  test("rejects dot segments and separators in every single-segment path param", async () => {
    const cases: Array<[string, string, Record<string, unknown>, string]> = [
      ["github", "list_issues", { owner: "..", repo: "repo" }, "owner"],
      ["github", "list_issues", { owner: "acme", repo: "repo/../../user" }, "repo"],
      ["github", "get_readme", { owner: ".", repo: "repo" }, "owner"],
      ["notion", "get_page", { page_id: "../users/me" }, "page_id"],
      ["airtable", "list_tables", { base_id: ".." }, "base_id"],
      ["figma", "get_file", { file_key: ".." }, "file_url_or_key"],
    ];
    for (const [providerId, actionId, params, paramName] of cases) {
      const { urls, fetchImpl } = recordingFetch(() => new Response("{}", { status: 200 }));
      let error: unknown;
      try {
        await executeProviderAction(providerId, actionId, params, fetchImpl);
      } catch (caught) {
        error = caught;
      }
      expect(urls).toEqual([]);
      expect(String(error)).toContain(paramName);
    }
  });

  test("rejects traversal in the multi-segment GitHub file path without fetching", async () => {
    for (const path of ["docs/../secret", "..", "docs//secret", "%2e%2e/secret"]) {
      const { urls, fetchImpl } = recordingFetch(() => new Response("{}", { status: 200 }));
      let error: unknown;
      try {
        await executeProviderAction(
          "github",
          "get_file",
          { owner: "o", repo: "r", path },
          fetchImpl,
        );
      } catch (caught) {
        error = caught;
      }
      expect(urls).toEqual([]);
      expect(String(error)).toContain("path");
    }
  });

  test("still reads a legitimate nested GitHub file path", async () => {
    const { urls, fetchImpl } = recordingFetch(
      () =>
        new Response(
          JSON.stringify({
            type: "file",
            path: "docs/a/b.md",
            sha: "abc",
            size: 5,
            content: Buffer.from("hello").toString("base64"),
          }),
          { status: 200 },
        ),
    );
    const result = (await executeProviderAction(
      "github",
      "get_file",
      { owner: "o", repo: "r", path: "docs/a/b.md" },
      fetchImpl,
    )) as Record<string, unknown>;
    expect(urls).toEqual(["https://api.github.com/repos/o/r/contents/docs/a/b.md"]);
    expect(result.content).toBe("hello");
  });
});

// Regression (audit HL-01): exact GitHub file paths were trimmed by every executor.
describe("exact GitHub file paths", () => {
  const fileResponse = () =>
    new Response(
      JSON.stringify({
        type: "file",
        path: "docs/a.md",
        sha: "abc",
        size: 5,
        content: Buffer.from("hello").toString("base64"),
      }),
      { status: 200 },
    );

  test("agent-supplied LinkAction paths keep the trimmed contract", async () => {
    setDefaultCredentialAccess(githubAccess({ connected: true, resolveCalls: 0 }));
    const previousFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = asGlobalFetch(async (url) => {
      urls.push(String(url));
      return fileResponse();
    });
    try {
      const result = JSON.parse(
        await linkActionTool(
          {
            provider: "github",
            action: "get_file",
            params: { owner: "acme", repo: "repo", path: "  docs/a.md \n" },
          },
          context(),
        ),
      );
      expect(result).toMatchObject({ kind: "action_result", data: { content: "hello" } });
      expect(urls).toEqual(["https://api.github.com/repos/acme/repo/contents/docs/a.md"]);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("HTTP, CLI and remote executors send the exact path they receive", async () => {
    const { urls, fetchImpl } = recordingFetch(fileResponse);
    await executeProviderAction(
      "github",
      "get_file",
      { owner: "acme", repo: "repo", path: " docs/a.md " },
      fetchImpl,
    );
    expect(urls).toEqual(["https://api.github.com/repos/acme/repo/contents/%20docs/a.md%20"]);
    let captured: string[] = [];
    await executeCliLinkAction(
      "github",
      "get_file",
      { owner: "acme", repo: "repo", path: " docs/a.md " },
      {},
      async (_provider, _command, args) => {
        captured = args;
        return { stdout: await fileResponse().text(), stderr: "" };
      },
    );
    expect(captured[1]).toBe("repos/acme/repo/contents/%20docs/a.md%20");
    const groups = [{ id: "repositories", items: [{ id: "acme/repo", label: "acme/repo" }] }];
    expect(
      prepareRemoteLinkAction(
        "github",
        "get_file",
        { owner: "acme", repo: "repo", path: " docs/a.md " },
        groups,
      ),
    ).toEqual({ owner: "acme", repo: "repo", path: " docs/a.md " });
  });
});

describe("LinkAction tool", () => {
  test("lists provider status and available actions without exposing the raw token", async () => {
    const state = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state));
    const result = await linkActionTool({}, context());
    const parsed = JSON.parse(result);
    expect(parsed.kind).toBe("providers");
    expect(
      parsed.providers.find((provider: { id: string }) => provider.id === "github"),
    ).toMatchObject({
      id: "github",
      account: "octocat",
      connections: [{ state: "ready" }],
    });
    expect(result).not.toContain("github_pat_private");
    expect(state.resolveCalls).toBe(0);
  });

  test.each(["expired", "invalid", "missing"] as const)(
    "shows a browser OAuth connection in state %s without offering actions",
    async (oauthState) => {
      const state = { connected: true, resolveCalls: 0 };
      const access = githubAccess(state);
      const credential = access.listMasked(cwd, "full")[0]!;
      access.listMasked = () => [
        {
          ...credential,
          oauthStatus: {
            state: oauthState,
            accessTokenExpiresAt: "2026-08-01T00:00:00.000Z",
            hasRefreshToken: true,
          },
        },
      ];
      setDefaultCredentialAccess(access);

      const result = JSON.parse(await linkActionTool({}, context()));
      expect(
        result.providers.find((provider: { id: string }) => provider.id === "github"),
      ).toMatchObject({
        connections: [{ state: oauthState === "missing" ? "unavailable" : oauthState }],
        actions: [],
      });
      expect(state.resolveCalls).toBe(0);
    },
  );

  test("resolves the credential live and fails immediately after disconnect", async () => {
    const state = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state));
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = asGlobalFetch(async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify([{ id: 1, full_name: "acme/repo" }]), { status: 200 });
    });
    try {
      const connected = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "list_repositories", params: { limit: 10 } },
          context(),
        ),
      );
      expect(connected).toMatchObject({
        kind: "action_result",
        provider: "github",
        runtime: "local",
      });
      expect(state.resolveCalls).toBe(1);
      expect(fetchCalls).toBe(1);

      state.connected = false;
      const disconnected = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "list_repositories", params: {} },
          context(),
        ),
      );
      expect(disconnected.kind).toBe("error");
      expect(disconnected.error).toContain("No usable saved GitHub Link");
      expect(disconnected.error).toContain("LinkAction");
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("Quick Chat can read but never authorizes a write or opens a ledger", async () => {
    const state = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state));
    let approvals = 0;
    const ctx = cancellableWriteContext(async () => {
      approvals++;
      return "取消";
    });
    ctx.toolVisibility = { cwd, hasGoal: false, behaviorProfile: "quickChatRestricted" };
    const root = operationRoots.at(-1)!;
    const previousFetch = globalThis.fetch;
    const { urls, fetchImpl } = recordingFetch(
      () =>
        new Response(
          JSON.stringify({
            type: "file",
            path: "one.txt",
            sha: "abc",
            size: 5,
            content: Buffer.from("hello").toString("base64"),
          }),
        ),
    );
    globalThis.fetch = fetchImpl;
    try {
      const params = { owner: "acme", repo: "repo" };
      const reply = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "create_issue", params: { ...params, title: "Issue" } },
          ctx,
        ),
      );
      expect(reply.kind).toBe("error");
      expect(reply.error).toContain("主会话");
      expect(approvals).toBe(0);
      expect(state.resolveCalls).toBe(0);
      expect(urls).toHaveLength(0);
      expect(existsSync(join(root, ".operations", "ledger.json"))).toBe(false);
      const read = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "get_file", params: { ...params, path: "one.txt" } },
          ctx,
        ),
      );
      expect(read).toMatchObject({ kind: "action_result", data: { content: "hello" } });
      expect(urls).toHaveLength(1);
      state.connected = false;
      expect(
        JSON.parse(
          await linkActionTool({ provider: "github", action: "create_issue", params }, ctx),
        ).error,
      ).toContain("主会话");
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("shows the entire proposed write in the approval", async () => {
    const state = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state));
    const body = "正文".repeat(1300) + "END-OF-PROPOSAL";
    let prompt = "";
    await linkActionTool(
      {
        provider: "github",
        action: "create_issue",
        params: { owner: "acme", repo: "repo", title: "Bug", body },
      },
      cancellableWriteContext(async (question) => {
        prompt = question;
        return "取消";
      }),
    );
    expect(prompt.includes(body)).toBe(true);
    expect(state.resolveCalls).toBe(0);
  });

  test("requires a closed user approval before creating a GitHub issue", async () => {
    const state = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state));
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = asGlobalFetch(async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ number: 7, title: "Bug", state: "open" }), {
        status: 201,
      });
    });
    try {
      const cancelled = JSON.parse(
        await linkActionTool(
          {
            provider: "github",
            action: "create_issue",
            params: { owner: "acme", repo: "repo", title: "Bug" },
          },
          cancellableWriteContext(async (_question, options) => {
            expect(options?.optionsOnly).toBe(true);
            return "取消";
          }),
        ),
      );
      expect(cancelled.kind).toBe("cancelled");
      expect(state.resolveCalls).toBe(0);
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("aborts an in-flight provider request when the desktop credential snapshot disconnects", async () => {
    const state: GithubState = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state));
    const previousFetch = globalThis.fetch;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      requestStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Link connection disconnected", "AbortError")),
          { once: true },
        );
      });
    }) as unknown as typeof fetch;
    try {
      const pending = linkActionTool(
        { provider: "github", action: "list_repositories", params: {} },
        context(),
      );
      await started;
      state.connected = false;
      for (const listener of state.listeners ?? []) listener();
      const result = JSON.parse(await pending);
      expect(result.kind).toBe("error");
      expect(result.error).toContain("disconnected");
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test.each([true, false])(
    "discards a late provider result after disconnect (subscription: %s)",
    async (subscribed) => {
      const state: GithubState = { connected: true, resolveCalls: 0 };
      const access = githubAccess(state);
      if (!subscribed) delete access.subscribe;
      setDefaultCredentialAccess(access);
      const previousFetch = globalThis.fetch;
      globalThis.fetch = asGlobalFetch(async () => {
        state.connected = false;
        for (const listener of state.listeners ?? []) listener();
        // A transport can finish despite abort, or credential storage may not
        // support change events. Its stale result must not leave the tool.
        return new Response(JSON.stringify([{ full_name: "private/late-result" }]), {
          status: 200,
        });
      });
      try {
        const result = JSON.parse(
          await linkActionTool(
            { provider: "github", action: "list_repositories", params: {} },
            context(),
          ),
        );
        expect(result.kind).toBe("error");
        expect(result.error).toMatch(/disconnected/i);
        expect(result.data).toBeUndefined();
        expect(state.listeners?.size ?? 0).toBe(0);
      } finally {
        globalThis.fetch = previousFetch;
      }
    },
  );

  test("disconnect during credential resolution prevents the provider call", async () => {
    const state: GithubState = { connected: true, resolveCalls: 0 };
    const access = githubAccess(state);
    access.resolveValue = async () => {
      state.connected = false;
      for (const listener of state.listeners ?? []) listener();
      return "late-token";
    };
    setDefaultCredentialAccess(access);
    const previousFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = asGlobalFetch(async () => {
      fetchCalls += 1;
      return new Response("[]", { status: 200 });
    });
    try {
      const result = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "list_repositories", params: {} },
          context(),
        ),
      );
      expect(result.kind).toBe("error");
      expect(fetchCalls).toBe(0);
      expect(state.listeners?.size ?? 0).toBe(0);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test.each(["before", "during"] as const)(
    "task cancellation %s a provider call cannot return a successful action",
    async (when) => {
      const state: GithubState = { connected: true, resolveCalls: 0 };
      setDefaultCredentialAccess(githubAccess(state));
      const controller = new AbortController();
      if (when === "before") controller.abort(new Error("task cancelled"));
      const previousFetch = globalThis.fetch;
      let fetchCalls = 0;
      globalThis.fetch = asGlobalFetch(async () => {
        fetchCalls += 1;
        controller.abort(new Error("task cancelled"));
        return new Response("[]", { status: 200 });
      });
      try {
        const result = JSON.parse(
          await linkActionTool(
            { provider: "github", action: "list_repositories", params: {} },
            { ...context(), signal: controller.signal },
          ),
        );
        expect(result.kind).toBe("error");
        expect(result.error).toContain("task cancelled");
        expect(result.data).toBeUndefined();
        expect(fetchCalls).toBe(when === "before" ? 0 : 1);
        expect(state.resolveCalls).toBe(when === "before" ? 0 : 1);
        expect(state.listeners?.size ?? 0).toBe(0);
      } finally {
        globalThis.fetch = previousFetch;
      }
    },
  );

  test("runs a CLI connection without resolving a token and kills it on disconnect", async () => {
    const directory = mkdtempSync(join(tmpdir(), "codeshell-link-cli-"));
    const marker = join(directory, "started");
    const previousPath = process.env.PATH;
    installFakeGithubCli(directory);
    process.env.PATH = `${directory}:${previousPath ?? ""}`;
    const state: GithubState = { connected: true, resolveCalls: 0 };
    setDefaultCredentialAccess(githubAccess(state, "cli"));
    const cliContext = { ...context(), cwd: directory } as ToolContext;
    try {
      const probe = await runCliLinkCommand(
        "github",
        "gh",
        ["api", "user", "--hostname", "github.com"],
        { timeoutMs: 5_000 },
      );
      expect(JSON.parse(probe.stdout)).toEqual({ id: 42, login: "octocat" });
      const connected = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "list_repositories", params: { limit: 10 } },
          cliContext,
        ),
      );
      expect(connected).toMatchObject({
        kind: "action_result",
        provider: "github",
        data: { repositories: [{ full_name: "acme/repo" }] },
      });
      expect(state.resolveCalls).toBe(0);

      process.env.CODESHELL_CLI_LINK_HANG = "1";
      process.env.CODESHELL_CLI_LINK_MARKER = marker;
      const pending = linkActionTool(
        { provider: "github", action: "list_repositories", params: {} },
        cliContext,
      );
      for (let attempt = 0; attempt < 100 && !existsSync(marker); attempt += 1) {
        await Bun.sleep(10);
      }
      expect(existsSync(marker)).toBe(true);
      state.connected = false;
      for (const listener of state.listeners ?? []) listener();
      const disconnected = JSON.parse(await pending);
      expect(disconnected.kind).toBe("error");
      expect(disconnected.error).toMatch(/abort|disconnect/i);
      expect(state.resolveCalls).toBe(0);

      const next = JSON.parse(
        await linkActionTool(
          { provider: "github", action: "list_repositories", params: {} },
          cliContext,
        ),
      );
      expect(next.error).toContain("No usable saved GitHub Link");
    } finally {
      process.env.PATH = previousPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test("refreshable local OAuth uses Host execution without resolving any token and retains write approval", async () => {
  const base = githubAccess({ connected: true, resolveCalls: 0 });
  const credential = {
    ...base.listMasked(cwd, "full")[0]!,
    meta: {
      ...base.listMasked(cwd, "full")[0]!.meta,
      linkAuthSource: "browser-oauth" as const,
      linkOAuthState: "connected" as const,
      linkCapabilityIds: ["github.get_issue", "github.create_issue"],
    },
    oauthStatus: { state: "expired" as const, hasRefreshToken: true, canRefresh: true },
  };
  let actions = 0,
    resolutions = 0;
  setDefaultCredentialAccess({
    ...base,
    listMasked: () => [credential],
    resolveMeta: () => credential,
    resolveValue: async () => {
      resolutions++;
      throw new Error("must stay Host-owned");
    },
    executeLocalOAuthLinkAction: async (input, options) => {
      actions++;
      expect(input.accountId).toBe("42");
      expect(input.verifiedAt).toBe(credential.meta.linkLastVerifiedAt!);
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      return { number: 1, title: "Issue" };
    },
  });
  const read = JSON.parse(
    await linkActionTool(
      {
        provider: "github",
        action: "get_issue",
        params: { owner: "acme", repo: "demo", issue_number: 1 },
      },
      context(),
    ),
  );
  expect(read.kind).toBe("action_result");
  const write = {
    provider: "github",
    action: "create_issue",
    params: { owner: "acme", repo: "demo", title: "Approved" },
  };
  expect(JSON.parse(await linkActionTool(write, context())).kind).toBe("error");
  expect(
    JSON.parse(
      await linkActionTool(
        write,
        cancellableWriteContext(async () => "取消"),
      ),
    ).kind,
  ).toBe("cancelled");
  expect(actions).toBe(1);
  let unownedApprovals = 0;
  expect(
    JSON.parse(
      await linkActionTool(
        write,
        context(async () => {
          unownedApprovals++;
          return "允许执行";
        }),
      ),
    ).kind,
  ).toBe("error"); // Standalone calls cannot bypass the owning verification pipeline.
  expect(unownedApprovals).toBe(0);
  expect(actions).toBe(1);
  expect(resolutions).toBe(0);
});
