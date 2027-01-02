import { expect, test, jest, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { BUILTIN_CATALOG } from "@cjhyy/code-shell-core/internal";
import * as desktopLogger from "../desktop-logger.js";
import { persistMobileNativeModel, prepareMobileNativeModel } from "./native-model.js";
import { hasPersistedMobileInput, MobileNativeSubmissions } from "./native-submissions.js";
import { getProjectStore } from "../project-store.js";
import {
  mobileSessionCommandAuthority,
  mobileSessionReadAuthority,
} from "./output-recovery-authority.js";
import {
  MobileExternalRuntimeCommands,
  isPersistedExternalRuntime,
  persistedExternalRuntimeModelKey,
  type MobileExternalRuntimeCommandsDeps,
} from "./external-runtime-commands.js";
import {
  ExternalRuntimeApprovals,
  type ExternalApprovalEvent,
} from "../external-runtime-approvals.js";
import type { BrowserWindow } from "electron";
import type { ExternalRuntimeControlStartRequest } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { startMobileExternalRuntime } from "./start-external-runtime.js";

/** Fake runtime objects stand in for sessions; Main sees only their start epoch. */
const runtimeEpochs = new WeakMap<object, number>();
let nextRuntimeEpoch = 0;
function epochOf(runtime: object | undefined): number | undefined {
  if (!runtime) return undefined;
  let epoch = runtimeEpochs.get(runtime);
  if (epoch === undefined) runtimeEpochs.set(runtime, (epoch = ++nextRuntimeEpoch));
  return epoch;
}

/** Main's mirror over a fake service whose `get` returns its current runtime object. */
function mirrorOf(service: any) {
  return {
    runtimeEpoch: (id: string) => epochOf(service?.get(id)),
    hasSession: (id: string) => !!service?.get(id),
    getCwd: (id: string, owner?: number) => service.getCwd(id, owner),
    captureActiveRun: (id: string, owner: number) => service.captureActiveRun(id, owner),
  };
}

function nativeAuthority() {
  let valid = true;
  return {
    stamp: "canonical-session/root-incarnation",
    cwd: "/actual-worktree",
    mainRoot: "/main",
    projectId: "actual-project",
    rootId: "actual-root",
    fresh: false,
    assertCurrent: () => {
      if (!valid) throw new Error("root revoked");
    },
    revoke: () => {
      valid = false;
    },
  };
}

function nativeConfiguration() {
  return {
    settings: {
      modelConnections: [
        {
          id: "configured-text",
          catalogId: "ollama",
          tag: "text",
          model: "owned-custom-model-not-in-presets",
        },
      ],
      credentials: [],
    },
    sessionProfile: undefined,
    profile: {},
    catalog: structuredClone(BUILTIN_CATALOG),
  } as unknown as ReturnType<NonNullable<Parameters<typeof prepareMobileNativeModel>[3]>>;
}

test("native selection resolves configured custom text models only in the authorized workspace", () => {
  const authority = nativeAuthority(),
    config = nativeConfiguration();
  const read = (id: string, cwd: string) => {
    expect(id).toBe("session");
    expect(cwd).toBe("/actual-worktree");
    return config;
  };
  const selected = prepareMobileNativeModel("session", "configured-text", authority, read);
  expect(selected.configuredModel.id).toBe("configured-text");
  expect(selected.projectId).toBe("actual-project");
  selected.assertCurrent();
  expect(() => prepareMobileNativeModel("session", "missing", authority, read)).toThrow();
  config.settings.modelConnections![0]!.tag = "image";
  expect(() => prepareMobileNativeModel("session", "configured-text", authority, read)).toThrow();
});

test("native selection rejects credential, catalog and profile drift after preparation", () => {
  for (const change of ["model", "credential", "catalog", "profile", "root"]) {
    const authority = nativeAuthority(),
      config = nativeConfiguration();
    const selected = prepareMobileNativeModel(
      "session",
      "configured-text",
      authority,
      () => config,
    );
    if (change === "model") config.settings.modelConnections![0]!.model = "changed";
    if (change === "credential") config.settings.modelConnections![0]!.credentialId = "missing";
    if (change === "catalog") config.catalog = [];
    if (change === "profile") config.profile = { name: "missing-profile" };
    if (change === "root") authority.revoke();
    expect(() => selected.assertCurrent()).toThrow();
  }
  const config = nativeConfiguration();
  config.settings.modelConnections![0]!.catalogId = "openai";
  expect(() =>
    prepareMobileNativeModel("session", "configured-text", nativeAuthority(), () => config),
  ).toThrow();
});

test("native configuration reads the actual Session workspace and persisted profile without fallback", () => {
  const cwd = mkdtempSync(join(tmpdir(), "native-config-owned-"));
  const other = mkdtempSync(join(tmpdir(), "native-config-other-"));
  const manager = new SessionManager(),
    id = "owned-native-configuration";
  mkdirSync(join(cwd, ".code-shell"));
  const file = join(cwd, ".code-shell", "settings.json");
  writeFileSync(file, JSON.stringify(nativeConfiguration().settings));
  manager.create(cwd, "initial", "openai", id);
  try {
    const authority = { ...nativeAuthority(), cwd };
    const selected = prepareMobileNativeModel(id, "configured-text", authority);
    expect(selected.configuredModel.id).toBe("configured-text");
    expect(() =>
      prepareMobileNativeModel(id, "configured-text", { ...authority, cwd: other }),
    ).toThrow();
    manager.updateSessionState(id, { workspaceProfile: "missing-owned-profile" });
    expect(() => selected.assertCurrent()).toThrow(/profile is unavailable/);
    expect(() => prepareMobileNativeModel(id, "configured-text", authority)).toThrow(
      /profile is unavailable/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    rmSync(join(sessionsRoot(), id), { recursive: true, force: true });
  }
});

test("native intent receipts are atomic, bind model and permission, and never resubmit uncertainty", async () => {
  const authority = nativeAuthority();
  let reads = 0;
  const store = new MobileNativeSubmissions({ authorizeNative: async () => authority }, () => {
    reads++;
    return false;
  });
  const event = {
    type: "chat.send" as const,
    text: "owned input",
    clientMessageId: "input",
    nativeConnectionId: "configured-text",
  };
  const first = await store.begin("tab", "phone", "session", event, "default");
  expect((await store.begin("tab", "phone", "session", event, "default")).cached).toMatchObject({
    uncertain: true,
  });
  for (const changed of [
    { ...event, nativeConnectionId: "other" },
    { ...event, text: "changed" },
    { ...event, modelKey: "codex/test" },
    { ...event, modelTraceSource: "changed-origin" },
    {
      ...event,
      attachments: [
        {
          clientId: "image",
          transport: "upload" as const,
          uploadId: "u",
          name: "x",
          mime: "image/png" as const,
          size: 1,
        },
      ],
    },
  ])
    await expect(store.begin("tab", "phone", "session", changed, "default")).rejects.toThrow(
      /内容或模型/,
    );
  await expect(
    store.begin("tab", "phone", "session", event, "bypassPermissions"),
  ).rejects.toThrow();
  first.settle?.({
    ok: true,
    cwd: authority.cwd,
    clientMessageId: "input",
    metas: [],
    summaries: [],
  });
  expect((await store.begin("new-tab", "phone", "session", event, "default")).cached).toMatchObject(
    { ok: true },
  );
  expect(reads).toBe(1);
  authority.revoke();
  await expect(store.begin("tab", "phone", "session", event, "default")).rejects.toThrow(
    "root revoked",
  );
});

test("native durable IDs with no Host receipt reject rather than replay or claim a model", async () => {
  const store = new MobileNativeSubmissions(
    { authorizeNative: async () => nativeAuthority() },
    () => true,
  );
  await expect(
    store.begin(
      "tab",
      "phone",
      "session",
      {
        type: "chat.send",
        text: "owned",
        clientMessageId: "already-persisted",
        nativeConnectionId: "deleted-connection",
      },
      "default",
    ),
  ).rejects.toThrow(/已被接受/);
});

function harness(
  extra: Pick<
    MobileExternalRuntimeCommandsDeps,
    "approvals" | "approvalEvent" | "isGoalConsentTrusted"
  > = {},
) {
  let authenticated = true,
    stamp = "session-incarnation/project-root",
    owner: number | undefined = 77;
  let revision = 0;
  let runtime = {};
  let exists = true,
    external = true;
  let beforeInput: (() => Promise<void>) | undefined;
  let accepts = 0,
    physical = 0,
    cancelled = 0;
  let queued = false;
  let run = "run-a";
  const service = {
    get: () => runtime,
    getCwd: () => "/workspace",
    captureActiveRun: () => ({ runtimeEpoch: epochOf(runtime)!, runId: run }),
    interrupt: async (
      _id: string,
      _owner: number,
      expected: { runtimeEpoch: number; runId: string },
    ) => {
      if (epochOf(runtime) !== expected.runtimeEpoch || run !== expected.runId)
        throw new Error("stale run");
      cancelled++;
    },
    send: async (_id: string, _input: unknown, actualOwner: number, _goal: unknown, hooks: any) => {
      expect(actualOwner).toBe(77);
      beforeInput = async () => {
        await hooks.beforeInput();
        afterBeforeInput?.();
        hooks.assertInputOwner?.();
        physical++;
        accepts++;
        hooks.accepted();
      };
      if (!queued) await beforeInput();
      return { ok: true, reason: "completed", streamed: true };
    },
  } as any;
  let afterBeforeInput: (() => void) | undefined;
  let afterAuthority: (() => void) | undefined;
  const commands = new MobileExternalRuntimeCommands({
    ...extra,
    authenticated: (viewer, device) => authenticated && viewer === "tab" && device === "phone",
    authority: async () => {
      const capturedStamp = stamp;
      const value = {
        stamp,
        cwd: "/workspace",
        projectId: "project",
        rootId: "root",
        assertCurrent: () => {
          if (stamp !== capturedStamp) throw new Error("project revoked before input");
        },
      };
      afterAuthority?.();
      return value;
    },
    owner: () => owner,
    ownerRevision: () => revision,
    control: () => service,
    mirror: mirrorOf(service),
    isExternal: () => external,
    exists: () => exists,
    attachmentPath: async (path) => path,
  });
  const select = () =>
    commands.observe({
      type: "session.select",
      sessionId: "external",
      viewerId: "tab",
      deviceId: "phone",
    });
  const request = {
    id: "request",
    params: { task: "hello", clientMessageId: "input", attachments: [] },
  };
  return {
    commands,
    service,
    select,
    disappear: () => {
      exists = false;
      external = false;
    },
    recreateNative: () => {
      exists = true;
      external = false;
    },
    request,
    physical: () => physical,
    cancelled: () => cancelled,
    queue: () => {
      queued = true;
    },
    beforeInput: () => beforeInput!(),
    accepts: () => accepts,
    revoke: () => {
      authenticated = false;
    },
    replace: () => {
      runtime = {};
    },
    changeProject: () => {
      stamp = "new-root";
    },
    replaceOwner: () => {
      revision++;
    },
    closeOwner: () => {
      owner = undefined;
    },
    ownedBy: (window: number | undefined) => {
      owner = window;
      revision++;
    },
    onAuthority: (fn: () => void) => {
      afterAuthority = fn;
    },
    afterBeforeInput: (fn: () => void) => {
      afterBeforeInput = fn;
    },
    changeRun: () => {
      run = "run-b";
    },
  };
}

test("a stop or open Goal question is a refusal but a broken control port remains unknown", async () => {
  const f = harness();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "external");
  const request = { ...f.request, params: { ...f.request.params, sessionInputToken: "reserved" } };
  for (const code of ["SESSION_COMMAND_STOPPED", "EXTERNAL_RUNTIME_GOAL_QUESTION_OPEN", "PORT_CLOSED"]) {
    f.service.send = async () => { throw Object.assign(Error("stopped"), { code }); };
    const reply = await target.submit(request);
    expect(!reply.ok && reply.answered === true).toBe(code !== "PORT_CLOSED");
  }
  expect(f.physical()).toBe(0);
});

test("an input still queued at the deadline is refused for good, and the late turn cannot send it", async () => {
  const f = harness();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "external");
  const send = f.service.send;
  let turnFree!: () => void;
  const previousTurn = new Promise<void>((resolve) => (turnFree = resolve));
  let late: Promise<unknown> | undefined;
  f.service.send = (...args: unknown[]) =>
    (late = previousTurn.then(() => send(...args)));
  jest.useFakeTimers();
  try {
    const reply = target.submit(f.request);
    await Promise.resolve();
    await Promise.resolve();
    jest.advanceTimersByTime(5_000);
    expect(await reply).toMatchObject({ ok: false, answered: true });
  } finally {
    jest.useRealTimers();
  }
  turnFree();
  await expect(late).rejects.toThrow("revoked");
  expect([f.physical(), f.accepts()]).toEqual([0, 0]);
});

test("an input past its last check is answered by the runtime, not by the queue deadline", async () => {
  const f = harness();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "external");
  let checked!: () => void;
  const passed = new Promise<void>((resolve) => (checked = resolve));
  let record!: () => void;
  const recorded = new Promise<void>((resolve) => (record = resolve));
  f.service.send = async (_id: string, _input: unknown, _owner: number, _goal: unknown, hooks: any) => {
    await hooks.beforeInput();
    hooks.assertInputOwner();
    checked();
    await recorded;
    hooks.accepted();
    return { ok: true };
  };
  jest.useFakeTimers();
  try {
    let settled = false;
    const reply = target.submit(f.request).finally(() => (settled = true));
    await passed;
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
    expect(settled).toBe(false);
    record();
    expect(await reply).toEqual({ ok: true });
  } finally {
    jest.useRealTimers();
  }
});

test("a refusal by the input checks is definite; a failure after they passed is not", async () => {
  const f = harness();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "external");
  f.service.send = async (_id: string, _input: unknown, _owner: number, _goal: unknown, hooks: any) => {
    await hooks.beforeInput();
    hooks.assertInputOwner();
    throw Error("journal failed");
  };
  const afterChecks = await target.submit(f.request);
  expect(!afterChecks.ok && afterChecks.answered).toBeFalsy();
  f.service.send = async (_id: string, _input: unknown, _owner: number, _goal: unknown, hooks: any) => {
    f.revoke();
    await hooks.beforeInput();
  };
  expect(await target.submit(f.request)).toMatchObject({ ok: false, answered: true });
});

test("external Mobile commands use independent authenticated selected socket, existing owner and producer", async () => {
  const f = harness();
  await expect(f.commands.prepare("tab", "phone", "external")).rejects.toThrow();
  await f.select();
  for (const [viewer, device, session] of [
    ["other-tab", "phone", "external"],
    ["tab", "other-phone", "external"],
    ["tab", "phone", "other"],
  ])
    await expect(f.commands.prepare(viewer, device, session)).rejects.toThrow();
  const target = await f.commands.prepare("tab", "phone", "external");
  expect(await target.submit(f.request)).toEqual({ ok: true });
  expect(f.physical()).toBe(1);
  expect(f.accepts()).toBe(1);
});

test("native model authority requires the exact authenticated selection and retires on root or producer changes", async () => {
  const f = harness();
  await f.select();
  await expect(f.commands.authorizeNative("tab", "phone", "external")).rejects.toThrow();
  f.recreateNative();
  await f.commands.observe({ type: "session.create", viewerId: "tab", deviceId: "phone" });
  await f.select();
  for (const args of [
    ["other", "phone", "external"],
    ["tab", "other", "external"],
    ["tab", "phone", "other"],
  ])
    await expect(f.commands.authorizeNative(args[0], args[1], args[2]!)).rejects.toThrow();
  const target = await f.commands.authorizeNative("tab", "phone", "external");
  expect(target.cwd).toBe("/workspace");
  f.changeProject();
  expect(() => target.assertCurrent()).toThrow();
  expect(f.physical()).toBe(0);
});

test("native first send uses only the Host fresh grant and rejects same-ID replacement before injection", async () => {
  const f = harness();
  f.disappear();
  const authority = nativeAuthority();
  f.commands.created("tab", "phone", "external", authority);
  const target = await f.commands.authorizeNative("tab", "phone", "external");
  expect(target.fresh).toBe(true);
  expect(target.cwd).toBe("/actual-worktree");
  f.recreateNative();
  expect(() => target.assertCurrent()).toThrow();
  await expect(f.commands.authorizeNative("tab", "phone", "external")).rejects.toThrow();
});

test("re-selecting the tab's own unpersisted new Session keeps its fresh grant", async () => {
  const f = harness();
  f.disappear();
  const authority = nativeAuthority();
  f.commands.created("tab", "phone", "external", authority);
  const select = (viewerId: string) =>
    f.commands.observe({
      type: "session.select",
      sessionId: "external",
      viewerId,
      deviceId: "phone",
    });
  // Output recovery / a list click re-selects the new chat before its first turn.
  await select("tab");
  expect(() => f.commands.captureSelectedAuthority("tab", "phone", "external")).not.toThrow();
  expect((await f.commands.authorizeNative("tab", "phone", "external")).fresh).toBe(true);
  // Another tab cannot borrow it by selecting the same unpersisted ID.
  await select("other-tab");
  expect(() => f.commands.captureSelectedAuthority("other-tab", "phone", "external")).toThrow();
  // A revoked project root still retires the grant on re-selection.
  authority.revoke();
  await select("tab");
  expect(() => f.commands.captureSelectedAuthority("tab", "phone", "external")).toThrow();
});

test("a new Session follows its device to the next connection only while its first files arrive", async () => {
  const online = new Set(["old:phone"]);
  const uploading = new Set<string>();
  let exists = false;
  const authority = nativeAuthority();
  const commands = new MobileExternalRuntimeCommands({
    authenticated: (viewer, device) => online.has(viewer + ":" + device),
    authority: async () => nativeAuthority(),
    owner: () => undefined,
    control: () => null,
    mirror: mirrorOf(undefined),
    isExternal: () => false,
    exists: () => exists,
    uploading: (device, id) => uploading.has(device + ":" + id),
    attachmentPath: async (path) => path,
  });
  const select = (viewerId: string, deviceId = "phone") => {
    online.add(viewerId + ":" + deviceId);
    return commands.observe({ type: "session.select", sessionId: "new", viewerId, deviceId });
  };
  const granted = (viewer: string, device = "phone") => {
    try {
      return commands.captureSelectedAuthority(viewer, device, "new").minted;
    } catch {
      return false;
    }
  };
  commands.created("old", "phone", "new", authority);
  await select("tab");
  expect(granted("tab")).toBe(false);
  uploading.add("phone:new");
  // A renewed connection takes over before the old one closes, and only one holds the grant.
  await select("renewed");
  expect([granted("renewed"), granted("old")]).toEqual([true, false]);
  // The connection is lost first, then the phone returns. Another device gets nothing.
  commands.left("renewed");
  uploading.add("stranger:new");
  await select("thief", "stranger");
  expect(granted("thief", "stranger")).toBe(false);
  await select("back");
  expect(granted("back")).toBe(true);
  // A Session that exists by now, or a revoked project, is never granted this way.
  commands.left("back");
  authority.revoke();
  await select("late");
  expect(granted("late")).toBe(false);
  exists = true;
  await select("later");
  expect(commands.captureSelectedAuthority("later", "phone", "new").fresh).toBe(false);
});

test("native authority cannot survive a selection change during its asynchronous project lookup", async () => {
  const f = harness();
  f.recreateNative();
  await f.select();
  f.onAuthority(() => f.commands.revoke("tab"));
  await expect(f.commands.authorizeNative("tab", "phone", "external")).rejects.toThrow();
  expect(f.physical()).toBe(0);
});

test("durable native input lookup is read-only, passes over damaged lines and rejects redirected storage", async () => {
  const id = "owned-native-receipt-lookup",
    dir = join(sessionsRoot(), id),
    file = join(dir, "transcript.jsonl");
  mkdirSync(dir, { recursive: true });
  try {
    const raw =
      JSON.stringify({
        type: "message",
        data: { role: "user", content: "synthetic 🙂".repeat(8000), clientMessageId: "accepted" },
      }) + "\n";
    writeFileSync(file, raw);
    expect(hasPersistedMobileInput(id, "accepted")).toBe(true);
    expect(hasPersistedMobileInput(id, "other")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(raw);
    // One damaged line must not keep the phone from ever sending to this Session again.
    writeFileSync(file, '{"truncated":\n' + raw + '{"truncated":');
    const store = new MobileNativeSubmissions({ authorizeNative: async () => nativeAuthority() });
    const send = (clientMessageId: string) =>
      store.begin(
        "tab",
        "phone",
        id,
        { type: "chat.send", text: "next", clientMessageId, nativeConnectionId: "configured-text" },
        "default",
      );
    await expect(send("accepted")).rejects.toThrow(/已被接受/);
    expect((await send("other")).cached).toBeUndefined();
    rmSync(file);
    writeFileSync(join(dir, "other.jsonl"), raw);
    symlinkSync(join(dir, "other.jsonl"), file);
    expect(() => hasPersistedMobileInput(id, "accepted")).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const change of ["revoke", "replace", "changeProject", "closeOwner"] as const) {
  test(`queued external input rechecks ${change} before any physical request`, async () => {
    const f = harness();
    await f.select();
    const target = await f.commands.prepare("tab", "phone", "external");
    f.queue();
    const result = target.submit(f.request);
    // The mock completes without acceptance; importantly the captured hook is still revalidated.
    await result;
    f[change]();
    await expect(f.beforeInput()).rejects.toThrow();
    expect(f.physical()).toBe(0);
    expect(f.accepts()).toBe(0);
  });
}

test("a phone Stop cannot substitute the active external run for the one on screen", async () => {
  const f = harness();
  await f.select();
  f.changeRun();
  expect(await f.commands.stop("tab", "phone", "external", "run-a")).toBe(false);
  expect(f.cancelled()).toBe(0);
  expect(await f.commands.stop("tab", "phone", "external", "run-b")).toBe(true);
  expect(f.cancelled()).toBe(1);
});

test("cancel checks the actual run after authority awaits and never cancels a later run", async () => {
  const f = harness();
  await f.select();
  let count = 0;
  f.onAuthority(() => {
    if (++count === 2) f.changeRun();
  });
  await expect(f.commands.stop("tab", "phone", "external")).rejects.toThrow("stale run");
  expect(f.cancelled()).toBe(0);
  f.onAuthority(() => {});
  await f.commands.stop("tab", "phone", "external");
  expect(f.cancelled()).toBe(1);
});

test("selection retirement while authority awaits cannot establish a late command grant", async () => {
  const f = harness();
  f.onAuthority(() => f.commands.revoke("tab"));
  await f.select();
  await expect(f.commands.prepare("tab", "phone", "external")).rejects.toThrow();
  expect(f.physical()).toBe(0);
});

test("retired external selection never falls back to Core after missing state or same-ID recreation", async () => {
  const f = harness();
  await f.select();
  f.disappear();
  f.commands.revoke("tab");
  expect(f.commands.isExternal("external", "tab")).toBe(true);
  await expect(f.commands.prepare("tab", "phone", "external")).rejects.toThrow();
  f.recreateNative();
  await f.select();
  expect(f.commands.isExternal("external", "tab")).toBe(true);
  expect(f.physical()).toBe(0);
  await f.commands.observe({ type: "session.create", viewerId: "tab", deviceId: "phone" });
  f.disappear();
  expect(f.commands.isExternal("unknown-explicit-session", "tab")).toBe(true);
  expect(f.commands.isExternal("new-mobile-session", "tab", true)).toBe(false);
});

test("persisted external provider cannot become native merely because its model field is missing or invalid", () => {
  expect(isPersistedExternalRuntime({ provider: "codex" })).toBe(true);
  expect(isPersistedExternalRuntime({ provider: "claude-code", model: "malformed" })).toBe(true);
  expect(isPersistedExternalRuntime({ model: "codex/synthetic" })).toBe(true);
  expect(isPersistedExternalRuntime({ provider: "other", model: "codex/synthetic" })).toBe(false);
  expect(
    isPersistedExternalRuntime({ model: "codex/synthetic", modelConnectionId: "native" }),
  ).toBe(false);
  expect(isPersistedExternalRuntime({ provider: "openai", model: "gpt-4o" })).toBe(false);
  expect(persistedExternalRuntimeModelKey({ provider: "codex", model: "fixture" })).toBe(
    "codex/fixture",
  );
  expect(persistedExternalRuntimeModelKey({ provider: "claude-code" })).toBe("claude-code/");
  expect(persistedExternalRuntimeModelKey({ provider: "openai", model: "gpt-4o" })).toBeUndefined();
});

test("project revocation after the final async check is fenced synchronously before physical input", async () => {
  const f = harness();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "external");
  f.afterBeforeInput(f.changeProject);
  expect((await target.submit(f.request)).ok).toBe(false);
  expect(f.physical()).toBe(0);
  expect(f.accepts()).toBe(0);
});

test("actual mounted project metadata fence rejects revocation after asynchronous authority returned", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "mobile-command-authority-"));
  const project = await getProjectStore().createFromPath(cwd);
  const manager = new SessionManager();
  const session = manager.create(cwd, "codex/synthetic", "codex");
  manager.migrateSessionMainRoot(
    session.state.sessionId,
    { projectId: project.id, mainRootId: project.roots[0]!.id },
    cwd,
  );
  try {
    const authority = await mobileSessionCommandAuthority(session.state.sessionId);
    expect(() => authority.assertCurrent()).not.toThrow();
    await getProjectStore().remove(project.id);
    expect(() => authority.assertCurrent()).toThrow("authority changed");
    expect(session.transcript.getEvents().filter((event) => event.type === "message")).toHaveLength(
      0,
    );
  } finally {
    rmSync(join(manager.getStorageDir(), session.state.sessionId), {
      recursive: true,
      force: true,
    });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("legacy native Session binds the currently registered project without inventing a persisted binding", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "mobile-legacy-authority-"));
  const project = await getProjectStore().createFromPath(cwd);
  const manager = new SessionManager();
  const session = manager.create(cwd, "gpt-4o", "openai");
  try {
    const authority = await mobileSessionCommandAuthority(session.state.sessionId);
    expect(() => authority.assertCurrent()).not.toThrow();
    expect(manager.readSessionState(session.state.sessionId)?.project).toBeUndefined();
    await getProjectStore().remove(project.id);
    expect(() => authority.assertCurrent()).toThrow();
  } finally {
    rmSync(join(manager.getStorageDir(), session.state.sessionId), {
      recursive: true,
      force: true,
    });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Mimi's own Session is readable by a selected phone tab but never a command target", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "mobile-mimi-authority-"));
  const project = await getProjectStore().createFromPath(cwd);
  const manager = new SessionManager();
  const session = manager.create(cwd, "gpt-4o", "openai", undefined, null, undefined, "pet");
  const sessionId = session.state.sessionId;
  try {
    await expect(mobileSessionCommandAuthority(sessionId)).rejects.toThrow("unavailable");
    const read = await mobileSessionReadAuthority(sessionId);
    expect(() => read.assertCurrent()).not.toThrow();
  } finally {
    await getProjectStore().remove(project.id);
    rmSync(join(manager.getStorageDir(), sessionId), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("actual worktree replacement after final async cancel authority cannot interrupt its captured run", async () => {
  const main = mkdtempSync(join(tmpdir(), "mobile-worktree-cancel-"));
  const cwd = join(main, "worktree");
  mkdirSync(cwd);
  const project = await getProjectStore().createFromPath(main);
  const manager = new SessionManager();
  const session = manager.create(main, "codex/synthetic", "codex");
  const sessionId = session.state.sessionId;
  manager.migrateSessionMainRoot(
    sessionId,
    { projectId: project.id, mainRootId: project.roots[0]!.id },
    main,
  );
  manager.setSessionWorkspace(sessionId, {
    root: cwd,
    kind: "worktree",
    worktree: { path: cwd, branch: "fixture", baseRef: "main", createdBy: "codeshell" },
  });
  const runtime = {};
  let cancelled = 0,
    reads = 0;
  const service = {
    get: () => runtime,
    getCwd: () => cwd,
    captureActiveRun: () => ({ runtimeEpoch: epochOf(runtime)!, runId: "actual-run" }),
    interrupt: async () => {
      cancelled++;
    },
  } as any;
  const commands = new MobileExternalRuntimeCommands({
    authenticated: () => true,
    authority: async () => {
      const authority = await mobileSessionCommandAuthority(sessionId);
      if (++reads === 3) {
        renameSync(cwd, join(main, "retired"));
        mkdirSync(cwd);
      }
      return authority;
    },
    owner: () => 77,
    control: () => service,
    mirror: mirrorOf(service),
    isExternal: () => true,
    exists: () => true,
    attachmentPath: async (path) => path,
  });
  try {
    await commands.observe({
      type: "session.select",
      viewerId: "tab",
      deviceId: "phone",
      sessionId,
    });
    await expect(commands.stop("tab", "phone", sessionId)).rejects.toThrow();
    expect(cancelled).toBe(0);
    expect(session.transcript.getEvents().filter((event) => event.type === "message")).toHaveLength(
      0,
    );
  } finally {
    await getProjectStore().remove(project.id);
    rmSync(join(manager.getStorageDir(), sessionId), { recursive: true, force: true });
    rmSync(main, { recursive: true, force: true });
  }
});

test("project binding changed during an actual asynchronous root probe cannot become a fresh command grant", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "mobile-await-authority-"));
  const store = getProjectStore();
  const project = await store.createFromPath(cwd);
  const manager = new SessionManager();
  const session = manager.create(cwd, "codex/synthetic", "codex");
  const sessionId = session.state.sessionId;
  manager.migrateSessionMainRoot(
    sessionId,
    { projectId: project.id, mainRootId: project.roots[0]!.id },
    cwd,
  );
  const get = store.get;
  let changed = false;
  store.get = async (id) => {
    const result = await get.call(store, id);
    if (id === project.id && !changed) {
      changed = true;
      manager.updateSessionState(sessionId, {
        project: { projectId: "replacement-project", mainRootId: "replacement-root" },
      });
    }
    return result;
  };
  try {
    await expect(mobileSessionCommandAuthority(sessionId)).rejects.toThrow();
    expect(changed).toBe(true);
    expect(session.transcript.getEvents().filter((event) => event.type === "message")).toHaveLength(
      0,
    );
  } finally {
    store.get = get;
    await store.remove(project.id);
    rmSync(join(manager.getStorageDir(), sessionId), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("command capacity rejects a new viewer without forgetting an old external producer identity", async () => {
  let external = true;
  const commands = new MobileExternalRuntimeCommands({
    authenticated: () => true,
    authority: async () => ({ stamp: "same-incarnation", cwd: "/workspace", assertCurrent() {} }),
    owner: () => 77,
    control: () => null,
    mirror: mirrorOf(null),
    isExternal: () => external,
    exists: () => true,
    attachmentPath: async (path) => path,
  });
  for (let i = 0; i < 129; i++)
    await commands.observe({
      type: "session.select",
      sessionId: "same-id",
      viewerId: `tab-${i}`,
      deviceId: "phone",
    });
  external = false; // A later native Session reuses the old external ID.
  expect(commands.isExternal("same-id", "tab-0")).toBe(true);
  expect(commands.isExternal("same-id", "tab-128")).toBe(true);
  await expect(commands.prepare("tab-128", "phone", "same-id")).rejects.toThrow(
    "selection unavailable",
  );
});

test("an explicit existing native Session needs the current viewer selection, while a freshly minted native route remains available", async () => {
  const commands = new MobileExternalRuntimeCommands({
    authenticated: () => true,
    authority: async () => ({ stamp: "native-incarnation", cwd: "/workspace", assertCurrent() {} }),
    owner: () => undefined,
    control: () => null,
    mirror: mirrorOf(null),
    isExternal: () => false,
    exists: (id) => id !== "fresh-device-native",
    attachmentPath: async (path) => path,
  });
  expect(commands.isExternal("native", "tab")).toBe(true);
  expect(commands.isExternal("native", "tab", true)).toBe(true);
  expect(commands.isExternal("fresh-device-native", "tab", true)).toBe(false);
  await commands.observe({
    type: "session.select",
    sessionId: "native",
    viewerId: "tab",
    deviceId: "phone",
  });
  expect(commands.isExternal("native", "tab")).toBe(false);
  expect(commands.isExternal("unselected-native", "tab")).toBe(true);
});

test("a recovery authority is bound to the selected tab, owner and exact selection lifetime", async () => {
  const f = harness();
  await f.select();
  const old = f.commands.captureSelectedAuthority("tab", "phone", "external");
  expect(() => old.assertCurrent()).not.toThrow();
  for (const [viewer, device, session] of [
    ["other-tab", "phone", "external"],
    ["tab", "other-phone", "external"],
    ["tab", "phone", "other"],
  ])
    expect(() => f.commands.captureSelectedAuthority(viewer!, device!, session!)).toThrow();
  await f.select();
  expect(() => old.assertCurrent()).toThrow();
  const fresh = f.commands.captureSelectedAuthority("tab", "phone", "external");
  expect(fresh.key).not.toBe(old.key);
  f.closeOwner();
  expect(() => fresh.assertCurrent()).toThrow();
});

test("Session retirement revokes every old native route while leaving other Sessions selected", async () => {
  const commands = new MobileExternalRuntimeCommands({
    authenticated: (_viewer, device) => device === "phone",
    authority: async (id) => ({ stamp: id, cwd: "/fixture", assertCurrent() {} }),
    owner: () => undefined,
    control: () => null,
    mirror: mirrorOf(null),
    isExternal: () => false,
    exists: () => true,
    attachmentPath: async (path) => path,
  });
  for (const [viewer, sessionId] of [
    ["tab-a", "target"],
    ["tab-b", "target"],
    ["tab-c", "other"],
  ])
    await commands.observe({
      type: "session.select",
      viewerId: viewer,
      deviceId: "phone",
      sessionId: sessionId!,
    });
  const a = commands.captureSelectedAuthority("tab-a", "phone", "target");
  const b = commands.captureSelectedAuthority("tab-b", "phone", "target");
  const c = commands.captureSelectedAuthority("tab-c", "phone", "other");
  commands.revokeSession("target");
  expect(() => a.assertCurrent()).toThrow();
  expect(() => b.assertCurrent()).toThrow();
  expect(() => c.assertCurrent()).not.toThrow();
  expect(commands.isExternal("target", "tab-a")).toBe(true);
  expect(commands.isExternal("other", "tab-c")).toBe(false);
});

function startupHarness() {
  let owner: number | undefined;
  let runtime: object | undefined;
  let modelKey: string | undefined;
  let exists = false;
  let enabled = true;
  let authenticated = true;
  let stamp = "mounted-root-v1";
  let duringStart = () => {};
  let beforeStart: (() => Promise<void>) | undefined;
  const started: string[] = [];
  let accepted = 0;
  const authority = () => {
    const captured = stamp;
    return {
      stamp,
      cwd: "/workspace",
      assertCurrent() {
        if (stamp !== captured) throw new Error("revoked root");
      },
    };
  };
  const service = {
    isEnabled: () => enabled,
    get: () => runtime,
    getCwd: () => "/workspace",
    captureActiveRun: () => undefined,
    send: async (_id: string, _input: unknown, _owner: number, _goal: unknown, hooks: any) => {
      await hooks.beforeInput();
      hooks.assertInputOwner();
      accepted++;
      hooks.accepted();
      return { ok: true, reason: "completed" };
    },
  } as any;
  const commands = new MobileExternalRuntimeCommands({
    authenticated: (viewer, device) => authenticated && viewer === "tab" && device === "phone",
    authority: async () => authority(),
    owner: () => owner,
    ownerRevision: () => revision,
    control: () => service,
    mirror: mirrorOf(service),
    isExternal: () => Boolean(modelKey),
    exists: () => exists,
    attachmentPath: async (path) => path,
    modelKey: () => modelKey,
    startRuntime: async (request) => {
      if (beforeStart) await beforeStart();
      duringStart();
      request.assertCurrent();
      started.push(request.modelKey);
      modelKey = request.modelKey;
      owner = 77;
      exists = true;
      runtime = {};
    },
  });
  return {
    commands,
    started,
    accepted: () => accepted,
    create: () => commands.created("tab", "phone", "mobile-new", authority()),
    select: () =>
      commands.observe({
        type: "session.select",
        sessionId: "mobile-new",
        viewerId: "tab",
        deviceId: "phone",
      }),
    restore: () => {
      exists = true;
      modelKey = "claude-code/sonnet";
    },
    disable: () => {
      enabled = false;
    },
    revokeAtStart: () => {
      duringStart = () => {
        authenticated = false;
      };
    },
    changeRootAtStart: () => {
      duringStart = () => {
        stamp = "replaced-root";
      };
    },
    beforeStart: (fn: () => Promise<void>) => {
      beforeStart = fn;
    },
    switchAtStart: () => {
      duringStart = () => commands.revoke("tab");
    },
    request: {
      id: "request",
      params: { task: "hello", clientMessageId: "input", attachments: [] },
    },
  };
}

test("a Host-created mobile session starts the chosen external runtime and submits through its canonical producer", async () => {
  const f = startupHarness();
  f.create();
  const target = await f.commands.prepare("tab", "phone", "mobile-new", { modelKey: "codex/test" });
  expect(f.started).toEqual(["codex/test"]);
  expect(target.modelKey).toBe("codex/test");
  expect(await target.submit(f.request)).toEqual({ ok: true });
  expect(f.accepted()).toBe(1);
});

test("a queued Stop during external startup prevents the replacement runtime and input", async () => {
  const f = startupHarness();
  f.restore();
  await f.select();
  let release!: () => void;
  let preparing!: () => void;
  const ready = new Promise<void>((resolve) => {
    preparing = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.beforeStart(async () => {
    preparing();
    await waiting;
  });
  let current = true;
  const pending = f.commands.prepare("tab", "phone", "mobile-new", {
    modelKey: "codex/test",
    permissionMode: "bypassPermissions",
    assertSubmissionCurrent: () => {
      if (!current) throw new Error("queued turn stopped");
    },
  });
  await ready;
  current = false;
  release();
  await expect(pending).rejects.toThrow("queued turn stopped");
  expect(f.started).toEqual([]);
  expect(f.accepted()).toBe(0);
});

test("selecting a saved external Session can restart its persisted runtime after Desktop restart", async () => {
  const f = startupHarness();
  f.restore();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "mobile-new");
  expect(f.started).toEqual(["claude-code/sonnet"]);
  expect(await target.submit(f.request)).toEqual({ ok: true });
});

for (const scenario of ["disable", "revokeAtStart", "changeRootAtStart", "switchAtStart"] as const)
  test(`external first send rejects ${scenario} without spawning or accepting input`, async () => {
    const f = startupHarness();
    f.create();
    f[scenario]();
    await expect(
      f.commands.prepare("tab", "phone", "mobile-new", { modelKey: "codex/test" }),
    ).rejects.toThrow();
    expect(f.started).toEqual([]);
    expect(f.accepted()).toBe(0);
  });

test("an arbitrary session ID or another tab cannot borrow the fresh-session runtime grant", async () => {
  const f = startupHarness();
  f.create();
  await expect(
    f.commands.prepare("another-tab", "phone", "mobile-new", { modelKey: "codex/test" }),
  ).rejects.toThrow();
  await expect(
    f.commands.prepare("tab", "phone", "other", { modelKey: "codex/test" }),
  ).rejects.toThrow();
  expect(f.started).toEqual([]);
});

test("a phone's answer to an external prompt reaches the router naming the phone", async () => {
  const recorded: unknown[] = [];
  const approvals = new ExternalRuntimeApprovals({
    windows: () => [
      { isDestroyed: () => false, webContents: { id: 77, send() {} } } as unknown as BrowserWindow,
    ],
    ownerWebContentsId: () => 77,
    approvalLog: { append: (entry) => recorded.push(entry), failed: () => undefined },
  });
  const f = harness({ approvals: () => approvals });
  const pending = approvals.request(
    "external",
    { toolName: "Bash", args: { command: "ls" } },
    { runtime: { kind: "claude", cwd: "/workspace" } },
  );
  const requestId = approvals.pendingForSession("external", 77)[0]!.requestId;
  await f.select();
  expect(
    await f.commands.respondApproval(
      "tab",
      "phone",
      "external",
      requestId,
      { approved: true },
      // The phone is named when the record is written, after the answer is delivered.
      () => ({ kind: "phone", device: "Test iPhone" }),
    ),
  ).toBe(true);
  await expect(pending).resolves.toEqual({ approved: true });
  expect(recorded).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(recorded).toEqual([
    {
      at: expect.any(Number),
      via: { kind: "phone", device: "Test iPhone" },
      runtime: "claude",
      sessionId: "external",
      requestId,
      cwd: "/workspace",
      result: "approved",
      toolName: "Bash",
      summary: "ls",
    },
  ]);
});

test("mobile external approval replay and response require the exact authenticated selection and owner", async () => {
  const mirrored: Array<{ viewer: string; event: ExternalApprovalEvent }> = [];
  const approvals = new ExternalRuntimeApprovals({
    windows: () => [
      { isDestroyed: () => false, webContents: { id: 77, send() {} } } as unknown as BrowserWindow,
    ],
    ownerWebContentsId: () => 77,
    approvalLog: { append: () => undefined, failed: () => undefined },
  });
  const f = harness({
    approvals: () => approvals,
    approvalEvent: (viewer, event) => mirrored.push({ viewer, event }),
  });
  const pending = approvals.request("external", {
    toolName: "__ask_user__",
    args: { question: "Choose a target" },
  });
  const requestId = approvals.pendingForSession("external", 77)[0]!.requestId;
  await f.commands.replayApprovals("tab", "phone", "external");
  expect(mirrored).toHaveLength(0);
  await f.select();
  await f.commands.replayApprovals("other-tab", "phone", "external");
  expect(mirrored).toHaveLength(0);
  await f.commands.replayApprovals("tab", "phone", "external");
  expect(mirrored[0]).toMatchObject({
    viewer: "tab",
    event: {
      type: "requested",
      requestId,
      sessionId: "external",
      request: { toolName: "__ask_user__" },
    },
  });
  await expect(
    f.commands.respondApproval("other-tab", "phone", "external", requestId, { approved: true }),
  ).rejects.toThrow();
  expect(approvals.hasPendingSession("external")).toBe(true);
  expect(
    await f.commands.respondApproval("tab", "phone", "external", requestId, {
      approved: true,
      answer: "staging",
    }),
  ).toBe(true);
  expect(await pending).toMatchObject({ approved: true, answer: "staging" });
  expect(approvals.hasPendingSession("external")).toBe(false);
  await f.commands.mirrorApproval({
    type: "resolved",
    sessionId: "external",
    requestId,
    ownerWebContentsId: 77,
    approved: true,
  });
  expect(mirrored.at(-1)?.event.type).toBe("resolved");
  f.revoke();
  const count = mirrored.length;
  await f.commands.mirrorApproval({
    type: "resolved",
    sessionId: "external",
    requestId,
    ownerWebContentsId: 77,
  });
  expect(mirrored).toHaveLength(count);
});

/** One phone tab, and a prompt of the window that now runs the Session. */
function promptedWindow() {
  const phone: ExternalApprovalEvent[] = [];
  const approvals = new ExternalRuntimeApprovals({
    windows: () => [
      { isDestroyed: () => false, webContents: { id: 77, send() {} } } as unknown as BrowserWindow,
    ],
    ownerWebContentsId: () => 77,
    approvalLog: { append: () => undefined, failed: () => undefined },
  });
  const f = harness({
    approvals: () => approvals,
    approvalEvent: (_viewer, event) => phone.push(event),
  });
  const ask = (command = "ls") => {
    let mirrored: Promise<void> | undefined;
    const stopListening = approvals.subscribe((event) => {
      mirrored = f.commands.mirrorApproval(event);
    });
    const decision = approvals.request("external", { toolName: "Bash", args: { command } });
    stopListening();
    return { decision, mirrored, requestId: approvals.pendingAll().at(-1)!.requestId };
  };
  const waiting = (requestId: string) =>
    expect.objectContaining({ type: "requested", requestId, ownerWebContentsId: 77 });
  return { f, approvals, phone, ask, waiting };
}

for (const [opened, before] of [
  ["before any window ran it", undefined],
  ["under another window", 12],
] as const) {
  test(`a phone that opened a Session ${opened} sees and answers its approvals`, async () => {
    const pushed = promptedWindow();
    pushed.f.ownedBy(before);
    await pushed.f.select();
    pushed.f.ownedBy(77);
    const first = pushed.ask();
    await first.mirrored;
    expect(pushed.phone).toEqual([pushed.waiting(first.requestId)]);

    // Each of the ways in must work on its own, not only after a push.
    const replayed = promptedWindow();
    replayed.f.ownedBy(before);
    const second = replayed.ask();
    await replayed.f.select();
    replayed.f.ownedBy(77);
    await replayed.f.commands.replayApprovals("tab", "phone", "external");
    expect(replayed.phone).toEqual([replayed.waiting(second.requestId)]);

    const answered = promptedWindow();
    answered.f.ownedBy(before);
    await answered.f.select();
    const third = answered.ask();
    answered.f.ownedBy(77);
    expect(
      await answered.f.commands.respondApproval("tab", "phone", "external", third.requestId, {
        approved: true,
      }),
    ).toBe(true);
    await expect(third.decision).resolves.toEqual({ approved: true });
  });

  test(`a phone that opened a Session ${opened} can stop its run`, async () => {
    const f = harness();
    f.ownedBy(before);
    await f.select();
    f.ownedBy(77);
    await f.commands.stop("tab", "phone", "external", "run-a");
    expect(f.cancelled()).toBe(1);
  });
}

test("a phone follows another window only within the project it was authorized for", async () => {
  const { f, phone, ask } = promptedWindow();
  f.ownedBy(12);
  await f.select();
  f.ownedBy(77);
  f.changeProject();
  const { requestId, mirrored } = ask();
  await mirrored;
  await f.commands.replayApprovals("tab", "phone", "external");
  expect(phone).toEqual([]);
  const revoked = "project revoked before input";
  await expect(
    f.commands.respondApproval("tab", "phone", "external", requestId, { approved: true }),
  ).rejects.toThrow(revoked);
  await expect(f.commands.stop("tab", "phone", "external")).rejects.toThrow(revoked);
  expect(f.cancelled()).toBe(0);
});

test("a window that changes while the project is checked is not followed", async () => {
  const { f, phone, ask } = promptedWindow();
  await f.select();
  const { requestId, mirrored } = ask();
  await mirrored;
  phone.length = 0;
  // Back to the same window: only its revision tells that another one ran in between.
  f.onAuthority(() => f.ownedBy(77));
  await expect(
    f.commands.respondApproval("tab", "phone", "external", requestId, { approved: true }),
  ).rejects.toThrow("External command authority changed");
  await f.commands.replayApprovals("tab", "phone", "external");
  expect(phone).toEqual([]);
  await expect(f.commands.stop("tab", "phone", "external")).rejects.toThrow(
    "External command authority changed",
  );
  expect(f.cancelled()).toBe(0);
});

test("a card shown under an earlier window is still retired after the phone follows another", async () => {
  const { f, phone, ask } = promptedWindow();
  await f.select();
  const shown = ask();
  await shown.mirrored;
  f.ownedBy(88);
  await f.commands.stop("tab", "phone", "external", "run-a");
  phone.length = 0;
  const resolved = {
    type: "resolved" as const,
    sessionId: "external",
    ownerWebContentsId: 77,
    cause: "answered" as const,
    approved: true,
  };
  await f.commands.mirrorApproval({ ...resolved, requestId: "never-shown" });
  await f.commands.mirrorApproval({ ...resolved, requestId: shown.requestId });
  expect(phone).toEqual([{ ...resolved, requestId: shown.requestId }]);
});

test("an approval that could not reach a phone is logged", async () => {
  const log = spyOn(desktopLogger, "dlog").mockImplementation(() => {});
  try {
    const { f, phone, ask } = promptedWindow();
    await f.select();
    // Nothing waits for an answer, so there was nothing to send.
    f.changeProject();
    await f.commands.replayApprovals("tab", "phone", "external");
    const failures = () => log.mock.calls.filter(([, message]) => message.includes("phone"));
    expect(failures()).toEqual([]);
    const { requestId, mirrored } = ask();
    await mirrored;
    await f.commands.replayApprovals("tab", "phone", "external");
    expect(phone).toEqual([]);
    const sessionId = "external";
    const error = "Error: project revoked before input";
    expect(failures().map(([, message, data]) => [message, data])).toEqual([
      ["approval.phone_push_failed", { sessionId, requestId, type: "requested", error }],
      ["approval.phone_replay_failed", { sessionId, error }],
    ]);
  } finally {
    log.mockRestore();
  }
});

test("native authority rejects owner changes and ABA across asynchronous staging", async () => {
  for (const duringAwait of [false, true]) {
    const f = harness();
    f.recreateNative();
    await f.select();
    if (duringAwait) {
      f.onAuthority(() => f.replaceOwner());
      await expect(f.commands.authorizeNative("tab", "phone", "external")).rejects.toThrow(
        "changed",
      );
    } else {
      const target = await f.commands.authorizeNative("tab", "phone", "external");
      f.closeOwner();
      expect(() => target.assertCurrent()).toThrow("changed");
    }
  }
});

test("different native intents cannot concurrently occupy one Session admission", async () => {
  let persisted = false;
  const authority = nativeAuthority();
  const store = new MobileNativeSubmissions(
    { authorizeNative: async () => authority },
    (_sid, id) => persisted && id === "first",
  );
  const event = {
    type: "chat.send" as const,
    text: "owned",
    nativeConnectionId: "one",
    clientMessageId: "first",
  };
  const first = await store.begin("tab", "phone", "session", event, "default");
  const second = { ...event, nativeConnectionId: "two", clientMessageId: "second" };
  await expect(store.begin("tab", "phone", "session", second, "default")).rejects.toThrow("另一条");
  first.settle?.({
    ok: false,
    uncertain: true,
    clientMessageId: "first",
    message: "owned uncertain",
  });
  await expect(store.begin("tab", "phone", "session", second, "default")).rejects.toThrow("另一条");
  expect((await store.begin("tab", "phone", "session", event, "default")).cached).toMatchObject({
    uncertain: true,
  });
  persisted = true;
  const admitted = await store.begin("tab", "phone", "session", second, "default");
  admitted.reject?.();
  expect((await store.begin("tab", "phone", "session", second, "default")).cached).toBeUndefined();
});

test("known native providers keep custom external-looking model IDs native", () => {
  expect(isPersistedExternalRuntime({ provider: "openai", model: "codex/custom" })).toBe(false);
  expect(isPersistedExternalRuntime({ provider: "anthropic", model: "claude-code/custom" })).toBe(
    false,
  );
  expect(
    persistedExternalRuntimeModelKey({ provider: "openai", model: "codex/custom" }),
  ).toBeUndefined();
  expect(isPersistedExternalRuntime({ model: "codex/legacy" })).toBe(true);
});

test("Stop invalidates external input still queued after all async preparation", async () => {
  const { captureMobileRunAdmission, cancelMobileRunAdmissions } =
    await import("./run-admission.js");
  const owner = {};
  const admission = captureMobileRunAdmission(owner, "external");
  const f = harness();
  await f.select();
  const target = await f.commands.prepare("tab", "phone", "external", {
    assertSubmissionCurrent: admission.assertCurrent,
  });
  f.queue();
  await target.submit(f.request);
  cancelMobileRunAdmissions(owner, "external");
  await expect(f.beforeInput()).rejects.toThrow("已被停止");
  expect(f.physical()).toBe(0);
  expect(f.accepts()).toBe(0);
  admission.release();
});

test("an active external run: a same-mode send queues on the live runtime, a mode change is refused through the service queue", async () => {
  // commands -> real startMobileExternalRuntime -> service.ensureContinuation.
  // The mock service mirrors the contract pinned by external-runtime-service
  // tests: an open run refuses a configuration change with a coded error.
  let activeRun = false;
  let liveMode: string | undefined;
  const runtime = {};
  const ensured: Array<string | undefined> = [];
  const service = {
    isEnabled: () => true,
    get: () => (liveMode ? runtime : undefined),
    getCwd: () => "/workspace",
    captureActiveRun: () =>
      activeRun ? { runtimeEpoch: epochOf(runtime)!, runId: "run-1" } : undefined,
    ensureContinuation: async (request: ExternalRuntimeControlStartRequest) => {
      await request.authorize?.();
      ensured.push(request.permissionMode);
      if (activeRun && liveMode && request.permissionMode !== liveMode)
        throw Object.assign(
          new Error("Stop the running task before changing its runtime configuration"),
          { code: "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED" },
        );
      liveMode = request.permissionMode;
      return runtime;
    },
  } as any;
  const owner = { isDestroyed: () => false, webContents: { id: 77 } } as unknown as BrowserWindow;
  const bridge = { panelOwnerWebContentsId: () => 77, isSessionRunning: () => activeRun };
  const commands = new MobileExternalRuntimeCommands({
    authenticated: (viewer, device) => viewer === "tab" && device === "phone",
    authority: async () => ({ stamp: "stable", cwd: "/workspace", assertCurrent() {} }),
    owner: () => 77,
    control: () => service,
    mirror: mirrorOf(service),
    isExternal: () => true,
    exists: () => true,
    attachmentPath: async (path) => path,
    modelKey: () => "codex/test",
    startRuntime: (request) =>
      startMobileExternalRuntime(
        {
          control: () => service,
          mirror: mirrorOf(service),
          bridge: () => bridge,
          windows: () => [owner],
          history: async () => [],
        },
        request,
      ),
  });
  await commands.observe({
    type: "session.select",
    sessionId: "external-1",
    viewerId: "tab",
    deviceId: "phone",
  });
  await commands.prepare("tab", "phone", "external-1", { permissionMode: "default" });
  expect(liveMode).toBe("default");

  activeRun = true;
  // Same configuration: reaches the service queue and reuses the live runtime.
  await expect(
    commands.prepare("tab", "phone", "external-1", { permissionMode: "default" }),
  ).resolves.toMatchObject({ cwd: "/workspace" });
  // A different mode under an open run is refused before anything applies.
  const refused = await commands
    .prepare("tab", "phone", "external-1", { permissionMode: "bypassPermissions" })
    .catch((error: unknown) => error);
  expect((refused as Error).message).toContain("当前任务仍在运行");
  expect((refused as Error).message).toContain("下次发送时生效");
  expect((refused as { code?: string }).code).toBe("EXTERNAL_RUNTIME_CONFIGURATION_LOCKED");
  expect(liveMode).toBe("default");
  expect(ensured).toEqual(["default", "default", "bypassPermissions"]);

  // After the run ends the same request applies on the next send.
  activeRun = false;
  await commands.prepare("tab", "phone", "external-1", { permissionMode: "bypassPermissions" });
  expect(liveMode).toBe("bypassPermissions");
});

test("leaving an external Session keeps its ID: the CLI stops before the native model is recorded", async () => {
  let external = true;
  let running = true;
  const calls: string[] = [];
  const commands = new MobileExternalRuntimeCommands({
    authenticated: () => true,
    authority: async () => ({ stamp: "same", cwd: "/workspace", assertCurrent() {} }),
    owner: () => 7,
    control: () => ({
      epoch: 1,
      isEnabled: () => true,
      send: async () => {
        throw new Error("unused");
      },
      interrupt: async () => {},
      stop: async (id: string) => {
        calls.push("stop:" + id);
      },
    }),
    mirror: { ...mirrorOf(null), isSessionRunning: () => running },
    isExternal: () => external,
    exists: () => true,
    attachmentPath: async (path) => path,
  });
  for (const viewerId of ["tab", "other-tab"])
    await commands.observe({
      type: "session.select",
      sessionId: "cli",
      viewerId,
      deviceId: "phone",
    });
  const persist = (cwd: string, assertCurrent: () => void) => {
    assertCurrent();
    calls.push("persist:" + cwd);
    external = false;
  };

  await expect(commands.leaveExternal("tab", "phone", "cli", persist)).rejects.toThrow("仍在运行");
  expect(calls).toEqual([]);
  await expect(commands.leaveExternal("tab", "phone", "unselected", persist)).rejects.toThrow();

  running = false;
  await commands.leaveExternal("tab", "phone", "cli", persist);
  expect(calls).toEqual(["stop:cli", "persist:/workspace"]);
  expect(commands.isExternal("cli", "tab")).toBe(false);
  expect(() => commands.captureSelectedAuthority("other-tab", "phone", "cli")).toThrow();
  // Already native: a second switch is not an external transition.
  await expect(commands.leaveExternal("tab", "phone", "cli", persist)).rejects.toThrow();
});

test("the recorded native model makes the former CLI Session native for every reader", () => {
  const patches: unknown[] = [];
  const state = { provider: "codex", model: "codex/gpt-6.2-sol" } as Record<string, unknown>;
  persistMobileNativeModel(
    "cli",
    "configured-text",
    "/actual-worktree",
    () => {},
    () => nativeConfiguration(),
    {
      updateSessionState: (_id: string, patch: Record<string, unknown>) => {
        patches.push(patch);
        Object.assign(state, patch);
        return 1;
      },
    } as never,
  );
  expect(patches).toHaveLength(1);
  expect(state).toMatchObject({
    modelConnectionId: "configured-text",
    model: "owned-custom-model-not-in-presets",
  });
  expect(isPersistedExternalRuntime(state)).toBe(false);
  expect(() =>
    persistMobileNativeModel(
      "cli",
      "configured-text",
      "/w",
      () => {
        throw new Error("selection changed");
      },
      () => nativeConfiguration(),
      { updateSessionState: () => patches.push("late") } as never,
    ),
  ).toThrow("selection changed");
  expect(patches).toHaveLength(1);
});

test("only a live trusted external Goal owner can start a versioned mobile input", async () => {
  const { ExternalRuntimeGoals } = await import("@cjhyy/code-shell-capability-coding/external-runtimes/host");
  const { readGoalInput, verifyGoalInput } = await import("./composer.js");
  const f = harness({ isGoalConsentTrusted: () => true });
  const root = mkdtempSync(join(tmpdir(), "mobile-owner-"));
  try {
    const manager = new SessionManager(root);
    manager.create("/workspace", "codex/test", "codex", "external", null, "desktop");
    const goals = new ExternalRuntimeGoals(() => {}, Date.now, manager);
    const scope = { sessionId: "external", viewerId: "tab", deviceId: "phone" };
    const ctx = {
      externalCommands: f.commands,
      readColdGoal: async () => ({ external: true, goal: goals.get("external") }),
    } as any;
    await f.select();
    await expect(readGoalInput(ctx, scope)).rejects.toThrow();
    Object.assign(f.service, {
      isEnabled: () => true,
      canResumeGoal: async () => true,
      getGoal: async (id: string) => goals.get(id),
      updateGoal: async () => {},
      deleteGoal: async () => {},
      extendGoal: async () => {},
      send: async (id: string, input: any, owner: number, _expected: unknown, hooks: any) => {
        expect(owner).toBe(77);
        await hooks.beforeInput();
        hooks.assertInputOwner();
        expect(input.mobileGoalBase).toBeNull();
        goals.start(id, input.goal, false, true, goals.captureWrite(id, input.mobileGoalBase));
        hooks.accepted();
        return { ok: true };
      },
    });
    const catalog = await readGoalInput(ctx, scope);
    expect(catalog).toMatchObject({ runtime: "external", current: null });
    const goal = { action: "create" as const, revision: catalog.revision };
    const checkGoal = () => verifyGoalInput(ctx, scope, goal, true);
    const target = await f.commands.prepare("tab", "phone", "external", { checkGoal });
    expect(
      await target.submit({
        id: "test",
        params: {
          ...f.request.params,
          sessionInputToken: "reserved",
          goal: "hello",
          mobileGoalBase: null,
        },
      }),
    ).toEqual({ ok: true });
    const saved = new ExternalRuntimeGoals(() => {}, Date.now, new SessionManager(root)).get(
      "external",
    );
    expect(saved).toMatchObject({ goal: "hello", revision: 1 });
    expect((await readGoalInput(ctx, scope)).current?.goalId).toBe(saved.goalId);
    expect(
      (
        await f.commands.goalControl("tab", "phone", "external", "agent/goalGet", {
          sessionId: "external",
        })
      ).result,
    ).toMatchObject({ goalId: saved.goalId });
    await expect(checkGoal()).rejects.toThrow();
    const current = await readGoalInput(ctx, scope);
    const base = { goalId: saved.goalId!, revision: saved.revision! };
    const replace = {
      action: "replace" as const,
      revision: current.revision,
      expectedGoalId: base.goalId,
      expectedRevision: base.revision,
    };
    const verify = () => verifyGoalInput(ctx, scope, replace, true);
    const retry = await f.commands.prepare("tab", "phone", "external", { checkGoal: verify });
    let offered: unknown;
    let accepted = false;
    Object.assign(f.service, {
      send: async (id: string, input: any, _owner: number, _expected: unknown, hooks: any) => {
        offered = input.mobileGoalBase;
        const condition = goals.captureWrite(id, input.mobileGoalBase);
        await hooks.beforeInput();
        hooks.assertInputOwner();
        const desktop = new SessionManager(root);
        desktop.updateActiveGoal(id, {
          objective: "desktop edit",
          expectedGoalId: base.goalId,
          expectedRevision: base.revision,
        });
        goals.start(id, input.goal, false, true, condition);
        accepted = true;
        hooks.accepted();
        return { ok: true };
      },
    });
    expect(
      await retry.submit({
        id: "replace",
        params: {
          ...f.request.params,
          sessionInputToken: "next",
          goal: "new",
          mobileGoalBase: base,
        },
      }),
    ).toMatchObject({ ok: false });
    expect(offered).toEqual(base);
    expect(accepted).toBe(false);
    await expect(verify()).rejects.toThrow();
    expect((await readGoalInput(ctx, scope)).current?.revision).toBe(2);
    expect(new SessionManager(root).readActiveGoal("external")?.objective).toBe("desktop edit");
    f.closeOwner();
    await expect(readGoalInput(ctx, scope)).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
