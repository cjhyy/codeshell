import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { readDesktopCookie } from "./credential-file-client.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CredentialStore,
  Engine,
  createInProcessTransport,
  createIpcCredentialAccess,
  PlaintextCipher,
  setDefaultCredentialAccess,
  setDefaultCredentialCipher,
  type EncryptionCipher,
} from "@cjhyy/code-shell-core";
import {
  buildCredentialSnapshot,
  materializeCredentialCookieForWorker,
  resolveCredentialValueForWorker,
} from "./credential-access-service.js";

class FakeSafeCipher implements EncryptionCipher {
  encrypt(plaintext: string): string {
    return `enc:safeStorage:${Buffer.from(plaintext, "utf8").toString("base64")}`;
  }
  decrypt(stored: string): string {
    if (stored.startsWith("enc:safeStorage:")) {
      return Buffer.from(stored.slice("enc:safeStorage:".length), "base64").toString("utf8");
    }
    if (stored.startsWith("plain:")) return stored.slice("plain:".length);
    if (stored.startsWith("enc:")) throw new Error("foreign ciphertext");
    return stored;
  }
  canDecrypt(stored: string): boolean {
    return !stored.startsWith("enc:") || stored.startsWith("enc:safeStorage:");
  }
}

class UnavailableSafeCipher implements EncryptionCipher {
  encrypt(plaintext: string): string {
    return `enc:safeStorage:${Buffer.from(plaintext, "utf8").toString("base64")}`;
  }
  decrypt(_stored: string): string {
    throw new Error("safeStorage unavailable");
  }
  canDecrypt(stored: string): boolean {
    return !stored.startsWith("enc:");
  }
}

describe("desktop credential access service", () => {
  let home: string;
  let cwd: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "cs-main-cred-home-"));
    cwd = mkdtempSync(join(tmpdir(), "cs-main-cred-cwd-"));
    process.env.HOME = home;
    setDefaultCredentialCipher(new FakeSafeCipher());
  });

  afterEach(() => {
    setDefaultCredentialCipher(new PlaintextCipher());
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  test("the Host rechecks trust before resolving a token or browser cookie", async () => {
    const store = new CredentialStore(cwd);
    for (const source of ["user", "project"] as const) {
      store.save(source, { id: "token", type: "token", label: source, secret: source });
      store.save(source, {
        id: "login",
        type: "cookie",
        label: source,
        secret: JSON.stringify([{ name: "sid", value: source, domain: "example.com", path: "/" }]),
      });
    }
    const request = { cwd, id: "token", scope: "full", purpose: "use" } as const;
    const trusted = buildCredentialSnapshot([cwd], 1).entries.find((entry) => entry.cwd === cwd)!;
    const projectToken = trusted.full.find((entry) => entry.id === request.id)!;
    expect(projectToken.hidesUserEntry).toBe(true);
    const login = new CredentialStore().resolveForApproval("login")!;
    setProjectTrustResolver(() => false);
    try {
      expect(resolveCredentialValueForWorker(request)).toEqual({ value: "user" });
      expect(() =>
        resolveCredentialValueForWorker({
          ...request,
          expectedApprovalIdentity: projectToken.approvalIdentity,
        }),
      ).toThrow("changed after approval");
      const current = buildCredentialSnapshot([cwd], 2).entries.find((entry) => entry.cwd === cwd)!;
      expect(current.project).toEqual([]);
      expect(current.full.map((entry) => entry.label)).toEqual(["user", "user"]);
      expect((await readDesktopCookie(cwd, "login", "full", login.approvalIdentity)).ok).toBe(true);
    } finally {
      setProjectTrustResolver(null);
    }
  });

  test("Host snapshots pin the winning source and reject stale worker resolutions", async () => {
    const store = new CredentialStore(cwd);
    const token = { id: "same", type: "token" as const, label: "Same", secret: "same-value" };
    store.save("user", token);
    store.save("project", token);
    const snapshot = buildCredentialSnapshot([cwd], 1);
    const projectIdentity = snapshot.entries.find((entry) => entry.cwd === cwd)!.full[0]!
      .approvalIdentity!;
    const userIdentity = snapshot.entries.find((entry) => entry.cwd === undefined)!.full[0]!
      .approvalIdentity!;
    expect(projectIdentity).toMatch(/^[a-f0-9]{64}$/);
    expect(projectIdentity).not.toBe(userIdentity);
    expect(JSON.stringify(snapshot.entries.map((entry) => entry.full))).not.toContain("same-value");
    const [main, worker] = createInProcessTransport();
    const access = createIpcCredentialAccess(worker);
    try {
      main.send({ jsonrpc: "2.0", method: "desktop/credentialSnapshot", params: snapshot });
      expect(access.resolveMeta(cwd, "same", "full")?.approvalIdentity).toBe(projectIdentity);
      main.onMessage((message) => {
        if (
          !("method" in message) ||
          message.method !== "desktop/credentialResolve" ||
          !("id" in message)
        )
          return;
        try {
          const result = resolveCredentialValueForWorker(message.params as never);
          main.send({ jsonrpc: "2.0", id: message.id!, result });
        } catch (error) {
          main.send({
            jsonrpc: "2.0",
            id: message.id!,
            error: { code: -32000, message: String(error) },
          });
        }
      });
      const request = {
        cwd,
        id: "same",
        scope: "full" as const,
        purpose: "use" as const,
        expectedApprovalIdentity: projectIdentity,
      };
      expect(await access.resolveValue!(request)).toBe("same-value");
      store.remove("project", "same");
      await expect(access.resolveValue!(request)).rejects.toThrow("changed after approval");
    } finally {
      main.close();
      worker.close();
    }
    const cookie = (value: string) => ({
      id: "cookie",
      type: "cookie" as const,
      label: "Same",
      secret: JSON.stringify([{ name: "sid", value, domain: "example.com", path: "/" }]),
    });
    store.save("project", cookie("old"));
    const cookieIdentity = buildCredentialSnapshot([cwd], 2).entries.find(
      (entry) => entry.cwd === cwd,
    )!.project[0]!.approvalIdentity;
    store.save("project", cookie("new"));
    expect(() =>
      materializeCredentialCookieForWorker({
        cwd,
        id: "cookie",
        scope: "full",
        expectedApprovalIdentity: cookieIdentity,
      }),
    ).toThrow("changed after approval");
  });

  test("snapshot is metadata-only while resolver/materializer return plaintext-derived values", () => {
    const store = new CredentialStore(cwd);
    store.save("user", {
      id: "figma",
      type: "token",
      label: "Figma",
      secret: "figd_secret",
      exposeAsEnv: "FIGMA_TOKEN",
    });
    store.save("user", {
      id: "xhs",
      type: "cookie",
      label: "XHS",
      secret: JSON.stringify([
        { name: "web_session", value: "cookie-secret", domain: ".example.com", path: "/" },
      ]),
    });

    const raw = readFileSync(join(home, ".code-shell", "credentials.json"), "utf8");
    expect(raw).toContain("enc:safeStorage:");
    expect(raw).not.toContain("figd_secret");
    expect(raw).not.toContain("cookie-secret");

    const snapshot = buildCredentialSnapshot([cwd], 7);
    const entry = snapshot.entries.find((item) => item.cwd === cwd)!;
    expect(snapshot.revision).toBe(7);
    expect(JSON.stringify(entry.full)).not.toContain("figd_secret");
    expect(entry.full.map((cred) => ({ id: cred.id, hasSecret: cred.hasSecret }))).toEqual([
      { id: "figma", hasSecret: true },
      { id: "xhs", hasSecret: true },
    ]);
    expect(entry.envFull.FIGMA_TOKEN).toBe("figd_secret");

    expect(
      resolveCredentialValueForWorker({ cwd, id: "figma", scope: "full", purpose: "use" }),
    ).toEqual({ value: "figd_secret" });
    const materialized = materializeCredentialCookieForWorker({ cwd, id: "xhs", scope: "full" });
    const cookieText = readFileSync(materialized.cookiesFile, "utf8");
    expect(cookieText).toContain("web_session");
    expect(cookieText).toContain("cookie-secret");
    expect(cookieText).not.toContain("enc:safeStorage");
    rmSync(materialized.cookiesFile, { force: true });
  });

  test("snapshot env fail-closes for unreadable safeStorage ciphertext", () => {
    setDefaultCredentialCipher(new UnavailableSafeCipher());
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell", "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          {
            id: "figma",
            type: "token",
            label: "Figma",
            secret: "enc:safeStorage:dG9rLTEyMw==",
            exposeAsEnv: "FIGMA_TOKEN",
          },
        ],
      }),
    );

    const snapshot = buildCredentialSnapshot([cwd], 8);
    const entry = snapshot.entries.find((item) => item.cwd === cwd)!;
    expect(entry.full).toEqual([
      {
        id: "figma",
        type: "token",
        label: "Figma",
        exposeAsEnv: "FIGMA_TOKEN",
        approvalIdentity: expect.any(String),
        autoUseByAI: undefined,
        autoInjectByAI: undefined,
        meta: undefined,
        hasSecret: false,
        secretHint: undefined,
      },
    ]);
    expect(entry.envFull).toEqual({});
    expect(JSON.stringify(snapshot)).not.toContain("enc:safeStorage");
    expect(() =>
      resolveCredentialValueForWorker({ cwd, id: "figma", scope: "full", purpose: "use" }),
    ).toThrow(/unavailable/);
  });

  test("a corrupt store reaches the worker as unknown while readable project Links remain visible", () => {
    const store = new CredentialStore(cwd);
    store.save("project", {
      id: "project-github",
      type: "link",
      label: "Project GitHub",
      secret: "fake-project-token",
      meta: { linkProvider: "github", linkExecutionRuntime: "local" },
    });
    const userDirectory = join(home, ".code-shell");
    mkdirSync(userDirectory, { recursive: true });
    const userPath = join(userDirectory, "credentials.json");
    const malformed = '{"version":1,"credentials":[';
    writeFileSync(userPath, malformed);

    const snapshot = buildCredentialSnapshot([cwd], 11);
    const entry = snapshot.entries.find((item) => item.cwd === cwd)!;
    expect(entry.readableFull).toBe(false);
    expect(entry.readableProject).toBe(true);
    expect(entry.full.map((credential) => credential.id)).toEqual(["project-github"]);
    expect(entry.project).toEqual(entry.full);
    expect(JSON.stringify(snapshot)).not.toContain("fake-project-token");
    const [main, worker] = createInProcessTransport();
    const access = createIpcCredentialAccess(worker);
    main.send({ jsonrpc: "2.0", method: "desktop/credentialSnapshot", params: { ...snapshot } });
    expect(access.listMaskedWithStatus!(cwd, "full")).toEqual({
      credentials: entry.full,
      readable: false,
    });
    expect(access.listMaskedWithStatus!(cwd, "project")).toEqual({
      credentials: entry.project,
      readable: true,
    });
    expect(readFileSync(userPath, "utf8")).toBe(malformed);
  });

  test("oauth credentials never expose their full secret to the worker", () => {
    const secret = JSON.stringify({
      accessToken: "oauth-access",
      refreshToken: "oauth-refresh",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    new CredentialStore(cwd).save("user", {
      id: "figma-oauth",
      type: "oauth",
      label: "Figma OAuth",
      secret,
    });

    expect(() =>
      resolveCredentialValueForWorker({
        cwd,
        id: "figma-oauth",
        scope: "full",
        purpose: "mcp",
      }),
    ).toThrow(/host access resolver/);
    expect(() =>
      resolveCredentialValueForWorker({
        cwd,
        id: "figma-oauth",
        scope: "full",
        purpose: "use",
      }),
    ).toThrow(/token\/link credential/);
  });

  test("single-value link credentials retain metadata and worker env exposure", () => {
    new CredentialStore(cwd).save("user", {
      id: "service-link",
      type: "link",
      label: "Service link",
      secret: "single-value-link-secret",
      exposeAsEnv: "SERVICE_LINK",
    });

    const snapshot = buildCredentialSnapshot([cwd], 9);
    const entry = snapshot.entries.find((item) => item.cwd === cwd)!;
    const metadata = entry.full.find((credential) => credential.id === "service-link");
    expect(metadata?.exposeAsEnv).toBe("SERVICE_LINK");
    expect(entry.envFull).toEqual({ SERVICE_LINK: "single-value-link-secret" });
  });

  test("a worker takes the project's exposed variables from the snapshot once it is trusted", async () => {
    const store = new CredentialStore(cwd);
    for (const scope of ["user", "project"] as const)
      store.save(scope, {
        id: scope,
        type: "token",
        label: scope,
        secret: `fixture-${scope}-value`,
        exposeAsEnv: `${scope.toUpperCase()}_VALUE`,
      });
    const [main, worker] = createInProcessTransport();
    setDefaultCredentialAccess(createIpcCredentialAccess(worker));
    try {
      const params = await buildCredentialSnapshot([cwd], 12, true);
      main.send({ jsonrpc: "2.0", method: "desktop/credentialSnapshot", params: { ...params } });
      const shellEnv = (projectTrusted: boolean) =>
        new Engine({
          llm: { provider: "openai", model: "test", apiKey: "test" },
          cwd,
          settingsScope: "full",
          projectTrusted,
        }).buildToolContext().shellEnv;
      expect(shellEnv(false)).toEqual({ USER_VALUE: "fixture-user-value" });
      expect(shellEnv(true)).toEqual({
        USER_VALUE: "fixture-user-value",
        PROJECT_VALUE: "fixture-project-value",
      });
    } finally {
      setDefaultCredentialAccess(null);
    }
  });

  test("LinkAction purpose resolves only an owned local Link credential", () => {
    const store = new CredentialStore(cwd);
    store.save("user", {
      id: "link-github-fine-grained-pat",
      type: "link",
      label: "GitHub local",
      secret: "github_pat_private",
      meta: { linkProvider: "github", linkExecutionRuntime: "local", agentExposable: false },
    });
    store.save("user", {
      id: "ordinary-token",
      type: "token",
      label: "Ordinary token",
      secret: "ordinary-secret",
    });

    expect(
      resolveCredentialValueForWorker({
        cwd,
        id: "link-github-fine-grained-pat",
        scope: "full",
        purpose: "link",
      }),
    ).toEqual({ value: "github_pat_private" });
    expect(() =>
      resolveCredentialValueForWorker({
        cwd,
        id: "ordinary-token",
        scope: "full",
        purpose: "link",
      }),
    ).toThrow(/not a local Link credential/);
  });

  test("browser OAuth Link tokens never resolve through the legacy worker secret RPC", () => {
    new CredentialStore(cwd).save("user", {
      id: "link-github-github-app",
      type: "link",
      label: "GitHub App",
      secret: JSON.stringify({
        version: 1,
        accessToken: "github-access",
        refreshToken: "github-refresh-private",
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
      meta: {
        linkProvider: "github",
        linkExecutionRuntime: "local",
        linkAuthSource: "browser-oauth",
        agentExposable: false,
      },
    });

    expect(() =>
      resolveCredentialValueForWorker({
        cwd,
        id: "link-github-github-app",
        scope: "full",
        purpose: "link",
      }),
    ).toThrow("Host-owned actions");
  });

  test("agent-facing purposes never resolve a credential marked agentExposable:false", () => {
    new CredentialStore(cwd).save("user", {
      id: "link-github-fine-grained-pat",
      type: "link",
      label: "GitHub local",
      secret: "github_pat_private",
      meta: { linkProvider: "github", linkExecutionRuntime: "local", agentExposable: false },
    });

    for (const purpose of ["use", "mcp"] as const) {
      expect(() =>
        resolveCredentialValueForWorker({
          cwd,
          id: "link-github-fine-grained-pat",
          scope: "full",
          purpose,
        }),
      ).toThrow(/Link Action/);
    }
    expect(
      resolveCredentialValueForWorker({
        cwd,
        id: "link-github-fine-grained-pat",
        scope: "full",
        purpose: "link",
      }),
    ).toEqual({ value: "github_pat_private" });
  });

  test("legacy structured env exposure is filtered from metadata and worker env", () => {
    const sentinelRefresh = "sentinel-refresh-token";
    const sentinelClientSecret = "sentinel-client-QX9Z";
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell", "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          {
            id: "legacy-oauth",
            type: "oauth",
            label: "Legacy OAuth",
            exposeAsEnv: "OAUTH_SECRET_JSON",
            secret: JSON.stringify({
              accessToken: "sentinel-access-token",
              refreshToken: sentinelRefresh,
              clientSecret: sentinelClientSecret,
            }),
          },
          {
            id: "legacy-cookie",
            type: "cookie",
            label: "Legacy Cookie",
            exposeAsEnv: "COOKIE_JSON",
            secret: JSON.stringify([{ name: "sid", value: "sentinel-cookie-K7WQ" }]),
          },
        ],
      }),
    );

    const snapshot = buildCredentialSnapshot([cwd], 10);
    const entry = snapshot.entries.find((item) => item.cwd === cwd)!;
    const serialized = JSON.stringify(snapshot);
    const oauthMetadata = entry.full.find((credential) => credential.id === "legacy-oauth");
    const cookieMetadata = entry.full.find((credential) => credential.id === "legacy-cookie");

    expect(entry.envFull).toEqual({});
    expect(entry.full.map((cred) => cred.exposeAsEnv)).toEqual([undefined, undefined]);
    expect(oauthMetadata?.secretHint).toBe("****");
    expect(cookieMetadata?.secretHint).toBe("****");
    expect(serialized).not.toContain(sentinelRefresh);
    expect(serialized).not.toContain(sentinelClientSecret);
    expect(serialized).not.toContain("sentinel-cookie-K7WQ");
    // Deliberately NOT a bare "9Z" tail check. That two-character fragment of
    // sentinelClientSecret adds no coverage — line above already asserts the
    // whole secret is absent — but it does collide with mkdtemp's random
    // suffix: CI produced /tmp/cs-main-cred-cwd-9Z21PG and the snapshot
    // legitimately contains its own cwd, so the test failed on the directory
    // name rather than on a leaked secret.
    expect(() =>
      resolveCredentialValueForWorker({
        cwd,
        id: "legacy-oauth",
        scope: "full",
        purpose: "mcp",
      }),
    ).toThrow("host access resolver");
    try {
      resolveCredentialValueForWorker({
        cwd,
        id: "legacy-oauth",
        scope: "full",
        purpose: "mcp",
      });
    } catch (error) {
      expect(String(error)).not.toContain(sentinelRefresh);
      expect(String(error)).not.toContain(sentinelClientSecret);
    }
  });
});

test("credential readiness delivers the snapshot before run and cancel and drops pending input on worker replacement", async () => {
  const { WorkerCredentialInputs } = await import("./worker-credential-inputs.js");
  const inputs = new WorkerCredentialInputs();
  const lines: string[] = [];
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  const build = () => waiting.then(() => ({ revision: 1, entries: [] }));
  const write = (generation: number, line: string) =>
    inputs.write(generation, line, () => {
      lines.push(line);
      return true;
    });
  const snapshot = inputs.snapshot(1, build, () => {
    write(1, "snapshot");
  });
  write(1, "run");
  write(1, "cancel");
  expect(lines).toEqual([]);
  release();
  await snapshot;
  await new Promise((resolve) => setImmediate(resolve));
  expect(lines).toEqual(["snapshot", "run", "cancel"]);
  let next!: () => void;
  const stale = inputs.snapshot(
    1,
    () =>
      new Promise((resolve) => {
        next = () => resolve({ revision: 2, entries: [] });
      }),
    () => {
      write(1, "stale snapshot");
    },
  );
  write(1, "stale run");
  await Promise.resolve();
  write(2, "new worker");
  next();
  await stale;
  await new Promise((resolve) => setImmediate(resolve));
  expect(lines).toEqual(["snapshot", "run", "cancel", "new worker"]);
});
