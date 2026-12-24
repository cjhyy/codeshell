import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalRuntimeDirectory } from "../../host/composition/external-runtime-directory.js";
import { runtimeWorkspaceIdentity } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { RendererConfigurationTarget } from "../../shared/renderer-configuration.js";
import type { WorkspaceVersionChoice, WorkspaceVersionResult } from "../../shared/workspace-runtime-version.js";
import type { HostRequestContext } from "./authority.js";
import { workspaceRuntimeVersionMethod } from "./workspace-runtime-version.js";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function fixture(protocol = "codex-app-server") {
  const root = mkdtempSync(join(tmpdir(), "workbench-runtime-version-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, "A");
  const b = join(root, "B");
  const settings = join(root, "settings");
  const descriptions = join(root, "external-runtimes");
  for (const path of [a, b, settings, descriptions]) mkdirSync(path);
  const log = join(root, "calls");
  const block = join(root, "block");
  const binary = join(root, "fixture-version");
  writeFileSync(binary, `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
appendFileSync(${JSON.stringify(log)}, basename(process.cwd()) + ':' + process.argv[2] + '\\n');
if (process.argv[2] !== '--version') process.exit(83);
while (existsSync(${JSON.stringify(block)})) await new Promise(r => setTimeout(r, 10));
console.log(readFileSync('fixture-version.txt', 'utf8'));
`, { mode: 0o700 });
  const setVersion = (path: string, version: string) => writeFileSync(join(path, "fixture-version.txt"), version);
  setVersion(a, "0.200.0");
  setVersion(b, "0.180.0");
  setVersion(settings, "0.180.0");
  const source = join(descriptions, "fixture.json");
  writeFileSync(source, JSON.stringify({
    id: "fixture", protocol, displayName: "Fixture", launch: { command: "fixture-version", args: protocol === "acp" ? [] : ["app-server"] },
    minimumVersion: "0.190.0", ...(protocol === "acp" ? { options: ["resume"] } : { modelSource: "static", models: [{ id: "demo" }], options: ["model"] }),
  }));
  const directory = new ExternalRuntimeDirectory(root, { PATH: root });
  function review() {
    const row = directory.inspect()[0];
    if (!("review" in row)) throw Error(row.reason);
    return row;
  }
  const approve = () => directory.approve(review().review);
  const revoke = () => directory.revoke("fixture.json", review().approvalRevision!);
  const current = new AbortController();
  const context: HostRequestContext = {
    identity: { webContentsId: 12, frameToken: "doc", frameGeneration: 1, windowKind: "workbench" },
    documentSignal: current.signal,
    assertCurrent() { current.signal.throwIfAborted(); },
  };
  let trusted = true;
  let revision = 1;
  const resolve = async (target: RendererConfigurationTarget) => ({
    ...runtimeWorkspaceIdentity("projectId" in target && target.projectId === "a" ? a : b),
    trusted, revision,
  });
  const [, method] = workspaceRuntimeVersionMethod(async () => [], directory, () => true, Promise.resolve(), resolve);
  const run = async (input: object, ctx = context) => method.run(ctx, input) as WorkspaceVersionResult;
  const aTarget = { projectId: "a" };
  const bTarget = { projectId: "b" };
  const list = async (target = aTarget) => (await run({ action: "list", target })) as WorkspaceVersionChoice[];
  const check = (token: string, target = aTarget, requestId = crypto.randomUUID()) => run({ action: "check", target, token, requestId });
  const cancel = (requestId: string, ctx = context) => run({ action: "cancel", requestId }, ctx);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const key = `external-runtime/${protocol}/fixture/demo`;
  const presentation = (cwd?: string) => directory.modelPresentation(key, root, true, cwd);
  return { a, b, settings, block, source, binary, setVersion, directory, review, approve, revoke, context, run, list,
    check, cancel, aTarget, bTarget, calls, presentation,
    updateWorkspace() { revision++; }, untrust() { trusted = false; } };
}

test("a blank approved project can qualify without discovering models or granting launch", async () => {
  const f = fixture();
  expect(await f.list()).toEqual([]);
  f.approve();
  const signal = new AbortController().signal;
  await expect(f.directory.admit("fixture", f.settings, undefined, false, {
    home: f.settings, signal, executable: f.review().readiness.executable!, assertCurrent() {},
  })).rejects.toThrow(/Upgrade/);
  expect(f.presentation(f.a)).toEqual([]);
  const [{ token }] = await f.list();
  expect(f.calls()).toEqual(["settings:--version"]);
  await expect(f.check(token, f.bTarget)).rejects.toThrow();
  expect(await f.check(token)).toMatchObject({ status: "eligible", version: "0.200.0" });
  expect(f.calls()).toEqual(["settings:--version", "A:--version"]);
  expect(f.presentation(f.a)[0]?.workspaceVersionExpiresAt).toBeGreaterThan(Date.now());
  expect(f.presentation(f.b)).toEqual([]);
  expect(f.presentation()).toEqual([]);
  const time = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(time + 31_000);
  try {
    expect(f.presentation(f.a)).toEqual([]);
    expect(await f.list()).toEqual([{ token, minimumVersion: "0.190.0", label: "Fixture" }]);
    expect(f.calls()).toEqual(["settings:--version", "A:--version"]);
  } finally {
    clock.mockRestore();
  }
  expect(f.review().readiness.version).toBe("0.180.0");
  f.setVersion(f.a, "0.180.0");
  await expect(f.directory.admit("fixture", f.a)).rejects.toThrow(/Upgrade/);
  expect(f.presentation(f.a)).toEqual([]);
  expect(f.calls()).toEqual(["settings:--version", "A:--version", "A:--version"]);
  expect(await f.check(token)).toMatchObject({ status: "version-too-old", version: "0.180.0" });
  f.setVersion(f.a, "not a version");
  expect(await f.check(token)).toMatchObject({ status: "version-unknown" });
  expect(f.presentation(f.a)).toEqual([]);
  f.setVersion(f.a, "0.210.0");
  expect(await f.check(token)).toMatchObject({ status: "eligible", version: "0.210.0" });
  expect(f.presentation(f.a)).toHaveLength(1);
});

test("the workbench route rejects untrusted targets, unsafe input and stale approvals before execution", async () => {
  const f = fixture();
  f.approve();
  const [{ token }] = await f.list();
  for (const bad of [
    { action: "list", target: { noRepo: true } }, { action: "list" },
    { action: "list", target: { projectId: "a", cwd: f.a } },
    { action: "check", target: f.aTarget, token, requestId: crypto.randomUUID(), command: f.binary },
  ]) await expect(f.run(bad)).rejects.toThrow();
  await expect(f.run({ action: "list", target: f.aTarget }, {
    ...f.context, identity: { ...f.context.identity, windowKind: "pet" as "workbench" },
  })).rejects.toThrow();
  f.revoke();
  f.approve();
  await expect(f.check(token)).rejects.toThrow();
  const [current] = await f.list();
  f.updateWorkspace();
  await expect(f.check(current.token)).rejects.toThrow();
  const [updated] = await f.list();
  f.untrust();
  await expect(f.check(updated.token)).rejects.toThrow();
  expect(await f.list()).toEqual([]);
  expect(f.calls()).toEqual([]);
});

test("cancellation, concurrency and a changed workspace fence version publication", async () => {
  const f = fixture();
  f.approve();
  const [{ token }] = await f.list();
  const id = crypto.randomUUID();
  const cancelledBeforeDispatch = crypto.randomUUID();
  await f.cancel(cancelledBeforeDispatch);
  await expect(f.check(token, f.aTarget, cancelledBeforeDispatch)).rejects.toThrow();
  expect(f.calls()).toEqual([]);
  writeFileSync(f.block, "");
  const inFlight = f.check(token, f.aTarget, id).catch((error) => error as Error);
  while (f.calls().length === 0) await Bun.sleep(10);
  await expect(f.check(token)).rejects.toThrow();
  await f.cancel(id, { ...f.context, documentSignal: new AbortController().signal });
  await expect(f.check(token)).rejects.toThrow(/already pending/);
  await f.cancel(id);
  expect(await inFlight).toBeInstanceOf(Error);
  expect(f.calls()).toEqual(["A:--version"]);
  expect(f.presentation(f.a)[0]?.workspaceVersionExpiresAt).toBeUndefined();

  const changed = f.check(token).catch((error) => error as Error);
  while (f.calls().length === 1) await Bun.sleep(10);
  f.updateWorkspace();
  rmSync(f.block);
  expect(await changed).toBeInstanceOf(Error);
  expect(f.presentation(f.a)[0]?.workspaceVersionExpiresAt).toBeUndefined();
  const [fresh] = await f.list();
  expect(await f.check(fresh.token)).toMatchObject({ status: "eligible" });
  writeFileSync(f.block, "");
  const revoked = f.check(fresh.token).catch((error) => error as Error);
  while (f.calls().length === 3) await Bun.sleep(10);
  f.revoke();
  expect(await revoked).toBeInstanceOf(Error);
  f.approve();
  rmSync(f.block);
  const [approvedAgain] = await f.list();
  expect(approvedAgain.token).not.toEqual(fresh.token);
  await expect(f.check(fresh.token)).rejects.toThrow();
  expect(f.calls()).toEqual(Array(4).fill("A:--version"));
});

test("approved ACP without a trusted executor never enters the workspace probe", async () => {
  const f = fixture("acp");
  f.approve();
  expect(await f.list()).toEqual([]);
  await expect(f.check("a".repeat(64))).rejects.toThrow();
  expect(f.calls()).toEqual([]);
});

test("two workbench documents can use the same check ID and cancel only their own project probe", async () => {
  const f = fixture();
  f.approve();
  const [{ token: first }] = await f.list();
  const [{ token: second }] = await f.list(f.bTarget);
  const id = crypto.randomUUID();
  const otherDoc = new AbortController();
  const other: HostRequestContext = {
    ...f.context,
    documentSignal: otherDoc.signal,
    identity: { ...f.context.identity, webContentsId: 13, frameToken: "other" },
    assertCurrent() { otherDoc.signal.throwIfAborted(); },
  };
  writeFileSync(f.block, "");
  const a = f.check(first, f.aTarget, id).catch((error: unknown) => error);
  const b = f.run({ action: "check", target: f.bTarget, token: second, requestId: id }, other)
    .catch((error: unknown) => error);
  try {
    const deadline = Date.now() + 3000;
    while (f.calls().length !== 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(f.calls().sort()).toEqual(["A:--version", "B:--version"]);
    await f.cancel(id, other);
    expect(await b).toBeInstanceOf(Error);
  } finally {
    rmSync(f.block, { force: true });
    await Promise.allSettled([a, b]);
  }
  expect(await a).toMatchObject({ status: "eligible", version: "0.200.0" });
  await expect(f.directory.admit("fixture", f.b)).rejects.toThrow(/Upgrade/);
  expect(f.presentation(f.b)).toEqual([]);
  expect(f.presentation(f.a)).toHaveLength(1);
});
