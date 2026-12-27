import { describe, expect, test } from "bun:test";
import { InputGate, UserActivityMonitor } from "./input-gate.js";
import {
  gateDecision,
  gateFullyOpen,
  inputLane,
  inputTarget,
  parseInputGateState,
  refusalResponse,
} from "./input-gate-policy.js";

const call = (name: string, args: Record<string, unknown> = {}, sessionIds: string[] = []) => ({
  name,
  args,
  sessionIds,
});

describe("input gate policy", () => {
  test("only a user's stop tells the model to give up; other refusals say how to go on", () => {
    const text = (reason: any) =>
      (refusalResponse(1, { allow: false, lane: "background", reason }) as any).result.content[0]
        .text as string;
    for (const reason of [
      "target-unresolved",
      "app-unidentified",
      "app-busy",
      "protected-app-denied",
      "protected-app-timed-out",
      "protected-app-unanswered",
      "host-unavailable",
    ]) {
      expect(text(reason)).toContain(`computer_input_refused (${reason})`);
      expect(text(reason)).not.toMatch(/Stop and|undefined/);
    }
    expect(text("target-unresolved")).toContain("pid");
    expect(text("target-unresolved")).toContain('scope:"desktop"');
  });

  test("classifies reads, background input and foreground input; unknown fails closed", () => {
    expect(inputLane("get_window_state", {})).toBe("read");
    expect(inputLane("type_text", {})).toBe("background");
    expect(inputLane("set_value", {})).toBe("background");
    expect(inputLane("click", { delivery_mode: "foreground" })).toBe("foreground");
    expect(inputLane("click", { scope: "desktop" })).toBe("foreground");
    expect(inputLane("move_cursor", { target: { kind: "desktop" } })).toBe("foreground");
    expect(inputLane("launch_app", {})).toBe("background");
    expect(inputLane("bring_to_front", {})).toBe("foreground");
    expect(inputLane("run_script", {})).toBe("foreground");
    expect(inputLane("page", {})).toBe("foreground");
  });

  test("a run_steps batch takes the strictest lane of its steps; unreadable batches fail closed", () => {
    const background = {
      steps: [
        { tool: "click", args: { element_token: "s00000001:3" } },
        { tool: "type_text", text: "hello" },
        { set_value: { role: "textfield", name: "Email", value: "a@b.c" } },
        { expect: [{ text: "Thanks" }] },
      ],
      observe: {},
    };
    expect(inputLane("run_steps", background)).toBe("background");
    expect(inputLane("run_steps", { steps: [{ wait_for: { text: "Ready" } }] })).toBe("read");
    // Any foreground step, a batch-level foreground default or the foreground
    // retry makes the whole batch foreground.
    expect(
      inputLane("run_steps", {
        steps: [{ click: { x: 1, y: 2 } }, { click: { x: 3, y: 4, delivery_mode: "foreground" } }],
      }),
    ).toBe("foreground");
    expect(inputLane("run_steps", { ...background, delivery_mode: "foreground" })).toBe(
      "foreground",
    );
    expect(inputLane("run_steps", { ...background, foreground_fallback: true })).toBe("foreground");
    expect(inputLane("run_steps", { steps: [{ click: { scope: "desktop" } }] })).toBe("foreground");
    expect(inputLane("run_steps", { steps: [{ tool: "bring_to_front", args: {} }] })).toBe(
      "foreground",
    );
    expect(inputLane("run_steps", { steps: [{ tool: "run_steps", args: { steps: [] } }] })).toBe(
      "foreground",
    );
    // Unreadable shapes fail closed.
    expect(inputLane("run_steps", {})).toBe("foreground");
    expect(inputLane("run_steps", { steps: ["click"] })).toBe("foreground");
    expect(inputLane("run_steps", { steps: [{ click: {}, scroll: {} }] })).toBe("foreground");
    expect(
      inputLane("run_steps", { steps: Array.from({ length: 65 }, () => ({ click: {} })) }),
    ).toBe("foreground");
  });

  test("a background batch passes while the user is active; a foreground one is refused", () => {
    const active = { version: 1, userActive: true, cancelledSessions: [] };
    expect(
      gateDecision(
        active,
        call("run_steps", { steps: [{ click: { element_token: "s00000001:1" } }] }),
      ),
    ).toEqual({ allow: true, lane: "background" });
    expect(
      gateDecision(
        active,
        call("run_steps", { steps: [{ click: {} }], foreground_fallback: true }),
      ),
    ).toMatchObject({ allow: false, reason: "user-active" });
  });

  test("the driver's browser route is withheld whatever the gate state", () => {
    const open = { version: 1, userActive: false, cancelledSessions: [] };
    for (const name of ["browser_navigate", "browser_prepare", "browser_future", "page"])
      expect(gateDecision(open, call(name))).toMatchObject({
        allow: false,
        reason: "tool-withheld",
      });
    // Not even a read: get_browser_state inspects authenticated tabs.
    expect(gateDecision(open, call("get_browser_state"))).toMatchObject({
      reason: "tool-withheld",
    });
    expect(gateDecision(undefined, call("browser_click"))).toMatchObject({
      reason: "tool-withheld",
    });
    expect(gateDecision(open, call("get_window_state"))).toEqual({ allow: true, lane: "read" });
  });

  test("driver administration, cursor look, recording, scripts and kill_app are not offered", () => {
    const open = { version: 1, userActive: false, cancelledSessions: [] };
    for (const name of [
      "run_script",
      "kill_app",
      "agent_display",
      "set_agent_cursor_motion",
      "get_agent_cursor_state",
      "start_recording",
      "set_config",
      "get_session",
      "install_ffmpeg",
    ])
      expect(gateDecision(open, call(name))).toMatchObject({
        allow: false,
        reason: "tool-not-offered",
      });
    for (const name of ["run_steps", "start_session", "clipboard_read", "set_window_frame"])
      expect(gateDecision(open, call(name)).allow).toBe(true);
    // A whitelist: a tool a future driver adds stays hidden until reviewed.
    expect(gateDecision(open, call("brand_new_tool"))).toMatchObject({
      allow: false,
      reason: "tool-not-offered",
    });
    // A batch cannot carry a step the model is not offered.
    expect(
      gateDecision(open, call("run_steps", { steps: [{ click: {} }, { kill_app: { pid: 3 } }] })),
    ).toMatchObject({ allow: false, reason: "tool-not-offered" });
    expect(
      gateDecision(open, call("run_steps", { steps: [{ tool: "browser_click", args: {} }] })),
    ).toMatchObject({ allow: false, reason: "tool-withheld" });
    expect(
      refusalResponse(1, { allow: false, lane: "read", reason: "tool-not-offered" }),
    ).toMatchObject({
      result: { structuredContent: { reason: "tool-not-offered" } },
    });
  });

  test("whether the character is on stage travels in the gate state", () => {
    const gate = new InputGate();
    const versions: number[] = [];
    gate.subscribe((state) => versions.push(state.version));
    gate.setCompanion(true);
    gate.setCompanion(true);
    expect(parseInputGateState(gate.snapshot())).toMatchObject({ companion: true });
    gate.setCompanion(false);
    expect(parseInputGateState(gate.snapshot())).not.toHaveProperty("companion");
    expect(versions).toHaveLength(2);
    // It is presentation only: nothing is allowed or refused because of it.
    expect(gateFullyOpen({ ...gate.snapshot(), companion: true })).toBe(true);
  });

  test("turning off yield-to-user travels in the gate state", () => {
    const gate = new InputGate();
    const pushed: unknown[] = [];
    gate.subscribe((state) => pushed.push(state.noYield));
    gate.setYieldToUser(true);
    expect(pushed).toEqual([]);
    gate.setYieldToUser(false);
    gate.setYieldToUser(false);
    expect(pushed).toEqual([true]);
    expect(parseInputGateState(gate.snapshot())?.noYield).toBe(true);
    gate.setYieldToUser(true);
    expect(gate.snapshot().noYield).toBeUndefined();
    expect(parseInputGateState({ ...gate.snapshot(), noYield: "yes" })?.noYield).toBeUndefined();
  });

  test("inputTarget names the window an input call acts in", () => {
    expect(inputTarget("click", { pid: 3, window_id: 9, x: 1, y: 1 })).toEqual({
      pid: 3,
      windowId: 9,
    });
    expect(inputTarget("press_key", { pid: 3, key: "a" })).toEqual({ pid: 3 });
    expect(inputTarget("click", { target: { kind: "window", pid: 4, window_id: 5 } })).toEqual({
      pid: 4,
      windowId: 5,
    });
    expect(inputTarget("get_window_state", { pid: 3, window_id: 9 })).toBeUndefined();
    expect(inputTarget("click", { pid: 3, scope: "desktop" })).toBeUndefined();
    expect(inputTarget("click", { x: 1, y: 1 })).toBeUndefined();
    // A batch acts where its steps do; steps in two apps have no one target.
    expect(
      inputTarget("run_steps", {
        pid: 3,
        window_id: 9,
        steps: [{ click: { element_token: "s1:1" } }, { type_text: { text: "x" } }],
      }),
    ).toEqual({ pid: 3, windowId: 9 });
    expect(
      inputTarget("run_steps", {
        steps: [{ click: { pid: 3, x: 1, y: 1 } }, { click: { pid: 4, x: 1, y: 1 } }],
      }),
    ).toBeUndefined();
  });

  test("decisions: reads always pass; cancel and stop refuse every input lane", () => {
    const open = { version: 1, userActive: false, cancelledSessions: [] };
    expect(gateDecision(undefined, call("list_apps"))).toEqual({ allow: true, lane: "read" });
    expect(gateDecision(undefined, call("click"))).toMatchObject({ reason: "host-unavailable" });
    expect(gateDecision(open, call("click"))).toEqual({ allow: true, lane: "background" });
    expect(
      gateDecision({ ...open, cancelledSessions: ["root"] }, call("click", {}, ["child", "root"])),
    ).toMatchObject({ allow: false, reason: "session-cancelled" });
    expect(gateDecision({ ...open, holdAll: "user-stop" }, call("set_value"))).toMatchObject({
      reason: "user-stop",
    });
    expect(gateDecision({ ...open, holdForeground: "chat-open" }, call("type_text"))).toMatchObject(
      { allow: true },
    );
    expect(
      gateDecision({ ...open, holdForeground: "chat-open" }, call("bring_to_front")),
    ).toMatchObject({ allow: false, reason: "chat-open" });
    expect(
      gateDecision({ ...open, userActive: true }, call("click", { delivery_mode: "foreground" })),
    ).toMatchObject({ allow: false, reason: "user-active" });
    expect(gateFullyOpen(open)).toBe(true);
    expect(gateFullyOpen({ ...open, userActive: true })).toBe(false);
    expect(gateFullyOpen(undefined)).toBe(false);
  });

  test("parsing rejects unknown hold reasons and malformed Session ids", () => {
    expect(parseInputGateState({ version: 1, userActive: false, cancelledSessions: [] })).toEqual({
      version: 1,
      userActive: false,
      cancelledSessions: [],
    });
    expect(
      parseInputGateState({ version: 1, userActive: false, cancelledSessions: [], holdAll: "x" }),
    ).toBeUndefined();
    expect(
      parseInputGateState({
        version: 2,
        userActive: true,
        cancelledSessions: ["ok-1", "bad id", 3],
      })?.cancelledSessions,
    ).toEqual(["ok-1"]);
  });
});

describe("InputGate", () => {
  test("stop, chat hold, resume and Session cancels publish versioned snapshots", () => {
    const gate = new InputGate();
    const seen: number[] = [];
    gate.subscribe((state) => seen.push(state.version));
    gate.stopAll();
    gate.stopAll();
    expect(gate.status()).toEqual({ stopped: true, foregroundHeld: false, userActive: false });
    gate.holdForegroundForChat();
    gate.resume();
    expect(gate.snapshot()).toEqual({ version: 3, userActive: false, cancelledSessions: [] });
    gate.cancelSession("s1");
    gate.cancelSession("s1");
    expect(gate.snapshot().cancelledSessions).toEqual(["s1"]);
    gate.clearSession("s1");
    expect(gate.snapshot().cancelledSessions).toEqual([]);
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  test("the cancelled-Session list stays bounded", () => {
    const gate = new InputGate();
    for (let i = 0; i < 80; i++) gate.cancelSession(`s${i}`);
    const cancelled = gate.snapshot().cancelledSessions;
    expect(cancelled).toHaveLength(64);
    expect(cancelled[0]).toBe("s16");
  });

  test("resuming does not clear a Session the user cancelled", () => {
    const gate = new InputGate();
    gate.cancelSession("s1");
    gate.stopAll();
    gate.resume();
    expect(gate.snapshot().cancelledSessions).toEqual(["s1"]);
  });
});

describe("UserActivityMonitor", () => {
  test("recent human input marks the user active; our own foreground input does not", () => {
    const gate = new InputGate();
    let idle = 30;
    let now = 1_000;
    const monitor = new UserActivityMonitor({ gate, idleSeconds: () => idle, now: () => now });
    monitor.sample();
    expect(gate.status().userActive).toBe(false);
    idle = 0;
    monitor.sample();
    expect(gate.status().userActive).toBe(true);
    idle = 5;
    monitor.sample();
    expect(gate.status().userActive).toBe(false);

    // Our foreground click resets the system idle clock; keep the prior verdict.
    monitor.observe({ id: "a", phase: "start", lane: "foreground" });
    idle = 0;
    monitor.sample();
    expect(gate.status().userActive).toBe(false);
    monitor.observe({ id: "a", phase: "end" });
    now += 1_000;
    monitor.sample();
    expect(gate.status().userActive).toBe(false);
    // After the grace period a fresh reset is the human again.
    now += 2_000;
    monitor.sample();
    expect(gate.status().userActive).toBe(true);

    // Background input never suppresses detection.
    idle = 9;
    monitor.sample();
    monitor.observe({ id: "b", phase: "start", lane: "background" });
    idle = 0;
    monitor.sample();
    expect(gate.status().userActive).toBe(true);
  });

  test("an idle-time failure keeps the current verdict, and stop clears it", () => {
    const gate = new InputGate();
    gate.setUserActive(true);
    const monitor = new UserActivityMonitor({
      gate,
      idleSeconds: () => {
        throw new Error("unavailable");
      },
    });
    monitor.sample();
    expect(gate.status().userActive).toBe(true);
    monitor.stop();
    expect(gate.status().userActive).toBe(false);
  });
});
