import { admitRunSettings } from "@cjhyy/code-shell-host/session-v2";
import { expect, test } from "bun:test";
import { ownerRunFieldsThrough, type AdmitRun } from "./run-admission-client.js";

test("the owner's message to a native Session gets its setting at that moment, else asks", async () => {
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
  const modes = ["bypassPermissions", "acceptEdits", "auto", "default", "dontAsk", "plan"] as const;
  for (const permissionMode of modes) {
    stored = permissionMode;
    expect(await fields("s")).toEqual({ permissionMode });
  }
  stored = undefined;
  defaults = { user: null };
  expect(await fields("s")).toEqual({ permissionMode: "default" });
  stored = "bypassPermissions";
  readable = false;
  expect(await fields("s")).toEqual({ permissionMode: "default" });
});
