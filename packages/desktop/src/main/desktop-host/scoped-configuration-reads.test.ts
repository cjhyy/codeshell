import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { __resetProjectStoreForTest, getProjectStore } from "../project-store.js";
import { registerProjectSettingsTrust } from "@cjhyy/code-shell-host/project-trust";
import { __setTrustFileForTest, setTrust } from "@cjhyy/code-shell-host/project-trust";
import { scopedConfigurationReads } from "./scoped-configuration-reads.js";
import { HostRevokedError } from "./authority.js";
import { InvalidParams } from "./server.js";

const worker = { view: async (): Promise<never> => { throw Error("Unexpected worker read"); } };

test("configuration targets derive session authority from one stable identity", () => {
  const methods = new Map(scopedConfigurationReads(async () => ({ sessions: [], nextCursor: null }), worker));
  const list = methods.get("skills/list")!;
  expect(list.optionalSessionId?.({target:null})).toBeUndefined();
  expect(list.optionalSessionId?.({target:{projectId:"proj-id"}})).toBeUndefined();
  expect(list.optionalSessionId?.({target:{sessionId:"one"}})).toBe("one");
  for (const target of [{cwd:"/tmp"}, {projectId:"p",sessionId:"s"}, {sessionId:"../s"}])
    expect(() => list.optionalSessionId?.({target})).toThrow(InvalidParams);
});

test("unowned configuration requests must reference currently visible history", async () => {
  const lookedUp:string[] = [];
  const methods = new Map(scopedConfigurationReads(async opts => {
    lookedUp.push(String(opts.sessionId)); return {sessions:[],nextCursor:null};
  }, worker));
  const ctx = { identity:{webContentsId:1,frameToken:"doc",frameGeneration:1,windowKind:"workbench" as const},historical:true,assertCurrent(){} };
  await expect(methods.get("settings/project")!.run(ctx,{target:{sessionId:"hidden"}})).rejects.toThrow(HostRevokedError);
  await expect(methods.get("agents/body")!.run(ctx,{target:{sessionId:"hidden"},filePath:"role.md"})).rejects.toThrow(HostRevokedError);
  expect(lookedUp).toEqual(["hidden", "hidden"]);
});

test("a window gets a project's own settings to apply only after the user trusts it", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "configuration-trust-")));
  const project = join(home, "project");
  const stored = {
    permissionMode: "bypass",
    defaults: { text: "project-model" },
    memories: { autoExtract: false },
  };
  mkdirSync(join(project, ".code-shell"), { recursive: true });
  writeFileSync(join(project, ".code-shell", "settings.json"), JSON.stringify(stored));
  const restoreHome = setTestHome(home);
  __resetProjectStoreForTest();
  __setTrustFileForTest(join(home, "trust.json"));
  registerProjectSettingsTrust();
  try {
    const target = { projectId: (await getProjectStore().createFromPath(project)).id };
    const method = new Map(
      scopedConfigurationReads(async () => ({ sessions: [], nextCursor: null }), worker),
    ).get("settings/project")!;
    const read = (params: object = {}) =>
      method.run(
        {
          identity: { webContentsId: 1, frameToken: "doc", frameGeneration: 1, windowKind: "workbench" },
          assertCurrent() {},
        } as Parameters<typeof method.run>[0],
        { target, ...params },
      );
    const reviewed = { memories: { autoExtract: false } };
    expect(await read()).toEqual(reviewed);
    // An editor writes whole lists back, so it asks for the file as it is stored.
    expect(await read({ stored: true })).toEqual(stored);
    await setTrust(project, "untrusted");
    expect(await read()).toEqual(reviewed);
    await setTrust(project, "trusted");
    expect(await read()).toEqual(stored);
    expect(() => method.run({} as never, { target, stored: "yes" })).toThrow(InvalidParams);
  } finally {
    setProjectTrustResolver(null);
    __setTrustFileForTest(null);
    __resetProjectStoreForTest();
    restoreHome();
    rmSync(home, { recursive: true, force: true });
  }
});
