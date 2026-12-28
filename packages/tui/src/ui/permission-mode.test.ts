import { describe, expect, it } from "bun:test";
import type { LocalSession } from "@cjhyy/code-shell-session-client";
import { nextPermissionMode } from "./permission-mode.js";
import { switchPermissionMode } from "../cli/terminal-permission.js";

describe("TUI permission mode cycling", () => {
  it("cycles plan → acceptEdits → bypassPermissions → plan", () => {
    expect(nextPermissionMode("plan")).toBe("acceptEdits");
    expect(nextPermissionMode("acceptEdits")).toBe("bypassPermissions");
    expect(nextPermissionMode("bypassPermissions")).toBe("plan");
    expect(nextPermissionMode("default")).toBe("plan");
  });

  it("sends one permission field and requires the active Session to confirm it", async () => {
    const calls: unknown[] = [];
    const client = {
      async configure(arg: unknown) {
        calls.push(arg);
      },
      async query() {
        return { data: { permissionMode: "plan" } };
      },
    } as unknown as LocalSession;
    expect(await switchPermissionMode(client, "active", "plan")).toBe("plan");
    expect(calls).toEqual([{ sessionId: "active", permissionMode: "plan" }]);
    await expect(switchPermissionMode(client, "active", "default")).rejects.toThrow("confirm");
  });
});
