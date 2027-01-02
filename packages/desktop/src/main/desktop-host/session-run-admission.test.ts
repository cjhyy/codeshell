import { expect, test } from "bun:test";
import {
  applyNativeRunAdmission,
  AgentRunMetadataError,
  type PreparedAgentRunMetadata,
} from "../agent-run-metadata.js";
import {
  admitWorkbenchRun,
  RunAdmissionError,
  sessionRunAdmissions,
  settingsFileLayer,
  type RunAdmissionDeps,
  type RunAdmissionRequest,
} from "./session-run-admission.js";

/** One Host with one directory, shared by every sender of the same Session. */
function host() {
  const files = new Map<string, string>([
    ["/home/settings.json", JSON.stringify({ permissionMode: "default" })],
  ]);
  const state = {
    registered: new Map<
      string,
      { settings: Record<string, string>; revision: number; archivedAt?: number }
    >(),
    existing: new Set<string>(),
    outside: new Set<string>(),
    revoked: new Set<string>(),
    untrusted: new Set<string>(),
    quickChats: new Map<string, RunAdmissionRequest>(),
    version: 1,
    files,
  };
  const deps: RunAdmissionDeps = {
    hostId: async () => "host",
    registeredProject: async (id) => (state.registered.has(id) ? "project" : null),
    async record(_key, _roots, _mainRoot) {
      const row = state.registered.get(_key.sessionId);
      return (
        row && {
          projectId: "project",
          createdAt: 1,
          directoryVersion: state.version,
          revision: String(row.revision),
          settings: row.settings,
          meta: row.archivedAt === undefined ? {} : { archivedAt: row.archivedAt },
          source: { origin: "desktop" as const, runtime: "native" as const },
        }
      );
    },
    async authority(id) {
      if (state.outside.has(id)) return "outside";
      if (state.revoked.has(id) || !(state.existing.has(id) || state.registered.has(id)))
        throw new Error("Session command authority changed");
      return {
        mainRoot: "/repo",
        projectId: "project",
        rootId: "root",
        assertCurrent() {
          if (state.revoked.has(id)) throw new Error("Session command authority changed");
        },
      };
    },
    exists: (id) => state.existing.has(id) || state.registered.has(id),
    trusted: (root) => !state.untrusted.has(root),
    noRepo: (root) => root === "/no-repo",
    quickChat: async (id) => state.quickChats.get(id),
    userHome: () => "/home",
    readFile(path) {
      const text = files.get(path);
      if (text === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return text;
    },
  };
  const service = sessionRunAdmissions(deps);
  const set = (id: string, settings: Record<string, string>) => {
    state.version += 1;
    state.registered.set(id, { ...state.registered.get(id), settings, revision: state.version });
  };
  /** The permissions a list shows, from the rows of the same directory. */
  const permissions = async (...ids: string[]) =>
    Object.fromEntries(
      await service.permissions(ids, {
        request: async (command) =>
          ({
            kind: "rows",
            rows: (command.kind === "rows" ? (command.ids ?? []) : []).flatMap((sessionId) => {
              const row = state.registered.get(sessionId);
              const candidate = { sessionId, projectId: "project", mainRoot: "/repo" };
              return row ? [{ candidate, settings: row.settings }] : [];
            }),
          }) as never,
      }),
    );
  return { state, service, set, permissions };
}
const request = (
  sessionId: string,
  requested: RunAdmissionRequest["requested"] = {},
  rest: Partial<RunAdmissionRequest> = {},
): RunAdmissionRequest => ({ sessionId, version: 3, requested, ...rest });
const refused = (run: Promise<unknown>) => expect(run).rejects.toBeInstanceOf(RunAdmissionError);

test("desktop confirmation is scoped to the original registration, defaults and model", async () => {
  const { state, service, set } = host();
  set("s", { model: "a" });
  const { admission } = await service.admit({ sessionId: "s", version: 3, requested: {} });
  expect(await service.permissionTarget("s", admission)).toMatchObject({
    rootId: "root", projectId: "project", mainRoot: "/repo", revision: "2",
  });
  state.files.set("/home/settings.json", JSON.stringify({ permissionMode: "acceptEdits" }));
  await expect(service.permissionTarget("s", admission)).rejects.toThrow("设置已改变");
  state.files.set("/home/settings.json", JSON.stringify({ permissionMode: "default" }));
  set("s", { model: "b" });
  await expect(service.permissionTarget("s", admission)).rejects.toThrow("设置已改变");
  set("s", { model: "a" });
  await expect(service.permissionTarget("s", admission)).rejects.toThrow("设置已改变");
});

test("two windows on one Session run with the directory's choice, whatever each one shows", async () => {
  const { service, set } = host();
  set("s", { permission: "acceptEdits", model: "own-model" });
  const first = await service.admit(request("s", { permission: "bypass", model: "window-a" }));
  const second = await service.admit(
    request("s", { permission: "default", model: "window-b" }, { version: 3 }),
  );
  for (const { admission } of [first, second])
    expect(admission).toMatchObject({ permissionMode: "acceptEdits", model: "own-model" });
  // The same input sent twice is the same decision.
  expect(await service.admit(request("s", { permission: "bypass", model: "window-a" }))).toEqual(
    first,
  );
});

test("a setting changed between preparing and dispatching stops the prepared turn", async () => {
  const { service, set } = host();
  set("s", { permission: "bypassPermissions" });
  const prepared = request("s", { permission: "bypass" });
  const { admission } = await service.admit(prepared);
  expect(admission.permissionMode).toBe("bypassPermissions");
  await service.assertCurrent(prepared, admission);
  // Another window, a direct or relayed phone, or the Hub lowers the permission.
  set("s", { permission: "default" });
  await refused(service.assertCurrent(prepared, admission));
  // The sender prepares again and gets the Session's current choice.
  expect((await service.admit(prepared)).admission.permissionMode).toBe("default");
});

test("a default the Session follows changing in between also stops the prepared turn", async () => {
  const { service, state, set } = host();
  set("s", {});
  const prepared = request("s", {}, { version: 3 });
  const { admission } = await service.admit(prepared);
  expect(admission.permissionMode).toBe("default");
  state.files.set("/repo/.code-shell/settings.json", '{"permissions":{"defaultMode":"plan"}}');
  await refused(service.assertCurrent(prepared, admission));
  expect((await service.admit(prepared)).admission).toMatchObject({
    permissionMode: "plan",
    planMode: true,
  });
});

test("a list shows the permission each Session's next turn would have", async () => {
  const { service, state, set, permissions } = host();
  const ids = ["plan", "asks", "edits", "full", "follows"];
  set("plan", { permission: "plan" });
  set("asks", { permission: "default" });
  set("edits", { permission: "acceptEdits" });
  set("full", { permission: "bypassPermissions" });
  set("follows", {});
  const project = "/repo/.code-shell/settings.json";
  for (const change of [
    () => {},
    () => state.files.set(project, '{"permissionMode":"acceptEdits"}'),
    // The project's file no longer counts, for a list as for a turn.
    () => state.untrusted.add("/repo"),
  ]) {
    change();
    const admitted = ids.map(async (id) => [
      id,
      (await service.admit(request(id))).admission.permissionMode,
    ]);
    expect(await permissions(...ids, "unknown")).toEqual(
      Object.fromEntries(await Promise.all(admitted)),
    );
  }
  expect(await permissions("full", "follows")).toEqual({
    full: "bypassPermissions",
    follows: "default",
  });
  // A turn would be refused while the defaults cannot be read, so nothing is shown.
  state.files.set("/home/settings.json", "{");
  expect(await permissions("follows")).toEqual({});
});

test("another Session of the project does not touch a prepared turn", async () => {
  const { service, set } = host();
  set("s", { permission: "default" });
  const prepared = request("s");
  const { admission } = await service.admit(prepared);
  set("neighbour", { permission: "plan" });
  await service.assertCurrent(prepared, admission);
});

test("a queued turn is refused once the Session is archived or its root is revoked", async () => {
  const { service, state, set } = host();
  set("queued", { permission: "default" });
  const prepared = request("queued");
  const { admission } = await service.admit(prepared);
  state.registered.get("queued")!.archivedAt = 9;
  await refused(service.assertCurrent(prepared, admission));
  await refused(service.admit(prepared));
  delete state.registered.get("queued")!.archivedAt;
  await service.assertCurrent(prepared, admission);
  state.revoked.add("queued");
  await refused(service.assertCurrent(prepared, admission));
  await refused(service.admit(prepared));
});

test("a creating request keeps its decision while its own Session comes into existence", async () => {
  const { service, state, set } = host();
  const creating = request(
    "new",
    { permission: "bypass", model: "m" },
    {
      created: { mainRoot: "/repo" },
    },
  );
  const { admission } = await service.admit(creating);
  expect(admission).toMatchObject({
    permissionMode: "bypassPermissions",
    creating: true,
    initial: { permission: "bypassPermissions", model: "m" },
  });
  // The runtime writes the Session's state, then the creation event registers it.
  state.existing.add("new");
  await service.assertCurrent(creating, admission);
  set("new", admission.initial!);
  await service.assertCurrent(creating, admission);
  // A later request on the now existing Session is no longer a creation.
  const later = await service.admit(
    request("new", { permission: "plan" }, { version: 3, created: { mainRoot: "/repo" } }),
  );
  expect(later.admission.permissionMode).toBe("bypassPermissions");
  expect(later.admission.creating).toBeUndefined();
});

test("a Session without a directory row leaves identity to its sender's own checks", async () => {
  const { service, state, set } = host();
  // Not registered and not resolvable here: the request and the user's defaults apply.
  expect(
    (await service.admit(request("legacy", { permission: "acceptEdits" }))).admission,
  ).toMatchObject({ permissionMode: "acceptEdits" });
  expect((await service.admit(request("legacy"))).admission.permissionMode).toBe("default");
  // Once it has a row, its identity must hold for the row to be used.
  set("legacy", { permission: "bypassPermissions" });
  state.revoked.add("legacy");
  await refused(service.admit(request("legacy")));
});

test("an unattended task or a delegated job continues a full-access Session under its own mode", async () => {
  const { service, set } = host();
  set("s", { permission: "bypassPermissions" });
  for (const hostMode of ["dontAsk", "default"] as const)
    expect(
      (await service.admit(request("s", { permission: "bypass" }, { hostMode }))).admission
        .permissionMode,
    ).toBe(hostMode);
  // The Session's own choice is untouched for the next ordinary turn.
  expect((await service.admit(request("s"))).admission.permissionMode).toBe("bypassPermissions");
});

test("project defaults come from a trusted, readable file only", async () => {
  const { service, state } = host();
  state.existing.add("s");
  state.files.set("/repo/.code-shell/settings.json", '{"permissionMode":"bypass"}');
  expect((await service.admit(request("s", {}, { version: 3 }))).admission.permissionMode).toBe(
    "bypassPermissions",
  );
  // An untrusted project's file supplies nothing: the user default applies.
  state.untrusted.add("/repo");
  expect((await service.admit(request("s", {}, { version: 3 }))).admission.permissionMode).toBe(
    "default",
  );
  // A damaged file is not an empty one, and the user's full access is not used instead.
  state.untrusted.clear();
  state.files.set("/home/settings.json", '{"permissionMode":"bypass"}');
  state.files.set("/repo/.code-shell/settings.json", "{ not json");
  await refused(service.admit(request("s", {}, { version: 3 })));
  // A new Session without a project never reads a project file.
  expect(
    (await service.admit(request("fresh", {}, { created: { mainRoot: "/no-repo" } }))).admission
      .permissionMode,
  ).toBe("bypassPermissions");
});

test("a quick chat keeps no settings and follows the request and the user's defaults", async () => {
  const { service, state } = host();
  state.existing.add("qchat-1");
  state.outside.add("qchat-1");
  expect(
    (await service.admit(request("qchat-1", { permission: "plan" }, { version: 3 }))).admission,
  ).toMatchObject({ permissionMode: "plan", planMode: true });
  expect((await service.admit(request("qchat-1"))).admission.permissionMode).toBe("default");
});

test("a turn an open quick chat starts itself has its main chat's settings", async () => {
  const { service, state, set } = host();
  set("main", { permission: "acceptEdits", model: "own-model" });
  state.existing.add("qchat-1");
  state.outside.add("qchat-1");
  state.quickChats.set("qchat-1", request("main"));
  const next = request("qchat-1", {}, { hostMode: "acceptEdits", continues: true });
  const { admission } = await service.admit(next);
  expect(admission).toMatchObject({ permissionMode: "acceptEdits", model: "own-model" });
  await service.assertCurrent(next, admission);
  // It never gets more than the main chat allows by then.
  set("main", { permission: "plan" });
  await refused(service.assertCurrent(next, admission));
  expect((await service.admit(next)).admission.permissionMode).toBe("plan");
});

test("a send to an already configured runtime judges identity and archive, and reads no default", async () => {
  const { service, state, set } = host();
  set("live", {});
  state.files.set("/home/settings.json", "{ damaged");
  const send = request("live", {}, { identityOnly: true });
  const { admission } = await service.admit(send);
  await service.assertCurrent(send, admission);
  state.registered.get("live")!.archivedAt = 3;
  await refused(service.assertCurrent(send, admission));
});

test("a settings file is read without being repaired, renamed or guessed", () => {
  const read = (text: string | Error) => () => {
    if (text instanceof Error) throw text;
    return text;
  };
  expect(settingsFileLayer("f", read(Object.assign(new Error(), { code: "ENOENT" })))).toEqual({});
  expect(settingsFileLayer("f", read(Object.assign(new Error(), { code: "EACCES" })))).toBeNull();
  expect(settingsFileLayer("f", read("[]"))).toBeNull();
  expect(settingsFileLayer("f", read('{"permissionMode":"root"}'))).toBeNull();
  expect(
    settingsFileLayer(
      "f",
      read(
        '{"permissions":{"defaultMode":"accept_edits"},"sessionDefaults":{"model":"codex/x"},"defaults":{"text":"native"}}',
      ),
    ),
  ).toEqual({ permission: "acceptEdits", model: "codex/x" });
  expect(settingsFileLayer("f", read('{"defaults":{"text":"native"}}'))).toEqual({
    model: "native",
  });
  // Goal mode was once stored as a permission. Such a file still asks, as the composer shows.
  for (const mode of ["goal", "auto"])
    expect(settingsFileLayer("f", read(JSON.stringify({ permissionMode: mode })))).toEqual({
      permission: "default",
    });
});

const prepared = (params: Record<string, unknown>, tentative = false): PreparedAgentRunMetadata => {
  const parsed = { jsonrpc: "2.0", id: 1, method: "agent/run", params } as never;
  return {
    parsed,
    outLine: JSON.stringify(parsed),
    sessionId: String(params.sessionId),
    meta: { origin: "renderer", producer: "agent:msg" },
    ...(tentative && { tentative: { cwd: "/repo", workspaceRoot: "/repo" } }),
  };
};
const sent = (run: PreparedAgentRunMetadata) => JSON.parse(run.outLine).params;

test("a workbench run reaches the worker with the Host's permission and model, not the window's", async () => {
  const { service, set } = host();
  set("s", { permission: "default", model: "own-model", effort: "low" });
  const run = prepared({
    sessionId: "s",
    task: "go",
    permissionMode: "bypassPermissions",
    model: "window-model",
    effort: "max",
    planMode: false,
  });
  const settings = (await admitWorkbenchRun(service, run))!;
  expect(sent(applyNativeRunAdmission(run, settings.admission))).toEqual({
    sessionId: "s",
    task: "go",
    permissionMode: "default",
    planMode: false,
    model: "own-model",
    effort: "low",
  });
  // A v3 port on a Session with no stored choice: the window's fields are dropped entirely.
  set("s", {});
  const v3 = (await admitWorkbenchRun(service, run, 3))!;
  expect(sent(applyNativeRunAdmission(prepared({ ...sent(run) }), v3.admission))).toEqual({
    sessionId: "s",
    task: "go",
    permissionMode: "default",
    planMode: false,
  });
});

test("a new workbench run is admitted as a creation only when Main marked it tentative", async () => {
  const { service } = host();
  const fresh = prepared({ sessionId: "fresh", permissionMode: "acceptEdits" }, true);
  expect((await admitWorkbenchRun(service, fresh))!.admission).toMatchObject({
    permissionMode: "acceptEdits",
    creating: true,
  });
  const existing = (await admitWorkbenchRun(service, prepared({ sessionId: "fresh" })))!;
  expect(existing.admission.creating).toBeUndefined();
});

test("a Session whose model moved to an external runtime is not run by the native engine", async () => {
  const { service, set } = host();
  set("s", { model: "codex/gpt-6" });
  const run = prepared({ sessionId: "s", model: "native-model" });
  const { admission } = (await admitWorkbenchRun(service, run))!;
  expect(admission.model).toBe("codex/gpt-6");
  expect(() => applyNativeRunAdmission(run, admission)).toThrow(AgentRunMetadataError);
  // A default that happens to be an external model does not redirect a native Session.
  set("s", {});
  const following = (await admitWorkbenchRun(service, prepared({ sessionId: "s" }), 3))!.admission;
  expect(
    sent(applyNativeRunAdmission(prepared({ sessionId: "s" }), following)).model,
  ).toBeUndefined();
});

test("a second window changing a setting and restoring it invalidates a queued turn", async () => {
  const { service, set } = host();
  set("queued", { permission: "default" });
  const input = request("queued");
  const prepared = await service.admit(input);
  set("queued", { permission: "bypassPermissions" });
  set("queued", { permission: "default" });
  await refused(service.assertCurrent(input, prepared.admission));
});

test("a registered Session cannot become an outside chat after its identity changes", async () => {
  const { service, state, set } = host();
  set("s", { permission: "default" });
  state.outside.add("s");
  await refused(service.admit(request("s", { permission: "bypass" })));
});
