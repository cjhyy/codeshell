import { admitRunSettings } from "@cjhyy/code-shell-host/session-v2";
import { expect, test } from "bun:test";
import { ownerRunFieldsThrough, type AdmitRun } from "./run-admission-client.js";

test("a message to a native Session gets its settings at that moment, more only for its owner", async () => {
  let stored: string | undefined;
  let defaults: Parameters<typeof admitRunSettings>[0]["defaults"] = { user: {} };
  let readable = true;
  const admit: AdmitRun = async ({ version, requested, hostMode, continues }) => {
    if (!readable) throw Error("会话不可用");
    const result = admitRunSettings({
      session: {
        state: "registered",
        settings: stored ? { permission: stored } : {},
        directoryVersion: 1,
      },
      version,
      requested,
      defaults,
      hostMode,
      continues,
    });
    if (result.kind !== "admitted") throw Error(result.kind);
    return { admission: result.admission, assertCurrent: async () => {} };
  };
  const fields = ownerRunFieldsThrough(admit);
  for (const [own, others] of [
    ["bypassPermissions", "acceptEdits"],
    ["acceptEdits", "acceptEdits"],
    ["auto", "default"],
    ["default", "default"],
    ["dontAsk", "dontAsk"],
    ["plan", "plan"],
  ]) {
    stored = own;
    const planMode = own === "plan";
    expect(await fields("s", true)).toEqual({ permissionMode: own, planMode });
    expect(await fields("s")).toEqual({ permissionMode: others, planMode });
  }
  // Settings the Host cannot read, or a Session it refuses, get no turn at all.
  stored = undefined;
  defaults = { user: null };
  await expect(fields("s", true)).rejects.toThrow("unresolved");
  stored = "bypassPermissions";
  readable = false;
  await expect(fields("s", true)).rejects.toThrow("会话不可用");
});
