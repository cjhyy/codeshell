import { afterEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostBusinessCalls } from "./business-calls.js";
import { ExternalRuntimeDirectory } from "./external-runtime-directory.js";
import { externalRuntimeSettingsOperation } from "./external-runtime-settings.js";
import { findOnPath } from "../../main/external-runtime-availability.js";
import type {
  RuntimeSettingsRequest,
  RuntimeSettingsSnapshot,
} from "../../shared/runtime-settings.js";

const roots: string[] = [];
const model = "external-runtime/codex-app-server/local-versions/fixture-model";
const low = "0.180.0";
const high = "0.200.0";
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(settingsVersion = high) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runtime-versions-")));
  roots.push(root);
  const descriptors = join(root, "external-runtimes");
  mkdirSync(descriptors);
  const log = join(root, "receipt.jsonl");
  const command = join(root, "version-fixture");
  const interpreter = realpathSync(process.execPath);
  const program = `#!${interpreter}
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
const cwd = realpathSync(process.cwd());
if (realpathSync(process.argv[1]) !== ${JSON.stringify(command)} ||
    process.argv.length !== 3 || process.argv[2] !== "--version" ||
    realpathSync(process.execPath) !== ${JSON.stringify(interpreter)} ||
    !cwd.startsWith(${JSON.stringify(root + "/")})) process.exit(91);
const check = process.env.XDG_CONFIG_HOME !== undefined;
if (check && process.env.HOME !== cwd) process.exit(92);
const controls = check ? ${JSON.stringify(root)} : cwd;
const version = readFileSync(join(controls, "version"), "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ marker: "cr7-version-fixture", cwd, check, version }) + "\\n");
while (existsSync(join(controls, "hold")) || existsSync(join(controls, "hold-" + version))) {
  await new Promise(resolve => setTimeout(resolve, 10));
}
if (existsSync(join(controls, "fail"))) process.exit(93);
console.log("fixture " + version);
`;
  writeFileSync(command, program, { mode: 0o700 });
  writeFileSync(join(root, "version"), settingsVersion);
  writeFileSync(
    join(descriptors, "review.json"),
    JSON.stringify({
      id: "local-versions",
      displayName: "Version fixture",
      protocol: "codex-app-server",
      launch: { command: "version-fixture", args: ["app-server"] },
      minimumVersion: "0.190.0",
      modelSource: "static",
      models: [{ id: "fixture-model" }],
      options: ["model"],
    }),
  );
  const environment = { PATH: root };
  const directory = new ExternalRuntimeDirectory(root, environment);
  const host = new HostBusinessCalls({
    "external-runtime/settings": externalRuntimeSettingsOperation(directory, () => true, root),
  });
  const identity = (file: string) => {
    const info = lstatSync(file, { bigint: true });
    return [info.dev, info.ino, info.mtimeNs, info.ctimeNs];
  };
  const pinned = identity(command);
  const pinnedInterpreter = identity(interpreter);
  const pin = () => {
    expect(findOnPath("version-fixture", environment.PATH)).toBe(command);
    expect(realpathSync(command)).toBe(command);
    expect(identity(command)).toEqual(pinned);
    expect(readFileSync(command, "utf8")).toBe(program);
    expect(realpathSync(interpreter)).toBe(interpreter);
    expect(identity(interpreter)).toEqual(pinnedInterpreter);
  };
  const invoke = async (input: RuntimeSettingsRequest, requestId: string = crypto.randomUUID()) => {
    if (input.action === "test") pin();
    const result = (await host.run(
      requestId,
      "external-runtime/settings",
      input,
    )) as RuntimeSettingsSnapshot;
    const row = result.rows[0];
    if (row.state === "invalid") throw Error("Version fixture was not registered");
    return row;
  };
  const initial = await invoke({ action: "list" });
  const approved = await invoke({ action: "approve", token: initial.token });
  expect(existsSync(log)).toBe(false);
  function rows() {
    if (!existsSync(log)) return [];
    const result = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(result.every((row) => row.marker === "cr7-version-fixture")).toBe(true);
    return result;
  }
  return {
    root,
    approved,
    directory,
    invoke,
    cancel: (requestId: string) => host.revoke(requestId),
    rows,
    environment,
    admit(cwd: string, owner = directory) {
      pin();
      return owner.admit(approved.id, cwd);
    },
    cwd(version: string) {
      const cwd = mkdtempSync(join(root, "workspace-"));
      writeFileSync(join(cwd, "version"), version);
      return cwd;
    },
  };
}

test.each([
  [high, low],
  [low, high],
])(
  "settings observes %s but startup uses the workspace version %s",
  async (settingsVersion, workspaceVersion) => {
    const f = await fixture(settingsVersion);
    const cwd = f.cwd(workspaceVersion);
    expect((await f.invoke({ action: "test", token: f.approved.token })).version).toBe(
      settingsVersion,
    );
    expect(f.directory.modelPresentation(model, "", true)).toHaveLength(
      settingsVersion === low ? 0 : 1,
    );
    if (workspaceVersion === low) await expect(f.admit(cwd)).rejects.toThrow(/Upgrade/);
    else await expect(f.admit(cwd)).resolves.toMatchObject({ descriptor: { id: f.approved.id } });
    expect(f.rows().map(({ check, version }) => [check, version])).toEqual([
      [true, settingsVersion],
      [false, workspaceVersion],
    ]);
    // Workspace admission does not overwrite the settings observation.
    expect((await f.invoke({ action: "list" })).version).toBe(settingsVersion);
  },
);

async function waitForProbe(rows: () => unknown[]) {
  const deadline = Date.now() + 3000;
  while (!rows().length && Date.now() < deadline) await Bun.sleep(10);
  expect(rows()).toHaveLength(1);
}

test.each([
  [high, low],
  [low, high],
])(
  "a pending %s workspace does not share its probe with a %s workspace",
  async (firstVersion, otherVersion) => {
    const f = await fixture();
    const first = f.cwd(firstVersion);
    const other = f.cwd(otherVersion);
    const hold = join(first, "hold");
    writeFileSync(hold, "");
    const firstProbe = f.admit(first).catch((error) => error);
    const duplicate = f.admit(first).catch((error) => error);
    let otherProbe: Promise<unknown> | undefined;
    try {
      await waitForProbe(f.rows);
      otherProbe = f.admit(other).catch((error) => error);
      const deadline = Date.now() + 1500;
      while (f.rows().length < 2 && Date.now() < deadline) await Bun.sleep(10);
      expect(f.rows().map(({ cwd }) => cwd)).toEqual([first, other]);
      const result = await otherProbe;
      if (otherVersion === low) expect(result).toBeInstanceOf(Error);
      else expect(result).toMatchObject({ descriptor: { id: f.approved.id } });
    } finally {
      rmSync(hold, { force: true });
      await Promise.all([firstProbe, duplicate, otherProbe]);
    }
    const result = await firstProbe;
    if (firstVersion === low) expect(result).toBeInstanceOf(Error);
    else expect(result).toMatchObject({ descriptor: { id: f.approved.id } });
    const joined = await duplicate;
    if (firstVersion === low)
      expect(joined).toMatchObject({ message: expect.stringContaining("Upgrade") });
    else expect(joined).toMatchObject({ descriptor: { id: f.approved.id } });
    if (otherVersion === high) await f.admit(other);
    else await expect(f.admit(other)).rejects.toThrow(/Upgrade/);
    expect(f.rows()).toHaveLength(2);
  },
);

test("workspace admission proceeds while a settings observation is pending", async () => {
  const f = await fixture();
  const cwd = f.cwd(low);
  const hold = join(f.root, "hold");
  writeFileSync(hold, "");
  const checking = f.invoke({ action: "test", token: f.approved.token }).catch((error) => error);
  let starting: Promise<unknown> | undefined;
  try {
    await waitForProbe(f.rows);
    starting = f.admit(cwd).catch((error) => error);
    const deadline = Date.now() + 1500;
    while (f.rows().length < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(f.rows().map(({ check, version }) => [check, version])).toEqual([
      [true, high],
      [false, low],
    ]);
    expect(await starting).toMatchObject({ message: expect.stringContaining("Upgrade") });
  } finally {
    rmSync(hold, { force: true });
    await Promise.all([checking, starting]);
  }
  expect(await checking).toMatchObject({ version: high, check: "preflight" });
});

test("a superseded settings check cannot return or publish its older version", async () => {
  const f = await fixture(low);
  const hold = join(f.root, "hold-" + low);
  writeFileSync(hold, "");
  const old = f.invoke({ action: "test", token: f.approved.token }).catch((error) => error);
  try {
    await waitForProbe(f.rows);
    writeFileSync(join(f.root, "version"), high);
    const latest = await f.invoke({ action: "test", token: f.approved.token });
    expect(latest).toMatchObject({ version: high, check: "preflight" });
  } finally {
    rmSync(hold, { force: true });
    await old;
  }
  expect(await old).toMatchObject({ message: expect.stringContaining("replaced") });
  expect(await f.invoke({ action: "list" })).toMatchObject({ version: high, check: "preflight" });
  expect(f.rows().map(({ version }) => version)).toEqual([low, high]);
});

test("ordinary failed probes recover and valid probes remain scoped to PATH, grant and Host lifetime", async () => {
  const f = await fixture();
  const cwd = f.cwd("unreadable");
  await expect(f.admit(cwd)).rejects.toThrow(/Could not verify/);
  writeFileSync(join(cwd, "version"), high);
  await f.admit(cwd);
  await f.admit(cwd);
  const tail = join(f.root, "path-tail");
  mkdirSync(tail);
  f.environment.PATH += (process.platform === "win32" ? ";" : ":") + tail;
  await f.admit(cwd);
  const current = await f.invoke({ action: "list" });
  const revoked = await f.invoke({ action: "revoke", token: current.token });
  await expect(f.admit(cwd)).rejects.toThrow(/awaiting local approval/);
  await f.invoke({ action: "approve", token: revoked.token });
  await f.admit(cwd);
  const cold = new ExternalRuntimeDirectory(f.root, f.environment);
  await f.admit(cwd, cold);
  expect(f.rows().map(({ version }) => version)).toEqual(["unreadable", high, high, high, high]);
});

test.each([
  { settings: high, fallback: "eligible", needsWorkspace: false },
  { settings: undefined, fallback: "version-unchecked", needsWorkspace: false },
  { settings: low, fallback: "version-too-old", needsWorkspace: true },
  { settings: "unreadable", fallback: "version-unknown", needsWorkspace: true },
])("only workspace-dependent choices expire when Settings is $fallback", async ({
  settings,
  fallback,
  needsWorkspace,
}) => {
  const f = await fixture(settings);
  const workspace = f.cwd(high);
  const unverified = f.cwd(high);
  if (settings !== undefined) await f.invoke({ action: "test", token: f.approved.token });
  expect((await f.invoke({ action: "list" })).availability).toBe(fallback);
  await f.admit(workspace);
  const list = (cwd?: string) => f.directory.modelEntries("", true, cwd, false, true);
  const info = (cwd?: string) => f.directory.modelPresentation(model, "", true, cwd);
  const visibleWithoutWorkspace = needsWorkspace ? [] : [model];
  for (const cwd of [undefined, unverified]) {
    expect((await list(cwd)).map(({ key }) => key)).toEqual(visibleWithoutWorkspace);
    expect(info(cwd).map(({ key }) => key)).toEqual(visibleWithoutWorkspace);
  }

  const fresh = await list(workspace);
  expect(fresh.map(({ key }) => key)).toEqual([model]);
  expect(info(workspace)).toEqual(fresh);
  const expires = fresh[0].workspaceVersionExpiresAt;
  if (needsWorkspace) expect(expires).toBeGreaterThan(Date.now());
  else expect(fresh[0]).not.toHaveProperty("workspaceVersionExpiresAt");

  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
  try {
    const expired = await list(workspace);
    expect(expired.map(({ key }) => key)).toEqual(visibleWithoutWorkspace);
    expect(info(workspace)).toEqual(expired);
    for (const row of expired) expect(row).not.toHaveProperty("workspaceVersionExpiresAt");
    expect(f.rows().map(({ version }) => version)).toEqual(
      settings === undefined ? [high] : [settings, high],
    );

    // Presentation may fall back to Settings, but launch must recheck this workspace.
    writeFileSync(join(workspace, "version"), low);
    await expect(f.admit(workspace)).rejects.toThrow(/Upgrade/);
    expect(await list(workspace)).toEqual([]);
    expect(info(workspace)).toEqual([]);
    expect(f.rows().at(-1)).toMatchObject({ check: false, version: low });
  } finally {
    clock.mockRestore();
  }
});

test("a qualified workspace can select its own runtime while the private setting stays low", async () => {
  const f = await fixture(low);
  const cwd = f.cwd(high);
  const before = await f.invoke({ action: "test", token: f.approved.token });
  expect(before).toMatchObject({ version: low, availability: "version-too-old" });
  await f.admit(cwd);
  const other = f.cwd(low);
  const keys = async (path?: string) => {
    const listed = await f.directory.modelEntries("", true, path);
    return {
      list: listed.map(({ key }) => key),
      info: f.directory.modelPresentation(model, "", true, path).map(({ key }) => key),
    };
  };
  const eligible = { list: [model], info: [model] };
  const hidden = { list: [], info: [] };
  const [presented] = await f.directory.modelEntries("", true, cwd, false, true);
  expect(presented.workspaceVersionExpiresAt).toBeGreaterThan(Date.now());
  expect(f.directory.modelPresentation(model, "", true, cwd)[0].workspaceVersionExpiresAt)
    .toBe(presented.workspaceVersionExpiresAt);
  expect(f.rows().map(({ version }) => version)).toEqual([low, high]);
  expect(await keys(cwd)).toEqual(eligible);
  expect(await keys(other)).toEqual(hidden);
  expect(await keys()).toEqual(hidden);
  const future = Date.now() + 31_000;
  const now = spyOn(Date, "now").mockReturnValue(future);
  try {
    expect(await f.invoke({ action: "list" })).toMatchObject({
      version: low,
      availability: "version-too-old",
    });
    expect(await keys(cwd)).toEqual(hidden);
    expect(await keys()).toEqual(hidden);
    await f.admit(cwd);
    expect(await keys(cwd)).toEqual(eligible);
  } finally {
    now.mockRestore();
  }
  renameSync(cwd, cwd + "-replaced");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "version"), low);
  expect(await keys(cwd)).toEqual(hidden);
  expect(await keys(other)).toEqual(hidden);
  expect(f.rows().map(({ version }) => version)).toEqual([low, high, high]);
});

test("workspace list and single-key reads reject a known low workspace and forget a revoked generation", async () => {
  const f = await fixture(high);
  const cwd = f.cwd(low);
  await f.invoke({ action: "test", token: f.approved.token });
  expect(f.directory.modelPresentation(model, "", true)).toHaveLength(1);
  await expect(f.admit(cwd)).rejects.toThrow(/Upgrade/);
  expect(f.directory.modelPresentation(model, "", true, cwd)).toEqual([]);
  expect(await f.directory.modelEntries("", true, cwd)).toEqual([]);
  expect(f.directory.modelPresentation(model, "", true)).toHaveLength(1);
  const verified = f.cwd(high);
  await f.admit(verified);
  expect(f.directory.modelPresentation(model, "", true, verified)).toHaveLength(1);
  const current = await f.invoke({ action: "list" });
  const revoked = await f.invoke({ action: "revoke", token: current.token });
  expect(f.directory.modelPresentation(model, "", true, verified)).toEqual([]);
  const renewed = await f.invoke({ action: "approve", token: revoked.token });
  writeFileSync(join(f.root, "version"), low);
  await f.invoke({ action: "test", token: renewed.token });
  expect(f.directory.modelPresentation(model, "", true, verified)).toEqual([]);
  expect(await f.directory.modelEntries("", true, verified)).toEqual([]);
  await f.admit(verified);
  expect(f.directory.modelPresentation(model, "", true, verified)).toHaveLength(1);
  expect((await f.directory.modelEntries("", true, verified)).map((row) => row.key)).toEqual([
    model,
  ]);
  expect(f.rows().map((row) => row.version)).toEqual([high, low, high, low, high]);
});

test("running, canceled and failed settings retries preserve a completed low version", async () => {
  const f = await fixture(low);
  const { token } = f.approved;
  const lookup = async () => ({
    settings: (await f.invoke({ action: "refresh" })).availability,
    list: (await f.directory.modelEntries("", true)).map((row) => row.key),
    info: f.directory.modelPresentation(model, "", true).map((row) => row.key),
  });
  const blocked = { settings: "version-too-old", list: [], info: [] };
  await f.invoke({ action: "test", token });
  expect(await lookup()).toEqual(blocked);
  const hold = join(f.root, "hold");
  writeFileSync(hold, "");
  const checking = f.invoke({ action: "test", token }, "retest").catch((error) => error);
  try {
    await waitForProbe(() => f.rows().slice(1));
    expect(await lookup()).toEqual(blocked);
  } finally {
    f.cancel("retest");
    await checking;
    rmSync(hold, { force: true });
  }
  expect(await checking).toBeInstanceOf(Error);
  expect(await lookup()).toEqual(blocked);
  const fail = join(f.root, "fail");
  writeFileSync(fail, "");
  expect(await f.invoke({ action: "test", token })).toMatchObject({ check: "failed" });
  rmSync(fail);
  expect(await lookup()).toEqual(blocked);
  writeFileSync(join(f.root, "version"), "unreadable");
  expect(await f.invoke({ action: "test", token })).toMatchObject({
    availability: "version-unknown",
    version: low,
  });
  expect(await lookup()).toEqual({ ...blocked, settings: "version-unknown" });
  writeFileSync(join(f.root, "version"), high);
  expect(await f.invoke({ action: "test", token })).toMatchObject({ availability: "eligible" });
  expect(await lookup()).toEqual({ settings: "eligible", list: [model], info: [model] });
  expect(f.rows().map((row) => row.version)).toEqual([low, low, low, "unreadable", high]);
});

test("a new grant distinguishes an untested version from an unrecognized completed observation", async () => {
  const f = await fixture("unreadable");
  expect((await f.invoke({ action: "list" })).availability).toBe("version-unchecked");
  await f.invoke({ action: "test", token: f.approved.token });
  expect((await f.invoke({ action: "list" })).availability).toBe("version-unknown");
  expect(f.directory.modelPresentation(model, "", true)).toEqual([]);
});

test("a completed low workspace check blocks an older qualifying launch and recovery probes independently", async () => {
  const f = await fixture();
  const cwd = f.cwd(high);
  const hold = join(cwd, "hold-" + high);
  writeFileSync(hold, "");
  const old = f.admit(cwd).catch((error: unknown) => error);
  const scope = "registered-A";
  const [{ token }] = f.directory.workspaceVersionChoices(scope);
  const check = () => f.directory.checkWorkspaceVersion(scope, token, cwd, new AbortController().signal, async () => {});
  try {
    await waitForProbe(f.rows);
    writeFileSync(join(cwd, "version"), low);
    expect(await check()).toEqual({ status: "version-too-old", version: low });
    expect(f.directory.modelPresentation(model, "", true, cwd)).toEqual([]);
  } finally {
    rmSync(hold, { force: true });
    await old;
  }
  expect(await old).toEqual(expect.objectContaining({ message: expect.stringContaining("Upgrade") }));
  await expect(f.admit(cwd)).rejects.toThrow(/Upgrade/);
  expect(f.rows().map(({ version }) => version)).toEqual([high, low, low]);
  writeFileSync(join(cwd, "version"), high);
  expect(await check()).toEqual({ status: "eligible", version: high });
  await f.admit(cwd);
  expect(f.rows().map(({ version }) => version)).toEqual([high, low, low, high, high]);
});
