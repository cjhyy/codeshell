/** Executed only in a dedicated child process by mimi-companion-host.test.ts. */
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

const app = Object.assign(new EventEmitter(), { getAppMetrics: () => [] as { pid: number }[] });
let cursor = { x: 500, y: 500 };
const screen = Object.assign(new EventEmitter(), {
  getCursorScreenPoint: () => cursor,
  getDisplayNearestPoint: () => display,
  getAllDisplays: () => [display],
});
const display = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1050 },
};
const powerMonitor = new EventEmitter();
const workspaceObservers = new Map<number, () => void>();
const systemPreferences = {
  subscribeWorkspaceNotification(_name: string, listener: () => void) {
    workspaceObservers.set(workspaceObservers.size + 1, listener);
    return workspaceObservers.size;
  },
  unsubscribeWorkspaceNotification: (id: number) => workspaceObservers.delete(id),
};
const handlers = new Map<string, (...args: any[]) => any>();
const ipcMain = Object.assign(new EventEmitter(), {
  handle(channel: string, handler: (...args: any[]) => any) {
    assert(!handlers.has(channel), `duplicate handler: ${channel}`);
    handlers.set(channel, handler);
  },
  removeHandler(channel: string) {
    handlers.delete(channel);
  },
});

class FakeContents extends EventEmitter {
  mainFrame = {};
  messages: Array<{ channel: string; value: any }> = [];
  constructor(readonly owner?: FakeWindow) {
    super();
  }
  isDestroyed() {
    return this.owner?.destroyed ?? false;
  }
  send(channel: string, value: any) {
    this.messages.push({ channel, value });
  }
  getZoomFactor() {
    return 1;
  }
  setWindowOpenHandler() {}
  reloads = 0;
  reload() {
    this.reloads++;
  }
  executeJavaScript = async (_code: string): Promise<unknown> => "visible";
}

const windows: FakeWindow[] = [];
let focusedWindow: FakeWindow | undefined;
let bubbleWindow: FakeWindow | undefined;
class FakeWindow extends EventEmitter {
  static getFocusedWindow() {
    return focusedWindow;
  }
  destroyed = false;
  visible = false;
  shows = 0;
  bounds = { ...display.bounds };
  webContents = new FakeContents(this);
  resolveLoad!: () => void;
  rejectLoad!: (failure: Error) => void;
  constructor(_options: unknown) {
    super();
    windows.push(this);
  }
  loadURL() {
    return new Promise<void>((resolve, reject) => {
      this.resolveLoad = resolve;
      this.rejectLoad = reject;
    });
  }
  loadFile() {
    return this.loadURL();
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible && !this.destroyed;
  }
  showInactive() {
    assert(!this.destroyed, "a destroyed window must never show");
    this.visible = true;
    this.shows++;
  }
  hide() {
    this.visible = false;
  }
  opacity = 1;
  setOpacity(value: number) {
    this.opacity = value;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
  getContentBounds() {
    return { ...this.bounds };
  }
  setBounds(value: typeof display.bounds) {
    this.bounds = { ...value };
  }
  ignoredMouseEvents: Array<{ ignore: boolean; options?: { forward: boolean } }> = [];
  setIgnoreMouseEvents(ignore: boolean, options?: { forward: boolean }) {
    this.ignoredMouseEvents.push({ ignore, ...(options ? { options } : {}) });
  }
  setFocusable() {}
  topmost = false;
  isAlwaysOnTop() {
    return this.topmost;
  }
  raises = 0;
  setAlwaysOnTop(flag: boolean) {
    this.topmost = flag;
  }
  moveTop() {
    this.raises++;
  }
  workspaces: unknown[] = [];
  setVisibleOnAllWorkspaces(...args: unknown[]) {
    this.workspaces.push(args);
  }
  setHiddenInMissionControl() {}
}

const isolated = {
  setPermissionRequestHandler() {},
  webRequest: { onHeadersReceived() {} },
  protocol: {
    isProtocolHandled: async () => true,
    handle() {},
  },
};
mock.module("electron", () => ({
  app,
  BrowserWindow: FakeWindow,
  ipcMain,
  powerMonitor,
  screen,
  session: { fromPartition: () => isolated },
  systemPreferences,
}));

// The window under the character's feet; set per scenario.
let windowUnderFeet: { pid: number; app: string } | undefined;
mock.module("./window-at-point", () => ({
  windowAtPoint: async () =>
    windowUnderFeet && { ...windowUnderFeet, frame: { x: 0, y: 0, width: 800, height: 600 } },
}));

// Electron and the window query are mocked: choreography, geometry and the
// capture queue are real.
const { createMimiCompanionHost } = await import("./mimi-companion-host");
const { ComputerActivityBus } = await import("./computer-activity-bus");
const bus = new ComputerActivityBus();
let busSubscriptions = 0;
const originalSubscribe = bus.subscribe.bind(bus);
bus.subscribe = (listener) => {
  busSubscriptions++;
  const unsubscribe = originalSubscribe(listener);
  return () => {
    busSubscriptions--;
    unsubscribe();
  };
};
const gateListeners = new Set<() => void>();
const gate = {
  status: () => ({ stopped: false, foregroundHeld: false }),
  subscribe(listener: () => void) {
    gateListeners.add(listener);
    return () => gateListeners.delete(listener);
  },
  companion: false,
  setCompanion(onStage: boolean) {
    this.companion = onStage;
  },
  holdForegroundForChat() {},
  releaseForegroundForChat() {},
  stopAll() {},
  resume() {},
};
const captureChanges: boolean[] = [];
type Rect = { x: number; y: number; width: number; height: number };
const chatCalls: Array<Rect | undefined> = [];
const activityCalls: Array<Rect | undefined> = [];
const moves: Rect[] = [];
const requests: unknown[] = [];
const logs: Array<{ event: string; data?: any }> = [];
const host = await createMimiCompanionHost({
  appPath: "/fixture-app",
  isMainWindow: () => false,
  isBubbleSurface: (sender) => sender === (bubbleWindow?.webContents as any),
  presence: {
    onCaptureChange(value) {
      captureChanges.push(value);
      return false;
    },
    request: (patch) => requests.push(patch),
  },
  openChat: async (_request, near) => {
    chatCalls.push(near);
  },
  openActivity: async (near) => {
    activityCalls.push(near);
  },
  onMoved: (near) => moves.push(near),
  bus,
  gate: gate as any,
  log: (event, data) => logs.push({ event, data }),
});
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const event = (win: FakeWindow) => ({
  sender: win.webContents,
  senderFrame: win.webContents.mainFrame,
});
const latestState = (win: FakeWindow) =>
  win.webContents.messages.filter((message) => message.channel === "mimiCompanion:state").at(-1)
    ?.value;
async function newWindow(index: number) {
  for (let retry = 0; retry < 30 && !windows[index]; retry++) await tick();
  assert(windows[index], "presentation should create an actual host window");
  return windows[index]!;
}
async function present() {
  const index = windows.length;
  const pending = host.present();
  const win = await newWindow(index);
  win.resolveLoad();
  ipcMain.emit("mimiCompanion:ready", event(win));
  await pending;
  assert(host.isVisible(), "ready host should present");
  return win;
}

try {
  switch (process.argv[2]) {
    case "stationary-cursor-and-bubble-focus": {
      const win = await present();
      const emit = (phase: string, data?: unknown) =>
        ipcMain.emit("mimiCompanion:interaction", event(win), phase, data);
      cursor = { x: 115, y: 115 };
      // A concave outline leaves the top right of the bounding box transparent.
      emit("regions", [[100, 100, 120, 100, 120, 110, 110, 110, 110, 120, 100, 120]]);
      assert.equal(latestState(win).humanActive, false);
      cursor = { x: 105, y: 115 };
      await new Promise((resolve) => setTimeout(resolve, 220));
      assert.equal(latestState(win).humanActive, true, "OS cursor alone must acquire the figure");
      emit("leave");
      assert.equal(
        latestState(win).humanActive,
        true,
        "a delayed renderer leave cannot revoke a current hit",
      );
      emit("begin");
      cursor = { x: 200, y: 200 };
      await new Promise((resolve) => setTimeout(resolve, 220));
      assert.equal(
        latestState(win).humanActive,
        true,
        "capture survives dragging outside the outline",
      );
      emit("end");
      await new Promise((resolve) => setTimeout(resolve, 220));
      assert.equal(latestState(win).humanActive, false);
      assert.equal(win.ignoredMouseEvents.at(-1)?.ignore, true);
      bubbleWindow = new FakeWindow({});
      focusedWindow = bubbleWindow;
      app.emit("browser-window-focus", {}, bubbleWindow);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(win.topmost, false, "native bubble focus yields before renderer chatActive");
      const raises = win.raises;
      win.emit("show");
      win.emit("blur");
      assert.equal(win.raises, raises, "publishing or showing must not overtake a focused bubble");
      focusedWindow = undefined;
      app.emit("browser-window-blur", {}, bubbleWindow);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(win.topmost, true);
      break;
    }
    case "logs-input-the-page-never-received": {
      const win = await present();
      const names = () => logs.map((entry) => entry.event);
      assert(names().includes("mimi_companion_window_created"));
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      const move = (count: number) => {
        for (let i = 0; i < count; i++) {
          now += 50;
          win.webContents.emit("input-event", {}, { type: "mouseMove" });
        }
      };
      ipcMain.emit("mimiCompanion:inputReceived", event(win));
      win.emit("hide");
      win.emit("show");
      powerMonitor.emit("resume");
      screen.emit("display-added");
      ipcMain.emit("mimiCompanion:interaction", event(win), "begin");
      ipcMain.emit("mimiCompanion:interaction", event(win), "end");
      let answer!: (visibility: string) => void;
      win.webContents.executeJavaScript = () => new Promise((resolve) => (answer = resolve));
      move(60);
      const lost = logs.filter((entry) => entry.event === "mimi_companion_input_lost");
      assert.equal(lost.length, 1);
      assert.equal(lost[0]!.data.visible, true);
      assert.deepEqual(lost[0]!.data.recent.map((entry: any) => entry.event).slice(-7), [
        "window_hidden",
        "window_shown",
        "system_resume",
        "display_added",
        "gesture_begin",
        "ignore_mouse",
        "gesture_end",
      ]);
      ipcMain.emit("mimiCompanion:inputReceived", event(new FakeWindow({})));
      assert(!names().includes("mimi_companion_input_restored"), "only her own page can answer");
      const count = windows.length;
      ipcMain.emit("mimiCompanion:inputReceived", event(win));
      assert.equal(names().at(-1), "mimi_companion_input_restored");
      answer("visible");
      await tick();
      assert.equal(logs.at(-1)!.event, "mimi_companion_input_lost_page");
      assert.equal(logs.at(-1)!.data.visibility, "visible");
      assert.equal(windows.length, count, "input that came back late keeps the window");
      assert.equal(win.destroyed, false);
      assert.equal(win.webContents.reloads, 0);
      Date.now = realNow;
      break;
    }
    case "recovers-when-input-is-lost": {
      const win = await present();
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      const loseInput = async () => {
        for (let i = 0; i < 60; i++) {
          now += 50;
          win.webContents.emit("input-event", {}, { type: "mouseMove" });
        }
        await tick();
      };
      // Switching Spaces breaks it again and again: each time a reload is enough.
      for (let i = 1; i <= 5; i++) {
        ipcMain.emit("mimiCompanion:inputReceived", event(win));
        ipcMain.emit("mimiCompanion:interaction", event(win), "begin");
        await loseInput();
        assert.equal(win.webContents.reloads, i);
        cursor = { x: 5_000, y: 5_000 };
        ipcMain.emit("mimiCompanion:interaction", event(win), "leave");
        assert.equal(latestState(win).humanActive, false, "a drag the page lost is over");
      }
      // The page loaded again and still hears nothing: do not loop.
      await loseInput();
      assert.equal(win.webContents.reloads, 5);
      assert.equal(win.destroyed, false);
      // Hiding her while the page is being asked must not bring her back.
      ipcMain.emit("mimiCompanion:inputReceived", event(win));
      let answer!: (visibility: string) => void;
      win.webContents.executeJavaScript = () => new Promise((resolve) => (answer = resolve));
      await loseInput();
      host.withdraw();
      answer("visible");
      await tick();
      assert.equal(win.webContents.reloads, 5);
      assert.equal(host.isVisible(), false);
      Date.now = realNow;
      break;
    }
    case "withdraw-and-late-ready": {
      const first = host.present();
      const old = await newWindow(0);
      host.withdraw();
      old.resolveLoad();
      ipcMain.emit("mimiCompanion:ready", event(old));
      await first;
      assert.equal(old.shows, 0);
      assert.equal(host.isVisible(), false);

      const second = host.present();
      const current = await newWindow(1);
      current.resolveLoad();
      ipcMain.emit("mimiCompanion:ready", event(old));
      ipcMain.emit("mimiCompanion:ready", {
        sender: current.webContents,
        senderFrame: {},
      });
      ipcMain.emit("mimiCompanion:ready", {
        sender: new FakeContents(),
        senderFrame: current.webContents.mainFrame,
      });
      await tick();
      assert.equal(current.shows, 0, "only the current window's main frame can signal ready");
      const readState = handlers.get("mimiCompanion:state")!;
      assert.throws(() => readState({ ...event(current), senderFrame: {} }), /Invalid/);
      assert.throws(() => readState(event(old)), /Invalid/);
      ipcMain.emit("mimiCompanion:ready", event(current));
      await second;
      assert.equal(host.isVisible(), true);
      assert.equal(readState(event(current)).visible, true);
      assert.equal(gate.companion, true, "someone is there to perform a batch step by step");
      host.withdraw();
      assert.equal(gate.companion, false, "nobody on stage: a batch needs no pauses");
      ipcMain.emit("mimiCompanion:ready", event(current));
      assert.equal(current.visible, false, "late ready cannot resurrect withdrawn Mimi");
      assert.equal(gate.companion, false);
      break;
    }
    case "concurrent-load-failure": {
      const first = host.present();
      const win = await newWindow(0);
      const second = host.present();
      const results = Promise.allSettled([first, second]);
      win.rejectLoad(new Error("fixture failed to load"));
      const failures = await results;
      assert.deepEqual(
        failures.map((result) => result.status),
        ["rejected", "rejected"],
      );
      for (const failure of failures) {
        assert(failure.status === "rejected");
        assert.match(String(failure.reason), /未能加载/);
      }
      assert.equal(host.isVisible(), false);
      assert.equal(win.shows, 0);
      assert(win.destroyed);
      break;
    }
    case "covered-cue-releases-input": {
      const win = await present();
      const op = {
        id: "covered-input",
        phase: "start",
        action: "type",
        capture: false,
        pid: 3,
        windowId: 4,
        targetSource: "element",
        target: { x: 380, y: 300 },
        avoidRect: { x: 300, y: 280, width: 160, height: 40 },
        element: "text",
      } as const;
      const receipt = bus.publish(op);
      await tick();
      assert.equal(latestState(win).activity.id, op.id);
      bus.publishNotice({ kind: "window", pid: 3, windowId: 4, visibility: "hidden" });
      assert.equal(latestState(win).work.visibility, "hidden");
      assert.equal(await Promise.race([receipt, tick().then(() => "still waiting")]), undefined);
      bus.publishNotice({
        kind: "window",
        pid: 3,
        windowId: 4,
        visibility: "visible",
        frame: { x: 100, y: 100, width: 800, height: 600 },
      });
      const next = bus.publish({ ...op, id: "visible-input" });
      await tick();
      // A late frame from the covered operation cannot release the new cue.
      ipcMain.emit("mimiCompanion:targetPainted", event(win), op.id);
      assert.equal(await Promise.race([next, tick().then(() => "still waiting")]), "still waiting");
      ipcMain.emit("mimiCompanion:targetPainted", event(win), "visible-input");
      assert.equal(await Promise.race([next, tick().then(() => "still waiting")]), undefined);
      break;
    }
    case "batch-walks-every-step": {
      const win = await present();
      const button = (index: number, x: number) => ({
        index,
        action: "click" as const,
        element: "button" as const,
        target: { x: x + 40, y: 410 },
        targetSource: "element" as const,
        avoidRect: { x, y: 400, width: 80, height: 20 },
        ms: 230,
      });
      const steps = [button(0, 600), button(1, 900), button(2, 1200)];
      const { index: _index, ms: _ms, ...first } = steps[0]!;
      const receipt = bus.publish({
        id: "batch",
        phase: "start",
        capture: false,
        pid: 3,
        windowId: 4,
        window: { x: 100, y: 100, width: 1700, height: 800 },
        batch: { total: 3 },
        steps,
        ...first,
      });
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      await wait(400);
      // The input still waits for her at the first control, and so does she.
      const start = latestState(win);
      assert.equal(start.activity.id, "batch");
      assert.deepEqual(start.next, { x: 940, y: 410 }, "she knows where the batch goes next");
      ipcMain.emit("mimiCompanion:targetPainted", event(win), "batch");
      await receipt;
      await wait(900);
      const last = latestState(win);
      assert.equal(last.activity.id, "batch#2");
      assert.equal(last.next, undefined);
      assert.equal(last.position.x - start.position.x, 600, "she stands at the last control");
      assert.deepEqual(
        [
          ...new Set(
            win.webContents.messages
              .map((message) => message.value?.activity?.id)
              .filter((id) => id?.startsWith("batch")),
          ),
        ],
        ["batch", "batch#1", "batch#2"],
      );
      await bus.publish({ id: "look", phase: "start", action: "observe", capture: false } as any);
      await tick();
      assert.equal(latestState(win).glance, "look", "a read shows, without a gesture of its own");
      assert.equal(latestState(win).activity.id, "batch#2");
      break;
    }
    case "display-changes-move-the-window": {
      const win = await present();
      const emitters = [
        [screen, "display-added"],
        [screen, "display-removed"],
        [screen, "display-metrics-changed"],
        [powerMonitor, "resume"],
      ] as const;
      for (const [index, [emitter, name]] of emitters.entries()) {
        const x = 380 * (index + 1);
        display.bounds = { ...display.bounds, x };
        display.workArea = { ...display.workArea, x };
        emitter.emit(name);
        assert.equal(win.bounds.x, x, `${name} should put the window on her display`);
        assert.equal(latestState(win).windowOrigin.x, x);
      }
      break;
    }
    case "window-moved-without-an-event": {
      const win = await present();
      ipcMain.emit("mimiCompanion:interaction", event(win), "begin");
      ipcMain.emit("mimiCompanion:move", event(win), { x: 600, y: 300 });
      ipcMain.emit("mimiCompanion:interaction", event(win), "end");
      ipcMain.emit("mimiCompanion:interaction", event(win), "leave");
      ipcMain.emit("mimiCompanion:interaction", event(win), "regions", [
        [600, 300, 740, 300, 740, 500, 600, 500],
      ]);
      assert.deepEqual(latestState(win).position, { x: 600, y: 300 });
      win.bounds = { ...win.bounds, x: 380 };
      const sent = win.webContents.messages.length;
      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.deepEqual(latestState(win).windowOrigin, { x: 380, y: 0 });
      assert.deepEqual(latestState(win).position, { x: 220, y: 300 }, "she stays where she was");
      assert.equal(win.webContents.messages.length, sent + 1, "one move is one update");
      break;
    }
    case "display-round-leaves-two-lines": {
      const win = await present();
      const outline = [[100, 100, 200, 100, 200, 200, 100, 200]];
      const emit = (phase: string, data?: unknown) =>
        ipcMain.emit("mimiCompanion:interaction", event(win), phase, data);
      emit("regions", outline);
      for (let i = 0; i < 20; i++) screen.emit(i % 2 ? "display-added" : "display-removed");
      emit("regions", outline);
      emit("regions", [[0, 0]]);
      cursor = { x: 150, y: 150 };
      await new Promise((resolve) => setTimeout(resolve, 200));
      emit("hover");
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      const logged = logs.filter(({ event }) => event.startsWith("mimi_pointer_"));
      const [first, second, ...rest] = logged;
      assert.equal(rest.length, 0, "a storm of events is one round");
      assert.equal(first!.event, "mimi_pointer_first_hover");
      assert.equal(first!.data!.mainHit, true);
      assert.equal(first!.data!.pageHover, true);
      assert.equal(first!.data!.passthrough, false);
      assert.equal(second!.event, "mimi_pointer_layout");
      assert.deepEqual(second!.data!.reasons, { "display-removed": 10, "display-added": 10 });
      assert.equal(second!.data!.layout, 1);
      assert.equal(second!.data!.reports, 1);
      assert.equal(second!.data!.rejected, 1);
      assert.equal(typeof second!.data!.firstReportMs, "number");
      assert(!JSON.stringify(logged).includes("150"), "never where the cursor is");
      break;
    }
    case "close-cleans-listeners": {
      const win = await present();
      await host.startPreview();
      assert.equal(busSubscriptions, 1);
      assert.equal(gateListeners.size, 1);
      assert.equal(handlers.size, 5);
      assert.equal(ipcMain.eventNames().length, 10);
      assert.equal(ipcMain.listenerCount("mimiCompanion:targetPainted"), 1);
      assert.equal(screen.listenerCount("display-removed"), 2);
      assert.equal(app.listenerCount("browser-window-focus"), 1);
      assert.equal(gate.companion, true);
      await host.close();
      assert.equal(gate.companion, false);
      assert(win.destroyed);
      assert.equal(busSubscriptions, 0);
      assert.equal(gateListeners.size, 0);
      assert.equal(handlers.size, 0);
      assert.deepEqual(ipcMain.eventNames(), []);
      assert.deepEqual(screen.eventNames(), []);
      assert.deepEqual(powerMonitor.eventNames(), []);
      assert.equal(workspaceObservers.size, 0);
      assert.deepEqual(app.eventNames(), []);
      ipcMain.emit("mimiCompanion:ready", event(win));
      screen.emit("display-removed");
      await bus.publish({ id: "after-close", phase: "start", action: "click" } as any);
      assert.equal(host.isVisible(), false);
      break;
    }
    case "chat-and-badge-beside-character": {
      const win = await present();
      const originalShows = win.shows;
      const originalRaises = win.raises;
      const drawn = latestState(win);
      const origin = drawn.windowOrigin ?? { x: 0, y: 0 };
      // Clicking her hands the chat where she stands, so it opens beside her.
      await handlers.get("mimiCompanion:chat")!(event(win));
      assert.deepEqual(chatCalls.at(-1), {
        x: Math.round(origin.x + drawn.position.x),
        y: Math.round(origin.y + drawn.position.y),
        width: Math.round(drawn.size * 0.7),
        height: Math.round(drawn.size),
      });
      host.setAttention({ running: 1, needsAction: 2, unread: -3 } as any);
      assert.deepEqual(latestState(win).attention, { running: 1, needsAction: 2, unread: 0 });
      await handlers.get("mimiCompanion:activity")!(event(win));
      assert.equal(activityCalls.at(-1)?.width, Math.round(latestState(win).size * 0.7));
      await assert.rejects(
        async () =>
          handlers.get("mimiCompanion:activity")!({ sender: new FakeContents(), senderFrame: {} }),
        /Invalid/,
      );
      assert.equal(activityCalls.length, 1, "only her own overlay opens the work list");
      host.setAttention({ running: 0, needsAction: 0, unread: 0 });
      assert.equal(latestState(win).attention, undefined, "nothing to show hides the badge");
      assert.equal(win.shows, originalShows, "badge updates must not re-show a visible panel");
      assert.equal(win.raises, originalRaises, "badge updates must not reorder native windows");
      break;
    }
    case "menu-resize-and-dock-reach-presence": {
      const win = await present();
      assert.equal(latestState(win).chosenSize, latestState(win).size);
      ipcMain.emit("mimiCompanion:resize", event(win), 320);
      ipcMain.emit("mimiCompanion:resize", event(win), 9_999);
      ipcMain.emit("mimiCompanion:resize", event(win), "big");
      ipcMain.emit("mimiCompanion:resize", { sender: new FakeContents(), senderFrame: {} }, 160);
      ipcMain.emit("mimiCompanion:presence", event(win), "dock");
      ipcMain.emit("mimiCompanion:presence", event(win), "close");
      assert.deepEqual(requests, [
        { size: 320 },
        { size: 480 },
        { mode: "docked" },
        { visible: false },
      ]);
      break;
    }
    case "handoff-only-across-apps": {
      const win = await present();
      const drag = async (point: { x: number; y: number }, dropOn: typeof windowUnderFeet) => {
        ipcMain.emit("mimiCompanion:interaction", event(win), "begin");
        await tick();
        windowUnderFeet = dropOn;
        ipcMain.emit("mimiCompanion:move", event(win), point);
        ipcMain.emit("mimiCompanion:interaction", event(win), "end");
        for (let i = 0; i < 5; i++) await tick();
      };
      windowUnderFeet = { pid: 500, app: "Notes" };
      await drag({ x: 300, y: 300 }, { pid: 500, app: "Notes" });
      assert.equal(latestState(win).handoff, undefined, "moving within one app offers nothing");
      // An open chat follows her: every drag step reports where she now stands.
      assert.deepEqual(moves.at(-1), {
        x: 300,
        y: 300,
        width: Math.round(latestState(win).size * 0.7),
        height: Math.round(latestState(win).size),
      });
      await drag({ x: 600, y: 300 }, { pid: 600, app: "Safari" });
      assert.deepEqual(
        latestState(win).handoff,
        { app: "Safari" },
        "dropping on another app offers it",
      );
      break;
    }
    case "drag-releases-native-mouse": {
      const win = await present();
      const clickThrough = { ignore: true, options: { forward: true } };
      assert.deepEqual(win.ignoredMouseEvents.at(-1), clickThrough);

      ipcMain.emit("mimiCompanion:interaction", event(win), "hover");
      assert.deepEqual(win.ignoredMouseEvents.at(-1), { ignore: false });
      ipcMain.emit("mimiCompanion:interaction", event(win), "begin");
      ipcMain.emit("mimiCompanion:move", event(win), { x: 300, y: 300 });
      // Leaving the body while captured must not drop an active drag.
      ipcMain.emit("mimiCompanion:interaction", event(win), "leave");
      assert.equal(latestState(win).humanActive, true);
      assert.deepEqual(win.ignoredMouseEvents.at(-1), { ignore: false });
      ipcMain.emit("mimiCompanion:move", event(win), { x: 400, y: 350 });
      assert.deepEqual(latestState(win).position, { x: 400, y: 350 });

      ipcMain.emit("mimiCompanion:interaction", event(win), "end");
      // A drop over the body keeps the pet clickable until renderer hit testing
      // explicitly reports the pointer outside, including lost-event recovery.
      assert.deepEqual(win.ignoredMouseEvents.at(-1), { ignore: false });
      ipcMain.emit("mimiCompanion:interaction", event(win), "leave");
      assert.equal(latestState(win).humanActive, false);
      assert.deepEqual(win.ignoredMouseEvents.at(-1), clickThrough);
      ipcMain.emit("mimiCompanion:move", event(win), { x: 800, y: 700 });
      assert.deepEqual(latestState(win).position, { x: 400, y: 350 });

      ipcMain.emit("mimiCompanion:interaction", event(win), "hover");
      assert.deepEqual(win.ignoredMouseEvents.at(-1), { ignore: false });
      ipcMain.emit("mimiCompanion:interaction", event(win), "leave");
      assert.deepEqual(win.ignoredMouseEvents.at(-1), clickThrough);
      break;
    }
    case "capture-while-human-active": {
      const win = await present();
      ipcMain.emit("mimiCompanion:interaction", event(win), "hover");
      assert.equal(latestState(win).humanActive, true);
      const capture = bus.publish({
        id: "capture-1",
        phase: "start",
        action: "observe",
        capture: true,
      } as any);
      await capture;
      assert.equal(latestState(win).humanActive, true);
      assert.equal(latestState(win).visible, false, "capture hides even a hovered Mimi");
      // Transparent, not hidden: the panel keeps its place in the window order.
      assert.equal(win.opacity, 0);
      assert.equal(win.isVisible(), true);
      assert.equal(host.isVisible(), false);
      await bus.publish({ id: "capture-1", phase: "end", action: "observe" } as any);
      await tick();
      assert.equal(host.isVisible(), true, "current desired surface returns after capture");
      assert.equal(win.opacity, 1);
      assert.deepEqual(captureChanges, [true, false]);
      break;
    }
    case "busy-preview-rejects": {
      const win = await present();
      await host.startPreview();
      assert.equal(latestState(win).preview, true);
      ipcMain.emit("mimiCompanion:interaction", event(win), "hover");
      await assert.rejects(host.startPreview(), /./);
      // A failed preview must cancel the previous preview before rejecting, so
      // the owner can restore its original mode without a stale expiry timer.
      host.setSize(200);
      assert.equal(latestState(win).preview, false);
      ipcMain.emit("mimiCompanion:interaction", event(win), "leave");
      await tick();
      assert.equal(latestState(win).preview, false);
      host.withdraw();
      await host.startPreview();
      assert.equal(host.isVisible(), false, "preview cannot resurrect withdrawn Mimi");
      break;
    }
    case "keeps-dock-icon": {
      // Joining fullscreen Spaces must not transform CodeShell into a UIElement
      // app (that removes its Dock icon while the moving form is shown).
      const win = await present();
      assert.deepEqual(win.workspaces, [
        [true, { visibleOnFullScreen: true, skipTransformProcessType: true }],
      ]);
      break;
    }
    default:
      throw new Error(`Unknown scenario: ${process.argv[2]}`);
  }
} finally {
  await host.close();
}
console.log(`${process.argv[2]}: ok`);
