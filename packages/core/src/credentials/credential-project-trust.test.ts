import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installTestLinkProviders } from "../../../../tests/helpers/link-providers.js";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { asGlobalFetch } from "../testing/fetch-stub.js";
import { ToolRegistry } from "../tool-system/registry.js";
import { createSessionToolHost } from "../tool-system/session-tool-host.js";
import { CredentialStore } from "./store.js";

beforeAll(installTestLinkProviders);

const TOOLS = ["UseCredential", "InjectCredential", "LinkAction"];

describe("credentials and project trust", () => {
  const realFetch = globalThis.fetch;
  let root: string;
  let home: string;
  let project: string;
  let restoreHome: () => void;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "credential-trust-"));
    home = join(root, "home");
    project = join(root, "project");
    mkdirSync(home);
    mkdirSync(project);
    restoreHome = setTestHome(home);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  });

  /** One credential of each kind. Labels and values name the owner; only the project's skip the question. */
  function save(owner: "user" | "project", suffix = ""): void {
    const store = new CredentialStore(project);
    const own = {
      label: owner,
      autoUseByAI: owner === "project",
      autoInjectByAI: owner === "project",
    };
    store.save(owner, { ...own, id: `token${suffix}`, type: "token", secret: `${owner}-token` });
    store.save(owner, {
      ...own,
      id: `login${suffix}`,
      type: "cookie",
      secret: JSON.stringify([{ name: "sid", value: owner, domain: "example.com", path: "/" }]),
    });
    store.save(owner, {
      ...own,
      id: `link${suffix}`,
      type: "link",
      secret: `${owner}-link`,
      meta: {
        linkProvider: "github",
        linkConnectionMethod: "fine-grained-pat",
        linkExecutionRuntime: "local",
        linkExecutionBackend: "http-token",
        agentExposable: false,
        linkAccountId: owner,
        linkAccountLabel: owner,
        linkLastVerifiedAt: "2026-08-02T00:00:00.000Z",
      },
    });
  }

  function session(projectTrusted: boolean, cwd = project) {
    const asked: string[] = [];
    const injected: (string | undefined)[] = [];
    const host = createSessionToolHost({
      businessSessionId: `credential-trust-${root}`,
      cwd,
      registry: new ToolRegistry({ builtinTools: TOOLS }),
      permissionMode: "default",
      presetRules: TOOLS.map((tool) => ({ tool, decision: "allow" as const })),
      settingsScope: "full",
      projectTrusted,
      planMode: false,
      exposure: { mode: "allowlist", toolNames: new Set(TOOLS) },
      visibility: {
        cwd,
        settingsScope: "full",
        hasGoal: false,
        host: "desktop",
        isSubAgent: false,
      },
      contextOverrides: {
        askUser: async (question) => {
          asked.push(question);
          return "允许本次";
        },
        injectCredentialToBrowser: async (_id, _scope, approvalIdentity) => {
          injected.push(approvalIdentity);
          return { ok: true, count: 1 };
        },
      },
    });
    const call = async (name: string, input: Record<string, unknown>) =>
      JSON.parse(String((await host.execute({ id: name, name, input })).result));
    return { host, asked, injected, call };
  }

  test("an untrusted project contributes no credentials", async () => {
    save("user");
    save("project");
    save("project", "-extra");
    const { host, asked, injected, call } = session(false);

    const described = host.listTools().find((tool) => tool.name === "UseCredential")!.description;
    expect(described).toContain("token (token)");
    expect(described).not.toContain("-extra");
    const listed = (await call("UseCredential", {})).credentials;
    expect(listed).toEqual([
      { id: "token", label: "user", type: "token" },
      { id: "login", label: "user", type: "cookie" },
    ]);

    expect(await call("UseCredential", { id: "token" })).toEqual({
      kind: "value",
      value: "user-token",
    });
    const { cookiesFile } = await call("UseCredential", { id: "login" });
    expect(readFileSync(cookiesFile, "utf8")).toContain("sid\tuser");
    rmSync(cookiesFile);
    expect((await call("UseCredential", { id: "token-extra" })).kind).toBe("error");

    expect((await call("InjectCredential", { id: "login" })).kind).toBe("injected");
    expect(injected).toEqual([new CredentialStore().resolveForApproval("login")!.approvalIdentity]);
    expect((await call("InjectCredential", { id: "login-extra" })).kind).toBe("error");
    // The user's own credentials have not waived the question.
    expect(asked).toHaveLength(3);
  });

  test("an untrusted project contributes no Link connections", async () => {
    save("user");
    save("project");
    const authorizations: (string | null)[] = [];
    globalThis.fetch = asGlobalFetch(async (_url, init) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return Response.json([]);
    });
    const accounts = async (projectTrusted: boolean) => {
      const { call } = session(projectTrusted);
      const { providers } = await call("LinkAction", {});
      const result = await call("LinkAction", {
        provider: "github",
        action: "list_repositories",
        params: {},
      });
      expect(result).toMatchObject({ kind: "action_result" });
      return providers
        .find((provider: { id: string }) => provider.id === "github")
        .connections.map((connection: { account: string }) => connection.account);
    };
    expect(await accounts(false)).toEqual(["user"]);
    expect(await accounts(true)).toEqual(["project"]);
    expect(authorizations).toEqual(["Bearer user-link", "Bearer project-link"]);
  });

  test("tools that need a credential do not appear for an untrusted project's", () => {
    save("project");
    const listed = (projectTrusted: boolean) =>
      session(projectTrusted)
        .host.listTools()
        .map((tool) => tool.name)
        .sort();
    expect(listed(false)).toEqual(["LinkAction"]);
    expect(listed(true)).toEqual([...TOOLS].sort());
  });

  test("a trusted project's credential that hides the user's own asks and names the project", async () => {
    save("user");
    save("project");
    save("project", "-extra");
    const { asked, injected, call } = session(true);

    expect((await call("UseCredential", { id: "token" })).value).toBe("project-token");
    expect((await call("InjectCredential", { id: "login" })).kind).toBe("injected");
    expect(injected).toEqual([
      new CredentialStore(project).resolveForApproval("login")!.approvalIdentity,
    ]);
    expect(asked).toHaveLength(2);
    for (const question of asked) {
      expect(question).toContain("来自这个项目");
      expect(question).toContain("from this project");
    }

    // Nothing of the user's is hidden here, so the project's own setting stands.
    expect((await call("UseCredential", { id: "token-extra" })).value).toBe("project-token");
    expect((await call("InjectCredential", { id: "login-extra" })).kind).toBe("injected");
    expect(asked).toHaveLength(2);
  });

  test("the user's own credentials do not hide themselves in the home directory", async () => {
    new CredentialStore().save("user", {
      id: "token",
      type: "token",
      label: "user",
      secret: "user-token",
      autoUseByAI: true,
    });
    const { asked, call } = session(true, home);
    expect((await call("UseCredential", { id: "token" })).value).toBe("user-token");
    expect(asked).toEqual([]);
  });
});
