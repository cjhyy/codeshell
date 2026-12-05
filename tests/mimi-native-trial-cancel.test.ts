import { afterAll, describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";

// Restore module exports so this focused fixture cannot replace process or
// native-host dependencies for another test loaded in the same Bun shard.
const originalProcess = { ...(await import("node:child_process")) };
const originalDriver = {
  ...(await import("../packages/desktop/src/main/computer-use/cua-driver-host.js")),
};
const desktopRequire = createRequire(new URL("../packages/desktop/package.json", import.meta.url));
const originalElectron = { ...(await import(desktopRequire.resolve("electron"))) };
afterAll(() => {
  mock.module("node:child_process", () => originalProcess);
  mock.module("../packages/desktop/src/main/computer-use/cua-driver-host.js", () => originalDriver);
  mock.module("electron", () => originalElectron);
});

const processes: FakeChild[] = [];
const calls: string[] = [];
const bounds = { x: 300, y: 130, width: 1240, height: 820 };
let toolReply: ((name: string, args: Record<string, unknown>) => unknown) | undefined;
let actorState: (() => unknown) | undefined;
let domValues: (() => string[]) | undefined;
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signals: string[] = [];
  constructor(readonly command: string) {
    super();
    processes.push(this);
    if (command === "fixture-mcp")
      this.stdin.on("data", (data) => {
        const message = JSON.parse(data.toString());
        if (message.method === "initialize")
          queueMicrotask(() => {
            this.stdout.write(JSON.stringify({ id: message.id, result: {} }) + "\n");
          });
        if (message.method === "tools/call") {
          const { name, arguments: args } = message.params;
          calls.push(name);
          // Cancellation tests leave the request pending.
          if (toolReply) {
            const result = toolReply(name, args);
            queueMicrotask(() =>
              this.stdout.write(JSON.stringify({ id: message.id, result }) + "\n"),
            );
          }
        }
      });
  }
  kill(signal: string) {
    this.signals.push(signal);
    this.exitCode = 1;
    queueMicrotask(() => this.emit("close"));
    return true;
  }
}
mock.module("node:child_process", () => ({ spawn: (command: string) => new FakeChild(command) }));
mock.module("../packages/desktop/src/main/computer-use/cua-driver-host.js", () => ({
  CuaDriverHost: class {
    constructor(readonly options: any) {}
    async start() {
      this.options.spawn("fixture-daemon", [], {});
    }
    mcpDeclaration() {
      return { command: "fixture-mcp", args: [], env: {} };
    }
    async stop() {}
  },
}));
mock.module("electron", () => ({
  screen: {
    getAllDisplays: () => [{ id: 3, workArea: { x: 0, y: 0, width: 1600, height: 1000 } }],
  },
  BrowserWindow: class extends EventEmitter {
    static getAllWindows() {
      return actorState
        ? [
            {
              webContents: {
                getURL: () => "file:///mimi-companion.html",
                executeJavaScript: (script: string) =>
                  script.includes("getState") ? actorState?.() : undefined,
              },
            },
          ]
        : [];
    }
    webContents = { setWindowOpenHandler() {}, executeJavaScript: () => domValues?.() };
    destroyed = false;
    async loadURL() {}
    show() {}
    showInactive() {}
    getBounds() {
      return bounds;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  },
}));
const { createMimiNativeTrial } = await import("../packages/desktop/scripts/mimi-native-trial.js");
function fixture(requestTimeoutMs = 1_000) {
  processes.length = 0;
  calls.length = 0;
  toolReply = actorState = domValues = undefined;
  return createMimiNativeTrial({
    companion: { update: async () => {} } as any,
    mcpProxy: {} as any,
    bundle: { helperPath: "fixture-helper", driverPath: "fixture-driver" },
    displayId: 3,
    status() {},
    requestTimeoutMs,
  });
}
async function waitForRequest() {
  const until = Date.now() + 500;
  while (!calls.length && Date.now() < until) await Bun.sleep(1);
  expect(calls).toEqual(["list_windows"]);
}
describe("native trial cancellation without a desktop or native driver", () => {
  test("stopping a pending request kills its owned daemon and prevents later input or restart", async () => {
    const trial = fixture();
    const result = trial.run().catch((error) => error);
    await waitForRequest();
    await trial.cancel();
    expect((await result).message).toContain("已停止");
    expect(processes.find((p) => p.command === "fixture-daemon")?.signals).toContain("SIGKILL");
    expect(processes.find((p) => p.command === "fixture-mcp")?.signals).toContain("SIGTERM");
    await expect(trial.run()).rejects.toThrow("已停止");
    expect(calls).toEqual(["list_windows"]);
  });
  test("a tool timeout stops the input process instead of only rejecting a promise", async () => {
    const trial = fixture(20);
    const result = trial.run().catch((error) => error);
    await waitForRequest();
    expect((await result).message).toContain("超时");
    expect(processes.find((p) => p.command === "fixture-daemon")?.signals).toContain("SIGKILL");
    await expect(trial.run()).rejects.toThrow("已停止");
    expect(calls).toEqual(["list_windows"]);
  });
});

describe("stock native trial field verification", () => {
  test.each(["aligned", "misaligned", "obscured"] as const)(
    "checks the observed field and actor with the cursor overlay disabled: %s",
    async (outcome) => {
      const trial = fixture();
      const fields = [
        {
          label: "Text input",
          role: "AXTextField",
          element_token: "s12345678:1",
          value: "",
          frame: { x: -1040, y: 20, w: 120, h: 20 },
        },
        {
          label: "Textarea",
          role: "AXTextArea",
          element_token: "s12345678:2",
          value: "",
          frame: { x: -970, y: 120, w: 100, h: 90 },
        },
      ];
      let active = fields[0];
      toolReply = (name, args) => {
        if (name === "list_windows")
          return { structuredContent: { windows: [{ pid: process.pid, window_id: 4, bounds }] } };
        if (
          name === "get_window_state" &&
          args.tree_format === "elements" &&
          args.include_screenshot === false
        )
          return { structuredContent: { elements: fields } };
        const selected = fields.find((field) => field.element_token === args.element_token);
        if (selected && name === "click") return {};
        if (selected && name === "set_value" && typeof args.value === "string") {
          active = selected;
          selected.value = args.value;
          return {};
        }
        return {
          isError: true,
          content: [{ type: "text", text: "unexpected native call: " + name }],
        };
      };
      actorState = () => ({
        activity: { action: "type", valueWrite: true },
        windowOrigin: { x: -1200, y: 0 },
        target: {
          x: active.frame.x + 1200 + active.frame.w / 2 + (outcome === "misaligned" ? 2 : 0),
          y: active.frame.y + active.frame.h / 2,
        },
        position:
          outcome === "obscured" ? { x: active.frame.x + 1200, y: active.frame.y } : { x: 0, y: 0 },
        avoidInput: true,
        size: 100,
      });
      domValues = () => fields.map((field) => field.value);
      try {
        if (outcome === "aligned") {
          await trial.run();
          expect(calls.filter((name) => name === "set_value")).toHaveLength(2);
        } else {
          await expect(trial.run()).rejects.toThrow(outcome === "misaligned" ? "未对齐" : "未避开");
          expect(calls.filter((name) => name === "set_value")).toHaveLength(1);
        }
      } finally {
        await trial.close();
      }
    },
  );
});
