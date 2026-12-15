// In-process only: every "process" here is a fake child built from PassThrough
// streams handed out by an injected spawn. Nothing is executed, signalled or
// connected. /bin/cat and /usr/bin/sandbox-exec are synthetic stand-ins on every
// host (see __fixtures__/acp-system-files.ts), so the scenarios do not depend on
// the machine being a Mac; on macOS the real files are additionally stat'ed and
// read as bytes.
import { afterAll, afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { protocolAdapterFor } from "../../../../coding/src/external-runtimes/adapters/index.js";
import {
  createExternalRuntimeRegistry,
  parseExternalRuntimeDescriptor,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { SandboxChild, SeatbeltDependencies } from "./acp-seatbelt-execution.js";
import { loadSeatbeltOnSyntheticHost, machO } from "./__fixtures__/acp-system-files.js";
import { HostBusinessCalls } from "./business-calls.js";
import { ExternalRuntimeDirectory } from "./external-runtime-directory.js";
import { externalRuntimeSettingsOperation } from "./external-runtime-settings.js";
import { prepareExternalRuntimeProvider } from "../../main/external-runtime-launch.js";
import type {
  RuntimeSettingsRequest,
  RuntimeSettingsSnapshot,
} from "../../shared/runtime-settings.js";

const host = await loadSeatbeltOnSyntheticHost();
const { acpSeatbeltProfile, assertSelfContainedMachO, createSeatbeltAcpExecution, SANDBOX_EXEC } =
  host.seatbelt;
afterAll(() => host.restore());
/** The real system files exist, and are worth checking, only on a Mac. */
const realSystemFiles = process.platform === "darwin";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

class FakeChild extends EventEmitter implements SandboxChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  exited = false;
  constructor(
    readonly pid: number,
    readonly file: string,
    readonly args: readonly string[],
  ) {
    super();
  }
  exit(code: number | null) {
    if (this.exited) return;
    this.exited = true;
    // A real child's stdout closes when it exits.
    this.stdout.end();
    queueMicrotask(() => this.emit("exit", code, code === null ? "SIGTERM" : null));
  }
}

type Script = (child: FakeChild) => void;

/** Injected spawn: records every requested launch and lets a test script each fake child. */
function fakeProcesses(script: (child: FakeChild) => void = () => {}) {
  const children: FakeChild[] = [];
  const signals: Array<[number, NodeJS.Signals]> = [];
  let nextPid = 7000;
  const deps: Required<Pick<SeatbeltDependencies, "spawn" | "killGroup">> = {
    spawn(file, args) {
      const child = new FakeChild(nextPid++, file, args);
      children.push(child);
      script(child);
      return child;
    },
    killGroup(pid, signal) {
      signals.push([pid, signal]);
      children.find((child) => child.pid === pid)?.exit(null);
    },
  };
  return {
    deps,
    children,
    signals,
    agents: () => children.filter((c) => c.args[2] !== "/bin/cat"),
  };
}

/** Seatbelt behaves: /dev/null is readable, /etc/hosts is denied. */
const enforcingSelfCheck: Script = (child) => {
  if (child.args[2] !== "/bin/cat") return;
  child.exit(child.args[3] === "/dev/null" ? 0 : 1);
};

function execution(script: Script = enforcingSelfCheck, extra: SeatbeltDependencies = {}) {
  const processes = fakeProcesses(script);
  return {
    ...processes,
    execution: createSeatbeltAcpExecution({
      platform: "darwin",
      arch: "arm64",
      sandboxExecutable: SANDBOX_EXEC,
      ...processes.deps,
      ...extra,
    }),
  };
}

async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(2);
  }
}

// ---------------------------------------------------------------- backend

test("the profile denies by default and grants exec only to the one approved program", () => {
  const profile = acpSeatbeltProfile("/opt/agents/acp-sample", "/Users/me/project");
  expect(profile).toStartWith("(version 1)\n(deny default)\n");
  for (const rule of [
    "(deny network*)",
    "(deny process-fork)",
    "(deny file-write*)",
    "(deny mach-lookup)",
  ])
    expect(profile).toContain(rule);
  expect(profile).toContain('(allow process-exec (literal "/opt/agents/acp-sample"))');
  expect(profile.match(/allow process-exec/g)).toHaveLength(1);
  expect(profile).not.toMatch(/\(allow (network|process-fork|mach-lookup|file-write\*)/);
  expect(profile).not.toContain('subpath "/Users/me/project"');
  expect(profile).toContain('(literal "/Users/me/project")');
  expect(profile).toContain('(allow file-write-data (literal "/dev/null"))');
  expect(() => acpSeatbeltProfile('/opt/a"b', "/tmp")).toThrow("plain absolute");
  expect(() => acpSeatbeltProfile("relative", "/tmp")).toThrow("plain absolute");
});

test("dyld may list only the root directory's own entry names, never a path below it", () => {
  // macOS 15 dyld opens "/" while locating the shared cache and aborts if denied.
  for (const cwd of ["/", "/Users/me/project"]) {
    const profile = acpSeatbeltProfile("/bin/cat", cwd);
    expect(profile.match(/file-read-data/g)).toEqual(["file-read-data"]);
    expect(profile).toContain('(allow file-read-data (literal "/"))');
    expect(profile).not.toMatch(/\(subpath "\/"\)/);
    expect(profile).not.toMatch(/\(regex|\(prefix/);
    expect(profile).not.toMatch(/\(allow file-read\* \(literal "\/"\)\)/);
    expect(profile).not.toMatch(/\(allow file-read\*?\)|\(allow file\*/);
    // The workspace and executable ancestors stay metadata-only.
    expect(profile).not.toContain('(allow file-read* (literal "/Users/me/project"))');
    expect(profile).toContain('(allow file-read* (literal "/bin/cat"))');
    for (const rule of ["(deny network*)", "(deny file-write*)", "(deny mach-lookup)"])
      expect(profile).toContain(rule);
  }
});

test("only canonical self-contained Mach-O programs for this CPU are launchable", () => {
  const root = temp("acp-macho-");
  const write = (name: string, bytes: Buffer | string, mode = 0o755) => {
    const path = join(root, name);
    writeFileSync(path, bytes);
    chmodSync(path, mode);
    return path;
  };
  // The self-check binary is read as bytes, never run. The stand-in is arm64 only;
  // the real macOS one is universal, so the x64 refusal proves which file was read.
  expect(() => assertSelfContainedMachO("/bin/cat", "arm64")).not.toThrow();
  expect(() => assertSelfContainedMachO("/bin/cat", "x64")).toThrow("does not match this CPU");
  if (realSystemFiles)
    host.real(() => {
      expect(() => assertSelfContainedMachO("/bin/cat", "arm64")).not.toThrow();
      expect(() => assertSelfContainedMachO("/bin/cat", "x64")).not.toThrow();
    });
  expect(() => assertSelfContainedMachO(write("ok", machO()), "arm64")).not.toThrow();
  const rejected: Array<[string, string]> = [
    [write("script", "#!/usr/bin/env node\n"), "Scripts and interpreters"],
    [write("brew", machO({ dylibs: ["/opt/homebrew/lib/libssl.dylib"] })), "outside the system"],
    [write("rpath", machO({ dylibs: ["@rpath/libfoo.dylib"] })), "outside the system"],
    [write("loader", machO({ dylinker: "/tmp/dyld" })), "unknown loader"],
    [write("noloader", machO({ dylinker: "" })), "no system loader"],
    [write("x86", machO({ cpu: 0x01000007 })), "does not match this CPU"],
    [write("dylib", machO({ filetype: 6 })), "not a program"],
    [write("writable", machO(), 0o777), "world writable"],
    [write("short", Buffer.from([0xcf])), "not a Mach-O"],
  ];
  // A non-root user may be unable to set the setuid bit; check it only when it took effect.
  const setuid = write("setuid", machO(), 0o4755);
  if (lstatSync(setuid).mode & 0o4000) rejected.push([setuid, "setuid"]);
  for (const [path, reason] of rejected) {
    expect(() => assertSelfContainedMachO(path, "arm64")).toThrow(reason);
  }
  expect(() => assertSelfContainedMachO(join(root, "ok"), "riscv")).toThrow("CPU");
});

test("the environment decides availability without running anything", () => {
  const linux = createSeatbeltAcpExecution({
    platform: "linux",
    spawn: () => {
      throw new Error("spawned");
    },
  });
  expect(linux.state()).toBe("unsupported-platform");
  expect(linux.unavailable()).toMatchObject({ code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE" });
  const root = temp("acp-untrusted-");
  const own = join(root, "sandbox-exec");
  writeFileSync(own, machO());
  chmodSync(own, 0o755);
  expect(createSeatbeltAcpExecution({ platform: "darwin", sandboxExecutable: own }).state()).toBe(
    "sandbox-unavailable",
  );
  expect(
    createSeatbeltAcpExecution({
      platform: "darwin",
      sandboxExecutable: join(root, "missing"),
    }).state(),
  ).toBe("sandbox-unavailable");
  // The default launcher path is trusted when it is a root-owned system file...
  expect(createSeatbeltAcpExecution({ platform: "darwin" }).state()).toBe("unverified");
  // ...which, without the stand-in, only a real Mac has.
  const darwin = host.real(() => createSeatbeltAcpExecution({ platform: "darwin" }));
  expect(darwin.state()).toBe(realSystemFiles ? "unverified" : "sandbox-unavailable");
});

function agentFixture() {
  const root = temp("acp-agent-");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const command = join(root, "acp-sample");
  writeFileSync(command, machO());
  chmodSync(command, 0o755);
  return { root, workspace, command };
}

async function openAndProbe() {
  const f = agentFixture();
  const p = execution((child) => {
    enforcingSelfCheck(child);
    if (child.args.includes("--version")) {
      child.stdout.end("acp-sample 2.4.1\n");
      child.exit(0);
    }
  });
  expect(p.execution.state()).toBe("unverified");
  const controller = new AbortController();
  const invocation = {
    command: f.command,
    args: Object.freeze(["serve", "--stdio"]),
    cwd: f.workspace,
    environment: Object.freeze({ PATH: "/usr/bin" }),
    signal: controller.signal,
  };
  expect(await p.execution.probeVersion({ ...invocation, args: ["--version"] })).toBe("2.4.1");
  expect(p.execution.state()).toBe("verified");
  const transport = await p.execution.open(invocation);
  const launched = p.children.map((child) => [child.file, child.args.slice(2)]);
  expect(launched).toEqual([
    [SANDBOX_EXEC, ["/bin/cat", "/dev/null"]],
    [SANDBOX_EXEC, ["/bin/cat", "/etc/hosts"]],
    [SANDBOX_EXEC, [f.command, "--version"]],
    [SANDBOX_EXEC, [f.command, "serve", "--stdio"]],
  ]);
  for (const child of p.children) {
    expect(child.args[0]).toBe("-p");
    expect(child.args[1]).toBe(
      acpSeatbeltProfile(child.args[2], child.args[2] === "/bin/cat" ? "/" : f.workspace),
    );
  }
  const agent = p.agents().at(-1)!;
  expect(agent.exited).toBe(false);
  // Revocation of the approval generation stops the process without the session.
  controller.abort();
  await until(() => agent.exited, "revoked agent exit");
  expect(p.signals).toContainEqual([agent.pid, "SIGTERM"]);
  await transport.close();
  expect(agent.stdin.destroyed && agent.stdout.destroyed).toBe(true);
}

test("open and probe both start only through the Seatbelt launcher after the self-check", async () => {
  await openAndProbe();
  // On a Mac the same flow also holds against the real /bin/cat and launcher files.
  if (realSystemFiles) await host.real(openAndProbe);
});

test("a failed or unprovable self-check keeps every launch and probe closed", async () => {
  const f = agentFixture();
  for (const script of [
    // Seatbelt did not deny the read: no enforcement.
    (child: FakeChild) => {
      child.stdout.end(child.args[3] === "/etc/hosts" ? "127.0.0.1 localhost\n" : "");
      child.exit(0);
    },
    // The positive control cannot run under the profile.
    (child: FakeChild) => child.exit(child.args[3] === "/dev/null" ? 65 : 1),
  ]) {
    const p = execution(script);
    const invocation = {
      command: f.command,
      args: ["serve"],
      cwd: f.workspace,
      environment: {},
      signal: new AbortController().signal,
    };
    await expect(p.execution.open(invocation)).rejects.toMatchObject({
      code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
    });
    await expect(
      p.execution.probeVersion({ ...invocation, args: ["--version"] }),
    ).rejects.toMatchObject({
      code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
    });
    expect(p.execution.state()).toBe("self-check-failed");
    expect(p.execution.unavailable()).toMatchObject({
      code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
    });
    expect(p.agents()).toHaveLength(0);
  }
});

test("unsupported targets, aborts, timeouts and oversized output release without a version", async () => {
  const f = agentFixture();
  const script = join(f.root, "script");
  writeFileSync(script, "#!/bin/sh\n");
  chmodSync(script, 0o755);
  let mode: "hang" | "flood" | "fail" = "hang";
  const p = execution((child) => {
    enforcingSelfCheck(child);
    if (child.args[2] === "/bin/cat") return;
    if (mode === "flood") child.stdout.write("9".repeat(5_000));
    if (mode === "fail") {
      child.stdout.end("1.0.0\n");
      child.exit(2);
    }
  });
  const base = { args: ["--version"], cwd: f.workspace, environment: {} };
  await expect(
    p.execution.probeVersion({ ...base, command: script, signal: new AbortController().signal }),
  ).rejects.toMatchObject({ code: "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED" });
  const nonCanonical = join(f.root, "linked-workspace");
  symlinkSync(f.workspace, nonCanonical);
  await expect(
    p.execution.open({
      ...base,
      command: f.command,
      cwd: nonCanonical,
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ code: "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED" });
  expect(p.agents()).toHaveLength(0);
  const before = 0;

  const controller = new AbortController();
  const hanging = p.execution.probeVersion({
    ...base,
    command: f.command,
    signal: controller.signal,
  });
  await until(() => p.agents().length === before + 1, "probe start");
  controller.abort();
  expect(await hanging).toBeUndefined();
  expect(p.agents().at(-1)!.exited).toBe(true);

  mode = "flood";
  expect(
    await p.execution.probeVersion({
      ...base,
      command: f.command,
      signal: AbortSignal.timeout(1_500),
    }),
  ).toBeUndefined();
  expect(p.agents().at(-1)!.exited).toBe(true);
  mode = "fail";
  expect(
    await p.execution.probeVersion({
      ...base,
      command: f.command,
      signal: new AbortController().signal,
    }),
  ).toBeUndefined();
  mode = "hang";
  expect(
    await p.execution.probeVersion({
      ...base,
      command: f.command,
      signal: AbortSignal.timeout(20),
    }),
  ).toBeUndefined();
  for (const child of p.agents()) expect(child.exited).toBe(true);
});

// ---------------------------------------------------------------- description

test("structured questions are an ACP-only opt-in that defaults to off", () => {
  const base = {
    id: "sample-alpha",
    displayName: "Alpha",
    protocol: "acp",
    launch: { command: "acp-sample" },
  };
  expect(parseExternalRuntimeDescriptor(base)).not.toHaveProperty("structuredQuestions");
  expect(
    parseExternalRuntimeDescriptor({ ...base, structuredQuestions: false }),
  ).not.toHaveProperty("structuredQuestions");
  expect(
    parseExternalRuntimeDescriptor({ ...base, structuredQuestions: true }).structuredQuestions,
  ).toBe(true);
  expect(() => parseExternalRuntimeDescriptor({ ...base, structuredQuestions: "yes" })).toThrow(
    "Invalid structuredQuestions",
  );
  expect(() =>
    parseExternalRuntimeDescriptor({
      ...base,
      protocol: "codex-app-server",
      launch: { command: "codex", args: ["app-server"] },
      structuredQuestions: true,
    }),
  ).toThrow("only described for ACP");
});

// ------------------------------------------- settings → directory → admission → adapter

function hostFixture(processes = execution()) {
  const root = temp("acp-host-");
  const bin = join(root, "bin");
  const descriptors = join(root, "external-runtimes");
  const workspace = join(root, "workspace");
  mkdirSync(bin);
  mkdirSync(descriptors);
  mkdirSync(workspace);
  const command = join(bin, "acp-sample");
  writeFileSync(command, machO());
  chmodSync(command, 0o755);
  const write = (source: string, fields: Record<string, unknown>) =>
    writeFileSync(
      join(descriptors, source),
      JSON.stringify({
        displayName: fields.id,
        protocol: "acp",
        launch: { command: "acp-sample", args: ["serve"] },
        options: ["resume"],
        ...fields,
      }),
    );
  write("alpha.json", { id: "sample-alpha", structuredQuestions: true });
  write("beta.json", { id: "sample-beta" });
  const directory = new ExternalRuntimeDirectory(
    root,
    { PATH: bin, HOME: root },
    processes.execution,
  );
  const service = new HostBusinessCalls({
    "external-runtime/settings": externalRuntimeSettingsOperation(directory, () => true, root),
  });
  const invoke = (input: RuntimeSettingsRequest) =>
    service.run(
      crypto.randomUUID(),
      "external-runtime/settings",
      input,
    ) as Promise<RuntimeSettingsSnapshot>;
  const row = async (id: string) => {
    const found = (await invoke({ action: "list" })).rows.find(
      (entry) => "id" in entry && entry.id === id,
    );
    if (!found || found.state === "invalid") throw new Error(`missing ${id}`);
    return found;
  };
  return {
    root,
    bin,
    descriptors,
    workspace,
    command,
    write,
    directory,
    invoke,
    row,
    ...processes,
  };
}

test("production assembly hands the directory the Host Seatbelt boundary", () => {
  const source = readFileSync(
    new URL("../../main/desktop-host/utility.ts", import.meta.url),
    "utf8",
  );
  const construction = source.match(/new ExternalRuntimeDirectory\(([\s\S]*?)\);/);
  expect(construction?.[1]).toBeDefined();
  const args = construction![1].split(",").map((part) => part.trim());
  expect(args[2]).toBe("createSeatbeltAcpExecution()");
  expect(source).toContain(
    'import { createSeatbeltAcpExecution } from "../../host/composition/acp-seatbelt-execution.js";',
  );
  // The backend module launches nothing except through the Seatbelt launcher.
  const backend = readFileSync(new URL("./acp-seatbelt-execution.ts", import.meta.url), "utf8");
  expect(backend.match(/spawnProcess\(/g)).toHaveLength(1);
  expect(backend).toContain('spawn(sandbox, ["-p", profile, command, ...args]');
  expect(backend).not.toMatch(/\b(exec|execFile|execSync|spawnSync|fork)\(/);
});

test("two canonical IDs share the ACP adapter and nothing runs before approval", async () => {
  const h = hostFixture();
  const registry = createExternalRuntimeRegistry(
    h.directory.inspect().flatMap((row) => ("descriptor" in row ? [row.descriptor] : [])),
  );
  const alpha = registry.get("sample-alpha")!;
  const beta = registry.get("sample-beta")!;
  expect(protocolAdapterFor(alpha.protocol)).toBe(protocolAdapterFor(beta.protocol)!);
  const alphaRow = await h.row("sample-alpha");
  expect(alphaRow).toMatchObject({
    state: "pending",
    availability: "eligible",
    isolation: "unverified",
    structuredQuestions: "approval-required",
  });
  expect(await h.row("sample-beta")).not.toHaveProperty("structuredQuestions");
  await expect(h.invoke({ action: "test", token: alphaRow.token })).rejects.toThrow("approval");
  await expect(h.directory.admit("sample-alpha", h.workspace)).rejects.toThrow(
    "awaiting local approval",
  );
  expect(h.children).toHaveLength(0);
});

test("the structured question grant needs its own recorded approval", async () => {
  const h = hostFixture();
  // An approval written before this capability existed: same bytes, no grant.
  const alpha = h.directory
    .inspect()
    .find((row) => "review" in row && row.review.id === "sample-alpha")!;
  if (!("review" in alpha)) throw new Error("unreachable");
  mkdirSync(join(h.root, "external-runtime-approvals"), { mode: 0o700 });
  writeFileSync(
    join(h.root, "external-runtime-approvals", "alpha.json"),
    JSON.stringify({ ...alpha.review, nonce: crypto.randomUUID() }),
  );
  const legacy = await h.row("sample-alpha");
  expect(legacy).toMatchObject({ state: "approved", structuredQuestions: "approval-required" });
  const old = await h.directory.admit("sample-alpha", h.workspace);
  expect(old.acpStructuredQuestions).toBeUndefined();
  expect(old.acpProcess).toBeDefined();

  await h.invoke({ action: "approve", token: legacy.token });
  const granted = await h.row("sample-alpha");
  expect(granted).toMatchObject({ state: "approved", structuredQuestions: "granted" });
  // The upgrade replaced the approval generation; the older grant is dead.
  expect(() => old.assertCurrent()).toThrow();
  const admission = await h.directory.admit("sample-alpha", h.workspace);
  expect(admission.acpStructuredQuestions).toBe(true);
  await expect(h.invoke({ action: "approve", token: granted.token })).rejects.toThrow(
    "already changed",
  );

  // A description without the declaration never receives the grant.
  const beta = await h.row("sample-beta");
  await h.invoke({ action: "approve", token: beta.token });
  expect(
    (await h.directory.admit("sample-beta", h.workspace)).acpStructuredQuestions,
  ).toBeUndefined();

  // Dropping the declaration changes the digest: it is no longer approved.
  h.write("alpha.json", { id: "sample-alpha", structuredQuestions: false });
  expect(await h.row("sample-alpha")).toMatchObject({ state: "changed" });
  expect(() => admission.assertCurrent()).toThrow();
  expect(h.agents()).toHaveLength(0);
});

test("an approved launch opens through the boundary; change and revoke stop it", async () => {
  const h = hostFixture();
  for (const id of ["sample-alpha", "sample-beta"]) {
    await h.invoke({ action: "approve", token: (await h.row(id)).token });
  }
  const alpha = await h.directory.admit("sample-alpha", h.workspace);
  const transport = await alpha.acpProcess!.open();
  const beta = await h.directory.admit("sample-beta", h.workspace);
  const second = await beta.acpProcess!.open();
  const [first, other] = h.agents();
  expect(first.args.slice(2)).toEqual([realpathSync(h.command), "serve"]);
  expect(first.file).toBe(SANDBOX_EXEC);
  expect(other.args.slice(2)).toEqual([realpathSync(h.command), "serve"]);

  // Same-length byte change to alpha: changed, its live process is stopped.
  h.write("alpha.json", { id: "sample-alpha", structuredQuestions: true, displayName: "Alpha" });
  h.directory.inspect();
  await until(() => first.exited, "changed description stop");
  expect(() => alpha.assertCurrent()).toThrow();
  expect(other.exited).toBe(false);
  // Revoking beta through settings stops its process too.
  await h.invoke({ action: "revoke", token: (await h.row("sample-beta")).token });
  await until(() => other.exited, "revoked description stop");
  await transport.close();
  await second.close();
  await expect(alpha.acpProcess!.open()).rejects.toThrow();
  expect(h.agents()).toHaveLength(2);
});

test("unsupported launch types, missing backends and failed self-checks are shown and refused", async () => {
  const h = hostFixture(
    execution((child) => {
      child.stdout.end(child.args[3] === "/etc/hosts" ? "leak" : "");
      child.exit(0);
    }),
  );
  for (const id of ["sample-alpha", "sample-beta"]) {
    await h.invoke({ action: "approve", token: (await h.row(id)).token });
  }
  // A script on PATH cannot be confined by the boundary.
  writeFileSync(h.command, "#!/bin/sh\n");
  expect(await h.row("sample-alpha")).toMatchObject({ availability: "acp-launch-unsupported" });
  await expect(h.directory.admit("sample-alpha", h.workspace)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED",
  });
  writeFileSync(h.command, machO());
  chmodSync(h.command, 0o755);
  // The settings test runs the self-check first; Seatbelt "leaked" the denied file.
  const row = await h.row("sample-beta");
  const after = (await h.invoke({ action: "test", token: row.token })).rows.find(
    (entry) => "id" in entry && entry.id === "sample-beta",
  )!;
  expect(after).toMatchObject({
    check: "failed",
    isolation: "self-check-failed",
    availability: "acp-isolation",
  });
  await expect(h.directory.admit("sample-alpha", h.workspace)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
  });
  expect(h.agents()).toHaveLength(0);

  // No backend at all: the original closed state.
  const bare = new ExternalRuntimeDirectory(h.root, { PATH: h.bin, HOME: h.root });
  const shown = bare
    .inspect()
    .find((entry) => "review" in entry && entry.review.id === "sample-alpha")!;
  expect(shown).toMatchObject({
    isolation: "absent",
    readiness: { availability: "acp-isolation" },
  });
  await expect(bare.admit("sample-alpha", h.workspace)).rejects.toMatchObject({
    code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE",
  });
});

test("a minimum version is probed only inside the same boundary", async () => {
  const h = hostFixture(
    execution((child) => {
      enforcingSelfCheck(child);
      if (child.args.includes("--version")) {
        child.stdout.end("acp-sample 0.9.0\n");
        child.exit(0);
      }
    }),
  );
  h.write("beta.json", { id: "sample-beta", minimumVersion: "1.0.0" });
  await h.invoke({ action: "approve", token: (await h.row("sample-beta")).token });
  await expect(h.directory.admit("sample-beta", h.workspace)).rejects.toThrow(
    "Upgrade sample-beta",
  );
  const probes = h.agents();
  expect(probes).toHaveLength(1);
  expect(probes[0].file).toBe(SANDBOX_EXEC);
  expect(probes[0].args.slice(2)).toEqual([realpathSync(h.command), "--version"]);
  expect(probes.some((child) => child.args.includes("serve"))).toBe(false);
});

async function handshake(
  h: ReturnType<typeof hostFixture>,
  id: string,
  hooks: { ask: boolean; authorized: boolean },
) {
  const admission = await h.directory.admit(id, h.workspace);
  const adapter = protocolAdapterFor("acp")!;
  const options = {
    cwd: h.workspace,
    projectTrusted: true,
    businessSessionId: "business-1",
    admission,
    getRuntimeToolAuthorization: () => hooks.authorized,
    hooks: hooks.ask
      ? {
          requireStructuredQuestionRecording: true as const,
          onStructuredQuestion: async () => ({ status: "skipped" as const }),
        }
      : {},
  } as unknown as Parameters<NonNullable<typeof adapter.validateStart>>[0];
  adapter.validateStart!(options);
  const session = adapter.prepare({
    descriptor: admission.descriptor,
    options,
    host: {} as never,
  } as never);
  const before = h.agents().length;
  const connecting = session.connect({
    bridge: { url: "http://127.0.0.1:1/mcp", token: "unused" } as never,
    exposedToolNames: [],
    hostMcpServers: [],
    disconnected: () => {},
    own: () => {},
    log: () => {},
  });
  await until(() => h.agents().length === before + 1, "agent start");
  const agent = h.agents().at(-1)!;
  const frame = await new Promise<Record<string, any>>((resolve) => {
    let text = "";
    agent.stdin.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const newline = text.indexOf("\n");
      if (newline >= 0) resolve(JSON.parse(text.slice(0, newline)));
    });
  });
  // The synthetic peer refuses initialization; the connection must fail and release.
  agent.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "no" } }) + "\n",
  );
  await expect(connecting).rejects.toBeDefined();
  await until(() => agent.exited, "failed handshake release");
  return frame;
}

test("the adapter offers questions only with the grant, an attended hook and current authority", async () => {
  const h = hostFixture();
  for (const id of ["sample-alpha", "sample-beta"]) {
    await h.invoke({ action: "approve", token: (await h.row(id)).token });
  }
  const offered = (frame: Record<string, any>) =>
    frame.method === "initialize" && "elicitation" in frame.params.clientCapabilities;
  expect(offered(await handshake(h, "sample-alpha", { ask: true, authorized: true }))).toBe(true);
  // No attended question hook (for example an unattended run), no offer.
  expect(offered(await handshake(h, "sample-alpha", { ask: false, authorized: true }))).toBe(false);
  // Question approval is not tool authority and cannot replace it.
  expect(offered(await handshake(h, "sample-alpha", { ask: true, authorized: false }))).toBe(false);
  // A description without the declared and approved capability: never.
  expect(offered(await handshake(h, "sample-beta", { ask: true, authorized: true }))).toBe(false);
  for (const child of h.agents()) expect(child.exited).toBe(true);
});

/**
 * Completes a session setup with a synthetic peer that claims every MCP
 * transport, then returns the frames the Host sent and the live connection.
 */
async function openSession(
  h: ReturnType<typeof hostFixture>,
  id: string,
  setup: { continuation: "new" | "load" | "resume"; ask: boolean },
) {
  const admission = await h.directory.admit(id, h.workspace);
  const adapter = protocolAdapterFor("acp")!;
  const resume = setup.continuation !== "new";
  const options = {
    cwd: h.workspace,
    projectTrusted: true,
    businessSessionId: "business-1",
    ...(resume ? { resumeRuntimeSessionId: "synthetic-session" } : {}),
    admission,
    getRuntimeToolAuthorization: () => true,
    hooks: setup.ask
      ? {
          requireStructuredQuestionRecording: true as const,
          onStructuredQuestion: async () => ({ status: "skipped" as const }),
        }
      : {},
  } as unknown as Parameters<NonNullable<typeof adapter.validateStart>>[0];
  adapter.validateStart!(options);
  const session = adapter.prepare({
    descriptor: admission.descriptor,
    options,
    host: {} as never,
  } as never);
  const before = h.agents().length;
  const connecting = session.connect({
    // Never dialled: the fake peer only answers; nothing listens on this port.
    bridge: { url: "http://127.0.0.1:1/mcp", token: "synthetic-test-only" } as never,
    exposedToolNames: ["Read", "AskUserQuestion"],
    hostMcpServers: [],
    disconnected: () => {},
    own: () => {},
    log: () => {},
  });
  await until(() => h.agents().length === before + 1, "agent start");
  const agent = h.agents().at(-1)!;
  const frames: Record<string, any>[] = [];
  let text = "";
  agent.stdin.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    const lines = text.split("\n");
    text = lines.pop()!;
    for (const line of lines) {
      const frame = JSON.parse(line);
      frames.push(frame);
      if (frame.id === undefined) continue;
      const result =
        frame.method === "initialize"
          ? {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: setup.continuation === "load",
                ...(setup.continuation === "resume" ? { sessionCapabilities: { resume: {} } } : {}),
                mcpCapabilities: { http: true, sse: true },
              },
            }
          : { sessionId: "synthetic-session" };
      queueMicrotask(() =>
        agent.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n"),
      );
    }
  });
  const connection = (await connecting) as Awaited<typeof connecting> & {
    acpCapabilities?: Record<string, unknown>;
  };
  const method = setup.continuation === "new" ? "session/new" : `session/${setup.continuation}`;
  return {
    admission,
    connection,
    initialize: frames.find((frame) => frame.method === "initialize")!,
    setup: frames.find((frame) => frame.method === method)!,
  };
}

test("the stdio-only Seatbelt boundary never offers the loopback bridge an HTTP peer claims", async () => {
  const h = hostFixture();
  for (const id of ["sample-alpha", "sample-beta"]) {
    await h.invoke({ action: "approve", token: (await h.row(id)).token });
  }
  expect(h.execution.connectivity).toBe("stdio-only");
  for (const continuation of ["new", "load", "resume"] as const) {
    const opened = await openSession(h, "sample-alpha", { continuation, ask: true });
    try {
      // The Host fact travels with this admission; the peer's claim is not evidence.
      expect(opened.admission.acpProcess?.connectivity).toBe("stdio-only");
      expect(opened.setup.params.mcpServers).toEqual([]);
      expect(opened.connection.offeredHostToolNames).toEqual([]);
      // The approved, attended stdio question channel is unaffected.
      expect(opened.initialize.params.clientCapabilities.elicitation).toBeDefined();
      expect(opened.connection.acpCapabilities).toMatchObject({
        reviewedTools: "unsupported",
        structuredQuestions: "elicitation",
      });
    } finally {
      await opened.connection.close();
    }
  }
  // Without the question grant, an unreachable AskUserQuestion is not a host-tool fallback.
  const ungranted = await openSession(h, "sample-beta", { continuation: "new", ask: true });
  try {
    expect(ungranted.initialize.params.clientCapabilities.elicitation).toBeUndefined();
    expect(ungranted.setup.params.mcpServers).toEqual([]);
    expect(ungranted.connection.offeredHostToolNames).toEqual([]);
    expect(ungranted.connection.acpCapabilities).toMatchObject({
      reviewedTools: "unsupported",
      structuredQuestions: "unsupported",
    });
  } finally {
    await ungranted.connection.close();
  }
  for (const child of h.agents()) expect(child.exited).toBe(true);
});

test("local descriptions never reach admission without an attended local owner", async () => {
  let admitted = 0;
  const request = {
    sessionId: "scheduled",
    kind: "acp",
    runtimeId: "sample-alpha",
    cwd: tmpdir(),
  } as unknown as Parameters<typeof prepareExternalRuntimeProvider>[0];
  const admit = async () => {
    admitted++;
    throw new Error("unexpected admission");
  };
  await expect(
    prepareExternalRuntimeProvider(request, (() => {}) as never, admit as never, true, false),
  ).rejects.toThrow("authorized local Host workspace");
  await expect(
    prepareExternalRuntimeProvider(request, (() => {}) as never, admit as never, false, true),
  ).rejects.toThrow("authorized local Host workspace");
  expect(admitted).toBe(0);
});
