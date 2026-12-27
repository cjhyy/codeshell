import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Credential } from "@cjhyy/code-shell-core";
import {
  assertBunTestCompletion,
  createBunTestEnvironment,
} from "../../../../scripts/bun-test-completion.mjs";

if (process.env.CODESHELL_CREDENTIAL_PAGE_FIXTURE !== "1") {
  test("credentials page IPC runs in a process of its own", async () => {
    const root = mkdtempSync(join(tmpdir(), "credential-page-suite-"));
    const report = join(root, "junit.xml");
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          "test",
          fileURLToPath(import.meta.url),
          "--timeout",
          "30000",
          "--reporter",
          "junit",
          "--reporter-outfile",
          report,
        ],
        {
          env: {
            ...createBunTestEnvironment(process.env, root),
            CODESHELL_CREDENTIAL_PAGE_FIXTURE: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`${stdout}\n${stderr}`.trim());
      expect(assertBunTestCompletion(report)).toEqual({ tests: 6, skipped: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
} else {
  const { installPanelAppElectronMock, panelAppElectronMock } =
    await import("../../tests/panel-app-electron-mock.js");
  installPanelAppElectronMock();
  const { CredentialStore, codeShellHome } = await import("@cjhyy/code-shell-core");
  // These tests empty the user's credentials, which live under HOME.
  if (
    process.env.CODE_SHELL_TEST_HOME !== codeShellHome() ||
    codeShellHome() !== join(process.env.HOME!, ".code-shell")
  )
    throw new Error("Private HOME required");
  const { registerLinkCredentialIpc } = await import("./link-credentials-ipc.js");
  registerLinkCredentialIpc({
    withCaller: (_event, work) => work(),
    mainWindows: new Set(),
    bridge: () => null,
    managedCliInstallJobs: new Map(),
  } as unknown as Parameters<typeof registerLinkCredentialIpc>[0]);
  const call = async (channel: string, ...args: unknown[]) =>
    panelAppElectronMock.ipcHandlers.get(channel)!({ sender: {} }, ...args);
  const save = (credential: Credential, options?: { replaceToken: boolean }) =>
    call("credentials:save", "", "user", credential, options);
  const token = (secret?: string): Credential => ({
    id: "service",
    type: "token",
    label: "Service",
    secret,
  });
  const cookie: Credential = {
    id: "service",
    type: "cookie",
    label: "Work account",
    secret: '[{"name":"sid","value":"original"}]',
  };

  const store = new CredentialStore();
  // The one folder this page may open without a registered project.
  const project = join(codeShellHome(), "no-repo");
  beforeEach(() => mkdirSync(join(project, ".code-shell"), { recursive: true }));
  afterEach(() => {
    for (const { id } of store.list()) store.remove("user", id);
    rmSync(project, { recursive: true });
  });

  test("saving a Token leaves another kind of credential under that key alone", async () => {
    store.save("user", cookie);
    for (const options of [undefined, { replaceToken: true }])
      expect(await save(token("new-value"), options)).toEqual({
        type: "cookie",
        label: "Work account",
      });
    expect(store.list()).toEqual([cookie]);
  });

  test("saving over an existing Token waits for an explicit replacement", async () => {
    expect(await save(token("first-value"))).toBeUndefined();
    expect(await save(token("second-value"))).toEqual({ type: "token", label: "Service" });
    expect(store.resolve("service")?.secret).toBe("first-value");
    expect(await save(token("second-value"), { replaceToken: true })).toBeUndefined();
    expect(store.resolve("service")?.secret).toBe("second-value");
  });

  test("a Token without a value is refused, whether new or a replacement", async () => {
    await expect(save(token())).rejects.toThrow();
    expect(store.list()).toEqual([]);
    store.save("user", token("first-value"));
    await expect(save(token(" "), { replaceToken: true })).rejects.toThrow();
    expect(store.resolve("service")?.secret).toBe("first-value");
  });

  test("signing in again updates its own Cookie record and nothing else", async () => {
    store.save("user", cookie);
    const renewed = { ...cookie, secret: '[{"name":"sid","value":"renewed"}]' };
    expect(await save(renewed)).toBeUndefined();
    expect(store.list()).toEqual([renewed]);
    store.save("user", token("first-value"));
    await expect(save(cookie)).rejects.toThrow();
    expect(store.resolve("service")?.secret).toBe("first-value");
  });

  test("the list names the project file it could not read", async () => {
    const file = join(project, ".code-shell", "credentials.json");
    writeFileSync(file, "<<<<<<< ours");
    await expect(call("credentials:list", project)).rejects.toThrow(file);
    expect(await call("credentials:list", "")).toEqual([]);
  });

  test("the list includes a project whose folder cannot be written", async () => {
    writeFileSync(
      join(project, ".code-shell", "credentials.json"),
      JSON.stringify({ version: 1, credentials: [token("written-by-hand")] }),
    );
    chmodSync(join(project, ".code-shell"), 0o555);
    chmodSync(project, 0o555);
    try {
      expect(await call("credentials:list", project)).toMatchObject([
        { id: "service", storeScope: "project", hasSecret: true },
      ]);
    } finally {
      chmodSync(project, 0o755);
      chmodSync(join(project, ".code-shell"), 0o755);
    }
  });
}
