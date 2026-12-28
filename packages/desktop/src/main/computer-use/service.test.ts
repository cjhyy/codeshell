import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { CuaDriverHost, type CuaDriverHostOptions } from "./cua-driver-host.js";
import {
  endCuaComputerUse,
  getCuaDriverHost,
  hostMcpServersEnv,
  initCuaComputerUse,
  observeComputerUseRunControl,
  observeComputerUseRunEvent,
  resetCuaComputerUse,
  setComputerUseControl,
  type CuaComputerUseInputs,
} from "./service.js";
import { NATIVE_COMPUTER_USE_INSTRUCTIONS } from "./guidance.js";
import { InputGate } from "./input-gate.js";
import {
  notifyRunInterrupted,
  notifyRunStopRequested,
  onRunStopRequested,
} from "../run-stop-signals.js";
import { ComputerActivityBus } from "./computer-activity-bus.js";

const APP_PATH = "/test/packages/desktop";
const DRIVER = {};

class FakeChild extends EventEmitter {
  pid = 1234;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kills: NodeJS.Signals[] = [];
  autoExit = true;
  kill(signal: NodeJS.Signals): boolean {
    this.kills.push(signal);
    if (this.autoExit) queueMicrotask(() => this.exit(signal));
    return true;
  }
  exit(signal: NodeJS.Signals): void {
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }
  crash(): void {
    this.exitCode = 1;
    this.emit("exit", 1, null);
  }
}

function enabledHarness(overrides: Partial<CuaDriverHostOptions> = {}) {
  const children: FakeChild[] = [];
  const spawnOptions: SpawnOptions[] = [];
  const inputs: CuaComputerUseInputs = {
    flags: { computer_use_cua_global: true },
    platform: "darwin",
    isPackaged: false,
    appPath: APP_PATH,
    isExecutable: () => true,
    env: DRIVER,
    createHost: (options) =>
      new CuaDriverHost({
        ...options,
        socketReady: () => true,
        spawn: (_command, _args, options) => {
          const child = new FakeChild();
          children.push(child);
          spawnOptions.push(options);
          return child as unknown as ChildProcess;
        },
        ...overrides,
      }),
  };
  const decision = initCuaComputerUse(inputs);
  if (!decision.enabled) throw new Error(`unexpected gate: ${decision.reason}`);
  return { host: decision.host, inputs, children, spawnOptions };
}

afterEach(() => resetCuaComputerUse());

describe("Computer Use spike gates", () => {
  test.each([
    {},
    { computer_use_cua: true },
    { computer_use_cua: true, computer_use_cua_global: false },
  ])("requires opt-in to the current application scope (%j)", (flags) => {
    const decision = initCuaComputerUse({
      flags,
      platform: "darwin",
      isPackaged: false,
      env: DRIVER,
    });
    expect(decision.enabled).toBe(false);
    expect(hostMcpServersEnv()).toBeUndefined();
  });

  test("stays off outside macOS", () => {
    const decision = initCuaComputerUse({
      flags: { computer_use_cua_global: true },
      platform: "linux",
      isPackaged: false,
      env: DRIVER,
    });
    expect(decision).toEqual({ enabled: false, reason: "unsupported_platform" });
  });

  test("reports a missing driver", () => {
    const decision = initCuaComputerUse({
      flags: { computer_use_cua_global: true },
      platform: "darwin",
      isPackaged: false,
      appPath: "/definitely/missing",
    });
    expect(decision).toEqual({ enabled: false, reason: "driver_not_found" });
  });

  test("exposes host:cua-driver only after daemon readiness", async () => {
    const { host } = enabledHarness();
    expect(hostMcpServersEnv()).toBeUndefined();
    const startup = host.start();
    expect(host.status().state).toBe("starting");
    expect(hostMcpServersEnv()).toBeUndefined();
    await startup;
    const parsed = JSON.parse(hostMcpServersEnv()!);
    expect(parsed["host:cua-driver"].command).toBe(
      `${APP_PATH}/out/native/CodeShell Computer Use.app/Contents/Resources/cua-driver`,
    );
    expect(parsed["host:cua-driver"].args).toEqual([
      "mcp",
      "--embedded",
      "--socket",
      host.status().socketPath,
    ]);
    expect(parsed["host:cua-driver"].inlineImages).toBe(true);
    // Native Sessions learn how to drive it, in the tools' short names.
    expect(parsed["host:cua-driver"].instructions).toBe(NATIVE_COMPUTER_USE_INSTRUCTIONS);
    expect(parsed["host:cua-driver"].instructions).toContain("get_window_state");
  });

  test("failed startup and stopped hosts are absent from worker declarations", async () => {
    const { host } = enabledHarness({
      spawn: () => {
        throw new Error("spawn unavailable");
      },
    });
    await expect(host.start()).rejects.toThrow("spawn unavailable");
    expect(host.status().state).toBe("failed");
    expect(hostMcpServersEnv()).toBeUndefined();
    await host.stop();
    expect(hostMcpServersEnv()).toBeUndefined();
  });

  test("new workers cannot connect while the daemon is restarting", async () => {
    let resumeBackoff!: () => void;
    const { host, children } = enabledHarness({
      sleep: () =>
        new Promise<void>((resolve) => {
          resumeBackoff = resolve;
        }),
    });
    await host.start();
    children[0]!.crash();
    expect(host.status().state).toBe("restarting");
    expect(hostMcpServersEnv()).toBeUndefined();
    const restarted = host.start().catch((error) => error);
    await host.stop();
    resumeBackoff();
    expect(String(await restarted)).toContain("stopped");
  });

  test("repeated enabled initialization reuses the process-wide host", async () => {
    const { host, inputs, children } = enabledHarness();
    await host.start();
    const repeated = initCuaComputerUse({
      ...inputs,
      createHost: () => {
        throw new Error("must reuse existing host");
      },
    });
    expect(repeated).toEqual({ enabled: true, host });
    expect(getCuaDriverHost()).toBe(host);
    expect(children).toHaveLength(1);
    expect(children[0]!.kills).toEqual([]);
  });

  test("initialization replaces a stopped host", async () => {
    const { host, inputs, children } = enabledHarness();
    await host.start();
    await host.stop();
    const repeated = initCuaComputerUse(inputs);
    expect(repeated.enabled).toBe(true);
    if (!repeated.enabled) throw new Error("expected enabled host");
    expect(repeated.host).not.toBe(host);
    expect(repeated.host.status().socketPath).not.toBe(host.status().socketPath);
    await repeated.host.start();
    expect(children).toHaveLength(2);
  });

  test("turning the flag off immediately revokes registration and stops the old host", async () => {
    const { host, inputs, children } = enabledHarness();
    await host.start();
    expect(initCuaComputerUse({ ...inputs, flags: {} })).toEqual({
      enabled: false,
      reason: "flag_off",
    });
    expect(getCuaDriverHost()).toBeUndefined();
    expect(hostMcpServersEnv()).toBeUndefined();
    expect(host.status().state).toBe("stopped");
    await host.stop();
    expect(children[0]!.kills).toEqual(["SIGTERM"]);
  });

  for (const gate of ["unsupported_platform", "driver_not_found"] as const) {
    test(`${gate} revokes a previously enabled host`, async () => {
      const { host, inputs } = enabledHarness();
      await host.start();
      const changes =
        gate === "unsupported_platform"
          ? { platform: "linux" as const }
          : { isExecutable: () => false };
      expect(initCuaComputerUse({ ...inputs, ...changes })).toEqual({
        enabled: false,
        reason: gate,
      });
      expect(hostMcpServersEnv()).toBeUndefined();
      expect(host.status().state).toBe("stopped");
      await host.stop();
    });
  }

  test("changing the executable stops the old host and creates a separate one", async () => {
    const { host, inputs, children } = enabledHarness();
    await host.start();
    const replacement = initCuaComputerUse({
      ...inputs,
      appPath: "/different/checkouts/desktop",
    });
    expect(replacement.enabled).toBe(true);
    if (!replacement.enabled) throw new Error("expected enabled replacement");
    expect(replacement.host).not.toBe(host);
    expect(host.status().state).toBe("stopped");
    expect(replacement.host.status().socketPath).not.toBe(host.status().socketPath);
    await replacement.host.start();
    await host.stop();
    expect(children).toHaveLength(2);
    expect(children[0]!.kills).toEqual(["SIGTERM"]);
    expect(replacement.host.status().state).toBe("running");
  });

  test("reset waits for shutdown while clearing registration immediately", async () => {
    const { host, children } = enabledHarness();
    await host.start();
    children[0]!.autoExit = false;
    let finished = false;
    const reset = resetCuaComputerUse().then(() => {
      finished = true;
    });
    expect(getCuaDriverHost()).toBeUndefined();
    expect(hostMcpServersEnv()).toBeUndefined();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).toBe(false);
    children[0]!.exit("SIGTERM");
    await reset;
    expect(finished).toBe(true);
  });

  test("forwards the selected environment through the daemon allowlist", async () => {
    const { inputs, spawnOptions } = enabledHarness();
    await resetCuaComputerUse();
    const decision = initCuaComputerUse({
      ...inputs,
      env: {
        ...DRIVER,
        PATH: "/selected/bin",
        HOME: "/selected/home",
        OPENAI_API_KEY: "must-not-reach-daemon",
        CUA_DRIVER_PERMISSION_MODE: "unrestricted",
        CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: "1",
      },
    });
    if (!decision.enabled) throw new Error("expected enabled host");
    await decision.host.start();
    expect(spawnOptions[0]!.env).toEqual({
      PATH: "/selected/bin",
      HOME: "/selected/home",
    });
  });
});

describe("Computer Use execution gate wiring", () => {
  test("the driver is not offered on macOS without the proxy that enforces the gate", () => {
    const decision = initCuaComputerUse({
      flags: { computer_use_cua_global: true },
      platform: "darwin",
      isPackaged: false,
      appPath: APP_PATH,
      isExecutable: () => true,
      env: DRIVER,
      requireProxy: true,
    });
    expect(decision).toEqual({ enabled: false, reason: "control_unavailable" });
  });

  test("ending computer use holds the proxies before the driver is told to exit", async () => {
    const { host, children } = enabledHarness();
    await host.start();
    const kills = children[0]!.kills;
    let killsWhenHeld: number | undefined;
    setComputerUseControl({
      gate: new InputGate(),
      bus: new ComputerActivityBus(),
      turnOff: () => void (killsWhenHeld = kills.length),
    });
    try {
      await endCuaComputerUse();
    } finally {
      setComputerUseControl(undefined);
    }
    expect(killsWhenHeld).toBe(0);
    expect(kills).toEqual(["SIGTERM"]);
    expect(getCuaDriverHost()).toBeUndefined();
  });

  test("Stop cancels the Session at the gate and its next run clears it", () => {
    const control = { gate: new InputGate(), bus: new ComputerActivityBus() };
    observeComputerUseRunControl({ method: "agent/cancel", params: { sessionId: "s1" } }, control);
    expect(control.gate.snapshot().cancelledSessions).toEqual(["s1"]);
    observeComputerUseRunControl({ method: "agent/approve", params: { sessionId: "s1" } }, control);
    expect(control.gate.snapshot().cancelledSessions).toEqual(["s1"]);
    observeComputerUseRunControl({ method: "agent/run", params: { sessionId: "s1" } }, control);
    expect(control.gate.snapshot().cancelledSessions).toEqual([]);
    observeComputerUseRunControl({ method: "agent/cancel", params: {} }, control);
    expect(control.gate.snapshot().cancelledSessions).toEqual([]);
    // A queued turn of the same Session starts without another agent/run.
    observeComputerUseRunControl({ method: "agent/cancel", params: { sessionId: "s2" } }, control);
    observeComputerUseRunEvent("s2", { type: "session_started", agentId: "child" }, control);
    expect(control.gate.snapshot().cancelledSessions).toEqual(["s2"]);
    observeComputerUseRunEvent("s2", { type: "session_started" }, control);
    expect(control.gate.snapshot().cancelledSessions).toEqual([]);
  });

  test("a Stop with no worker frame (external runtime) cancels the Session at the gate", () => {
    const control = { gate: new InputGate(), bus: new ComputerActivityBus() };
    setComputerUseControl(control);
    try {
      notifyRunStopRequested("external-1");
      expect(control.gate.snapshot().cancelledSessions).toEqual(["external-1"]);
      // Its next run announces itself on the external event stream.
      observeComputerUseRunEvent("external-1", { type: "session_started" });
      expect(control.gate.snapshot().cancelledSessions).toEqual([]);
    } finally {
      setComputerUseControl(undefined);
    }
    // Without the execution gate there is nothing to cancel, and nothing throws.
    notifyRunStopRequested("external-1");
    expect(control.gate.snapshot().cancelledSessions).toEqual([]);
  });

  test("an interrupt-and-send cancels the Session at the gate without being a Stop", () => {
    const control = { gate: new InputGate(), bus: new ComputerActivityBus() };
    const stopped: string[] = [];
    const unsubscribe = onRunStopRequested((sessionId) => stopped.push(sessionId));
    setComputerUseControl(control);
    try {
      notifyRunInterrupted("external-2");
      // The interrupted run gets no further input...
      expect(control.gate.snapshot().cancelledSessions).toEqual(["external-2"]);
      // ...but follow-up turns and the Goal are not paused: no Stop was signalled.
      expect(stopped).toEqual([]);
      // The message that follows starts the next run, which clears the cancel.
      observeComputerUseRunEvent("external-2", { type: "session_started" });
      expect(control.gate.snapshot().cancelledSessions).toEqual([]);
    } finally {
      unsubscribe();
      setComputerUseControl(undefined);
    }
  });

  test("top-level terminal events become run outcomes; child agent events do not", () => {
    const control = { gate: new InputGate(), bus: new ComputerActivityBus() };
    const runs: string[] = [];
    control.bus.subscribe({
      onOperation: () => {},
      onRun: (run) => runs.push(`${run.sessionId}:${run.outcome}`),
    });
    const used = (sessionId: string) =>
      void control.bus.publish({
        id: `${sessionId}-op`,
        action: "click",
        phase: "start",
        capture: false,
        sessionId,
      });
    used("a");
    observeComputerUseRunEvent(
      "a",
      { type: "turn_complete", reason: "completed", agentId: "x" },
      control,
    );
    observeComputerUseRunEvent("a", { type: "turn_complete", reason: "completed" }, control);
    used("b");
    observeComputerUseRunEvent("b", { type: "turn_complete", reason: "aborted_tools" }, control);
    used("c");
    observeComputerUseRunEvent("c", { type: "error" }, control);
    used("d");
    observeComputerUseRunEvent("d", { type: "turn_complete", reason: "model_error" }, control);
    expect(runs).toEqual(["a:completed", "b:cancelled", "c:failed", "d:failed"]);
  });
});
