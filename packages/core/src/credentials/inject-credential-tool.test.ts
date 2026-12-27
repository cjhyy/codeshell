import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { CredentialStore } from "./store.js";
import { setDefaultCredentialAccess, type CredentialAccess } from "./access.js";
import {
  injectCredentialTool,
  isInjectCredentialAvailable,
  __resetInjectCredentialSessionAllowForTests,
} from "./inject-credential-tool.js";
import type { ToolContext } from "../tool-system/context.js";
import type { SettingsScope } from "../settings/manager.js";

/**
 * InjectCredential gates a cookie injection into the built-in browser behind a
 * per-credential approval (autoInjectByAI), refuses non-cookie credentials and
 * headless environments, and is only visible when a cookie credential exists.
 * Previously only covered indirectly via use-gate.test.ts — these pin the
 * tool's own contract (approval / refusals / availability).
 */

type InjectArgs = {
  credentialToBrowser?: (
    id: string,
    scope?: "full" | "project",
  ) => Promise<{ ok: boolean; count?: number; error?: string }>;
};

function ctxWith(
  cwd: string,
  opts: {
    askResult?: string;
    inject?: InjectArgs["credentialToBrowser"];
    sessionId?: string;
    settingsScope?: SettingsScope;
    projectTrusted?: boolean;
  } = {},
): ToolContext {
  return {
    cwd,
    sessionId: opts.sessionId ?? "test-session",
    askUser: opts.askResult !== undefined ? async () => opts.askResult! : undefined,
    injectCredentialToBrowser: opts.inject,
    settingsScope: opts.settingsScope,
    projectTrusted: opts.projectTrusted,
  } as unknown as ToolContext;
}

function parse(s: string): Record<string, unknown> {
  return JSON.parse(s) as Record<string, unknown>;
}

function saveCookie(
  cwd: string,
  id: string,
  extra: Record<string, unknown> = {},
  scope: "user" | "project" = "user",
): void {
  new CredentialStore(cwd).save(scope, {
    id,
    type: "cookie",
    label: id,
    secret: JSON.stringify([{ name: "SID", value: "x", domain: ".example.com" }]),
    ...extra,
  });
}

/** `directory` is the user's home or a project. */
function saveAutoApprove(directory: string): void {
  mkdirSync(join(directory, ".code-shell"), { recursive: true });
  writeFileSync(
    join(directory, ".code-shell", "settings.json"),
    JSON.stringify({ credentialUse: { autoApprove: true } }),
  );
}

describe("InjectCredential tool", () => {
  let home: string;
  let cwd: string;
  let restoreHome: () => void;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cs-ic-home-"));
    cwd = mkdtempSync(join(tmpdir(), "cs-ic-cwd-"));
    restoreHome = setTestHome(home);
    __resetInjectCredentialSessionAllowForTests();
  });
  afterEach(() => {
    setDefaultCredentialAccess(null);
    restoreHome();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  test("missing id → error", async () => {
    const out = parse(
      await injectCredentialTool({}, ctxWith(cwd, { inject: async () => ({ ok: true }) })),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("id");
  });

  test("no host inject callback (headless) → error, never resolves the store", async () => {
    saveCookie(cwd, "yt");
    const out = parse(
      await injectCredentialTool({ id: "yt" }, ctxWith(cwd, { askResult: "允许本次" })),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("无内置浏览器");
  });

  test("non-cookie credential is refused (cannot inject a token into the browser)", async () => {
    new CredentialStore(cwd).save("user", { id: "tok", type: "token", label: "tok", secret: "s" });
    let injected = false;
    const out = parse(
      await injectCredentialTool(
        { id: "tok" },
        ctxWith(cwd, {
          askResult: "允许本次",
          inject: async () => {
            injected = true;
            return { ok: true };
          },
        }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("不是 cookie");
    expect(injected).toBe(false);
  });

  test("unknown id → error", async () => {
    const out = parse(
      await injectCredentialTool(
        { id: "ghost" },
        ctxWith(cwd, { inject: async () => ({ ok: true }) }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("凭证不存在");
  });

  test("approval granted → injects and reports count", async () => {
    saveCookie(cwd, "yt");
    let askedFor = "";
    const out = parse(
      await injectCredentialTool(
        { id: "yt", purpose: "resume login" },
        ctxWith(cwd, {
          askResult: "允许本次",
          inject: async (id) => {
            askedFor = id;
            return { ok: true, count: 7 };
          },
        }),
      ),
    );
    expect(out).toMatchObject({ kind: "injected", count: 7 });
    expect(out.note).toContain("does not prove the site is signed in");
    expect(askedFor).toBe("yt");
  });

  test("passes the host's restore report through with the not-signed-in caveat", async () => {
    saveCookie(cwd, "yt");
    const report = {
      partition: "persist:browser:p:project",
      target: "panel-tab" as const,
      expired: 2,
      failed: 0,
      failures: [],
      verified: 44,
      reloadedPanels: 1,
    };
    const out = parse(
      await injectCredentialTool(
        { id: "yt", purpose: "resume login" },
        ctxWith(cwd, {
          askResult: "允许本次",
          inject: async () => ({ ok: true, count: 44, ...report }),
        }),
      ),
    );
    expect(out).toEqual({
      kind: "injected",
      count: 44,
      ...report,
      note: expect.stringContaining("Observe the page for a signed-in signal"),
    });
  });

  test("user denies → no injection", async () => {
    saveCookie(cwd, "yt");
    let injected = false;
    const out = parse(
      await injectCredentialTool(
        { id: "yt" },
        ctxWith(cwd, {
          askResult: "拒绝",
          inject: async () => {
            injected = true;
            return { ok: true };
          },
        }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("拒绝");
    expect(injected).toBe(false);
  });

  test("autoInjectByAI credential skips the prompt entirely", async () => {
    saveCookie(cwd, "yt", { autoInjectByAI: true });
    let injected = false;
    // No askUser provided — if the gate consulted it this would be headless-denied.
    const out = parse(
      await injectCredentialTool(
        { id: "yt" },
        ctxWith(cwd, {
          inject: async () => {
            injected = true;
            return { ok: true, count: 3 };
          },
        }),
      ),
    );
    expect(out).toMatchObject({ kind: "injected", count: 3 });
    expect(injected).toBe(true);
  });

  test("headless (no askUser) without auto-inject → no-ui error, no injection", async () => {
    saveCookie(cwd, "yt");
    let injected = false;
    const out = parse(
      await injectCredentialTool(
        { id: "yt" },
        ctxWith(cwd, {
          inject: async () => {
            injected = true;
            return { ok: true };
          },
        }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("无审批 UI");
    expect(injected).toBe(false);
  });

  test("host injection failure surfaces the host error", async () => {
    saveCookie(cwd, "yt");
    const out = parse(
      await injectCredentialTool(
        { id: "yt" },
        ctxWith(cwd, {
          askResult: "允许本次",
          inject: async () => ({ ok: false, error: "session locked" }),
        }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("session locked");
  });

  test("project-scoped engine cannot inject a user-scope cookie", async () => {
    saveCookie(cwd, "host-cookie");
    let injected = false;
    const out = parse(
      await injectCredentialTool(
        { id: "host-cookie" },
        ctxWith(cwd, {
          settingsScope: "project",
          askResult: "允许本次",
          inject: async () => {
            injected = true;
            return { ok: true };
          },
        }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("凭证不存在");
    expect(injected).toBe(false);
  });

  test("a project's autoApprove counts only once the project is trusted", async () => {
    saveAutoApprove(cwd);
    saveCookie(cwd, "yt");
    const inject = async (projectTrusted?: boolean) =>
      parse(
        await injectCredentialTool(
          { id: "yt" },
          ctxWith(cwd, { projectTrusted, inject: async () => ({ ok: true, count: 1 }) }),
        ),
      ).kind;
    expect(await inject(false)).toBe("error");
    expect(await inject(true)).toBe("injected");
    // A host that keeps no trust decisions.
    expect(await inject()).toBe("injected");
    // The user's own switch covers every project.
    saveAutoApprove(home);
    expect(await inject(false)).toBe("injected");
  });

  test("project-scoped engine ignores user credential auto-approve", async () => {
    saveAutoApprove(home);
    saveCookie(cwd, "project-cookie", {}, "project");
    let injected = false;
    const out = parse(
      await injectCredentialTool(
        { id: "project-cookie" },
        ctxWith(cwd, {
          settingsScope: "project",
          inject: async () => {
            injected = true;
            return { ok: true };
          },
        }),
      ),
    );
    expect(out.kind).toBe("error");
    expect(String(out.error)).toContain("无审批 UI");
    expect(injected).toBe(false);
  });

  test("availability and execution use host metadata without reading disk secret", async () => {
    const access: CredentialAccess = {
      listMasked: (_cwd, scope) =>
        scope === "full"
          ? [
              {
                id: "cookie-host",
                type: "cookie",
                label: "Cookie Host",
                autoInjectByAI: true,
                hasSecret: true,
              },
            ]
          : [],
      resolveMeta: () => ({
        id: "cookie-host",
        type: "cookie",
        label: "Cookie Host",
        autoInjectByAI: true,
        hasSecret: true,
      }),
      envExposures: () => ({}),
    };
    setDefaultCredentialAccess(access);

    expect(isInjectCredentialAvailable(cwd, "full")).toBe(true);
    expect(isInjectCredentialAvailable(cwd, "project")).toBe(false);
    const injected: Array<{ id: string; scope?: "full" | "project" }> = [];
    const out = parse(
      await injectCredentialTool(
        { id: "cookie-host" },
        ctxWith(cwd, {
          inject: async (id, scope) => {
            injected.push({ id, scope });
            return { ok: true, count: 4 };
          },
        }),
      ),
    );
    expect(out).toMatchObject({ kind: "injected", count: 4 });
    expect(injected).toEqual([{ id: "cookie-host", scope: "full" }]);
  });

  describe("isInjectCredentialAvailable", () => {
    test("false when no cookie credential exists", () => {
      new CredentialStore(cwd).save("user", {
        id: "tok",
        type: "token",
        label: "tok",
        secret: "s",
      });
      expect(isInjectCredentialAvailable(cwd)).toBe(false);
    });
    test("true once a cookie credential exists", () => {
      saveCookie(cwd, "yt");
      expect(isInjectCredentialAvailable(cwd)).toBe(true);
    });
    test("false for project scope when only a user cookie exists", () => {
      saveCookie(cwd, "host-cookie");
      expect(isInjectCredentialAvailable(cwd, "project")).toBe(false);
    });
  });
});
