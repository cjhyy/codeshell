import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync as writeRaw,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  _setPtyForTest,
  configureTerminalHistory,
  ptyAttachRemote,
  sharedTerminalsForDirectory,
  attachDesktopToRemote,
  detachDesktopFromRemote,
  onRemoteTerminalCatalogChanged,
  ptyDetachRemote,
  ptyKill,
  ptyKillAll,
  ptyList,
  ptyPruneRemoteViewers,
  ptyRemoteKill,
  ptyRemoteResize,
  ptyRemoteStart,
  ptyRemoteWrite,
  ptyResize,
  ptyRevokeRemoteAccess,
  ptyStart,
  ptyWrite,
  isValidPtySessionId,
  resolveShell,
} from "./pty-service.js";
import {
  HISTORY_MAX_CHARS,
  TerminalHistoryStore,
  restoreBanner,
  trimHistory,
} from "./terminal-history-store.js";
import { RemoteTerminalPolicy, RemoteTerminals } from "./mobile-remote/remote-terminals.js";

interface FakePty {
  pid: number;
  emit: (data: string) => void;
  exit: (exitCode: number) => void;
  writes: string[];
  resizes: Array<{ cols: number; rows: number }>;
  kills: number;
  onData: (cb: (data: string) => void) => void;
  onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
}

function makePty(): FakePty {
  let dataCb: (data: string) => void = () => {};
  let exitCb: (e: { exitCode: number; signal?: number }) => void = () => {};
  return {
    pid: 1234,
    writes: [],
    resizes: [],
    kills: 0,
    emit: (data) => dataCb(data),
    exit: (exitCode) => exitCb({ exitCode }),
    onData: (cb) => {
      dataCb = cb;
    },
    onExit: (cb) => {
      exitCb = cb;
    },
    write(data: string) {
      this.writes.push(data);
    },
    resize(cols: number, rows: number) {
      this.resizes.push({ cols, rows });
    },
    kill() {
      this.kills += 1;
    },
  };
}

function makeWebContents(id: number, sent: Array<[string, unknown]> = []) {
  return {
    id,
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => sent.push([channel, payload]),
    once: () => {},
    on: () => {},
  } as any;
}

beforeEach(() => {
  ptyKillAll();
  _setPtyForTest(null);
});

afterEach(() => {
  ptyKillAll();
  _setPtyForTest(null);
});

describe("PTY sender ownership", () => {
  test("panel consoles run a fixed Node argv, reattach locally, and never restart from layout data", () => {
    const pty = makePty();
    const sent: Array<[string, unknown]> = [];
    const owner = makeWebContents(1, sent);
    const cwd = process.cwd();
    const sessionId = "term:bucket:terminal-52@1";
    const appId = "local-panel";
    const attach = { sessionId, cwd, panelConsole: { appId } };
    const start = {
      node: "/host/node",
      entry: "/reviewed/operator's panel/app/tools/console.mjs",
      env: { PATH: "/host/bin", HOME: cwd },
    };
    let spawns = 0;
    _setPtyForTest({
      spawn(file, args, opts) {
        spawns++;
        expect(file).toBe(start.node);
        expect(args).toEqual(["--", start.entry, "--project", cwd]);
        expect(opts.env).toEqual({ ...start.env, TERM: "xterm-256color" });
        return pty;
      },
    });
    expect(ptyStart(owner, attach).ok).toBe(false);
    expect(spawns).toBe(0);
    const launch = { ...attach, panelConsole: { appId, start } };
    expect(ptyStart(owner, launch)).toEqual({ ok: true, pid: 1234 });
    expect(ptyStart(owner, launch).ok).toBe(false);
    expect(ptyStart(owner, { sessionId, cwd }).ok).toBe(false);
    expect(ptyStart(owner, { ...attach, panelConsole: { appId: "another" } }).ok).toBe(false);
    expect(ptyStart(owner, { ...attach, cwd: tmpdir() }).ok).toBe(false);
    expect(ptyStart(makeWebContents(2), attach).ok).toBe(false);
    expect(ptyList()).toEqual([]);
    expect(
      ptyAttachRemote(
        sessionId,
        { key: "remote", onData() {}, onExit() {} },
        { cols: 80, rows: 24 },
      ),
    ).toBeUndefined();
    pty.emit("panel output");
    expect(ptyStart(owner, attach)).toEqual({ ok: true, pid: 1234 });
    expect(sent.at(-1)).toEqual(["pty:data", { sessionId, data: "panel output", replay: true }]);
    expect(ptyKill(owner, sessionId, { probe: true })).toEqual({ busy: appId });
    pty.exit(0);
    expect(ptyStart(owner, attach).ok).toBe(false);
    expect(spawns).toBe(1);
  });

  test("write, resize, and kill require the starting webContents", () => {
    const pty = makePty();
    const owner = makeWebContents(1);
    const intruder = makeWebContents(2);
    _setPtyForTest({ spawn: () => pty });

    expect(ptyStart(owner, { sessionId: "pty-session", cwd: process.cwd() })).toEqual({
      ok: true,
      pid: 1234,
    });

    ptyWrite(intruder, "pty-session", "bad");
    ptyResize(intruder, "pty-session", 120, 40);
    ptyKill(intruder, "pty-session");

    expect(pty.writes).toEqual([]);
    expect(pty.resizes).toEqual([]);
    expect(pty.kills).toBe(0);

    ptyWrite(owner, "pty-session", "ok");
    ptyResize(owner, "pty-session", 90, 30);
    ptyKill(owner, "pty-session");

    expect(pty.writes).toEqual(["ok"]);
    expect(pty.resizes).toEqual([{ cols: 90, rows: 30 }]);
    expect(pty.kills).toBe(1);
  });

  test("reattach requires the starting webContents", () => {
    const pty = makePty();
    const owner = makeWebContents(1);
    const intruder = makeWebContents(2);
    _setPtyForTest({ spawn: () => pty });

    expect(ptyStart(owner, { sessionId: "pty-session", cwd: process.cwd() })).toEqual({
      ok: true,
      pid: 1234,
    });
    expect(ptyStart(intruder, { sessionId: "pty-session" })).toEqual({
      ok: false,
      detail: "pty session is owned by another webContents",
    });

    ptyWrite(intruder, "pty-session", "bad");
    expect(pty.writes).toEqual([]);

    ptyWrite(owner, "pty-session", "ok");
    expect(pty.writes).toEqual(["ok"]);
  });
});

function viewer(key: string) {
  const out = { key, data: [] as string[], exits: [] as number[] };
  return {
    out,
    viewer: {
      key,
      onData: (data: string) => out.data.push(data),
      onExit: (code: number) => out.exits.push(code),
    },
  };
}

describe("remote viewers share the Desktop pty", () => {
  const id = "term:p::s:terminal-1@1";

  test("a phone sees the same scrollback and live output, and its input reaches the shell", () => {
    const pty = makePty();
    const sent: Array<[string, unknown]> = [];
    const owner = makeWebContents(1, sent);
    _setPtyForTest({ spawn: () => pty });
    ptyStart(owner, { sessionId: id, cwd: process.cwd(), cols: 120, rows: 40 });
    pty.emit("$ claude\r\n");

    const phone = viewer("phone");
    const attached = ptyAttachRemote(id, phone.viewer, { cols: 120, rows: 40 });
    expect(attached?.replay).toBe("$ claude\r\n");
    expect(attached?.info).toMatchObject({ id, origin: "desktop", pid: 1234 });
    expect(sent).toContainEqual(["pty:remoteViewers", { sessionId: id, count: 1 }]);

    pty.emit("> hi");
    expect(phone.out.data).toEqual(["> hi"]);
    expect(sent).toContainEqual(["pty:data", { sessionId: id, data: "> hi" }]);

    ptyRemoteWrite(id, "phone", "y\r");
    ptyRemoteWrite(id, "stranger", "rm -rf ~\r");
    expect(pty.writes).toEqual(["y\r"]);

    pty.exit(0);
    expect(phone.out.exits).toEqual([0]);
    expect(ptyList()).toEqual([]);
  });

  test("whoever typed last decides the size", () => {
    const pty = makePty();
    const owner = makeWebContents(1);
    _setPtyForTest({ spawn: () => pty });
    ptyStart(owner, { sessionId: id, cwd: process.cwd(), cols: 120, rows: 40 });
    ptyAttachRemote(id, viewer("phone").viewer, { cols: 50, rows: 30 });
    expect(pty.resizes).toEqual([{ cols: 50, rows: 30 }]);

    ptyWrite(owner, id, "a");
    expect(pty.resizes.at(-1)).toEqual({ cols: 120, rows: 40 });
    ptyRemoteWrite(id, "phone", "b");
    expect(pty.resizes.at(-1)).toEqual({ cols: 50, rows: 30 });
    ptyRemoteWrite(id, "phone", "c");
    expect(pty.resizes).toHaveLength(3);

    ptyRemoteResize(id, "phone", 60, 30);
    expect(pty.resizes.at(-1)).toEqual({ cols: 60, rows: 30 });
    ptyRemoteResize(id, "stranger", 10, 10);
    expect(pty.resizes.at(-1)).toEqual({ cols: 60, rows: 30 });
  });

  test("only the most recently active client answers terminal queries", () => {
    const pty = makePty();
    const owner = makeWebContents(1);
    _setPtyForTest({ spawn: () => pty });
    ptyStart(owner, { sessionId: id, cwd: process.cwd() });
    ptyWrite(owner, id, "\x1b]11;rgb:desk\x07", true);
    expect(pty.writes).toEqual(["\x1b]11;rgb:desk\x07"]);

    ptyAttachRemote(id, viewer("phone").viewer, { cols: 80, rows: 24 });
    ptyWrite(owner, id, "desk-reply", true);
    ptyRemoteWrite(id, "phone", "phone-reply", true);
    expect(pty.writes.slice(1)).toEqual(["phone-reply"]);

    // Typing on Desktop makes it the responder again; a reply never steals it.
    ptyWrite(owner, id, "k");
    ptyRemoteWrite(id, "phone", "phone-reply-2", true);
    ptyWrite(owner, id, "desk-reply-2", true);
    expect(pty.writes.slice(2)).toEqual(["k", "desk-reply-2"]);

    ptyRemoteWrite(id, "phone", "p");
    ptyDetachRemote(id, "phone");
    ptyWrite(owner, id, "desk-reply-3", true);
    expect(pty.writes.at(-1)).toBe("desk-reply-3");
  });

  test("detach, prune and kill are limited to attached viewers", () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    ptyStart(makeWebContents(1), { sessionId: id, cwd: process.cwd() });
    const phone = viewer("phone");
    ptyAttachRemote(id, phone.viewer, { cols: 80, rows: 24 });
    ptyRemoteKill(id, "stranger");
    expect(pty.kills).toBe(0);

    ptyDetachRemote(id, "phone");
    pty.emit("after detach");
    expect(phone.out.data).toEqual([]);
    ptyRemoteKill(id, "phone");
    expect(pty.kills).toBe(0);

    ptyAttachRemote(id, phone.viewer, { cols: 80, rows: 24 });
    ptyPruneRemoteViewers((key) => key !== "phone");
    ptyRemoteWrite(id, "phone", "x");
    expect(pty.writes).toEqual([]);
  });

  test("switching remote access off ends remote-only shells and detaches the rest", () => {
    const desktopPty = makePty();
    const remotePty = makePty();
    const queue = [desktopPty, remotePty];
    _setPtyForTest({ spawn: () => queue.shift() });
    ptyStart(makeWebContents(1), { sessionId: id, cwd: process.cwd() });
    expect(ptyRemoteStart({ sessionId: "term:remote::r1", cwd: process.cwd() }).ok).toBe(true);
    expect(ptyList().map((item) => item.origin)).toEqual(["desktop", "remote"]);
    ptyAttachRemote(id, viewer("phone").viewer, { cols: 80, rows: 24 });

    ptyRevokeRemoteAccess();
    expect(remotePty.kills).toBe(1);
    expect(desktopPty.kills).toBe(0);
    ptyRemoteWrite(id, "phone", "x");
    expect(desktopPty.writes).toEqual([]);
    expect(ptyList().map((item) => item.id)).toEqual([id]);
  });
});

describe("RemoteTerminals (phone protocol)", () => {
  function setup(enabled: boolean) {
    const sent: Array<{ viewerId: string; event: { type: string; [key: string]: unknown } }> = [];
    const broadcasts: unknown[] = [];
    let state = enabled;
    const online = new Set(["v1"]);
    const terminals = new RemoteTerminals({
      remote: {
        sendToViewer: (viewerId, event) => sent.push({ viewerId, event: event as never }),
        hasAuthenticatedViewer: (viewerId) => online.has(viewerId),
        broadcast: (event) => broadcasts.push(event),
      },
      policy: {
        get enabled() {
          return state;
        },
        set: (next: boolean) => {
          state = next;
        },
      },
      projectCwd: (projectId) => {
        if (projectId !== "p1") throw new Error("unknown");
        return process.cwd();
      },
    });
    return { terminals, sent, broadcasts, online };
  }
  const from = { deviceId: "d1", viewerId: "v1" };

  test("a reconnect replays one PTY, then an explicit end flushes and retires every attached view once", () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const { terminals, sent, online } = setup(true);
    const open = { type: "terminal.open" as const, cols: 80, rows: 24 };
    terminals.handle({ ...open, ...from, projectId: "p1", requestId: "first" });
    const terminalId = (sent[0].event.terminal as { id: string }).id;
    pty.emit("before");
    terminals.releaseViewer(from.viewerId);
    online.delete(from.viewerId);
    pty.emit("offline");
    const next = { ...from, viewerId: "v2" };
    online.add(next.viewerId);
    terminals.handle({ ...open, ...next, terminalId, requestId: "resume" });
    expect(sent[1].event).toMatchObject({ type: "terminal.opened", replay: "beforeoffline" });
    terminals.handle({ type: "terminal.input", ...from, terminalId, data: "old" });
    terminals.handle({ type: "terminal.input", ...next, terminalId, data: "new" });
    const desktop: Array<[string, unknown]> = [];
    const owner = makeWebContents(2, desktop);
    const sessionId = "term:shared:live";
    expect(
      attachDesktopToRemote(owner, {
        sessionId,
        remoteId: terminalId,
        cwd: realpathSync.native(process.cwd()),
        cols: 80,
        rows: 24,
      }),
    ).toEqual({ ok: true, live: true });
    ptyWrite(owner, sessionId, "desk");
    pty.emit("last");
    terminals.handle({ type: "terminal.kill", ...next, terminalId });
    pty.exit(0);
    ptyWrite(owner, sessionId, "late");
    expect(pty.writes).toEqual(["new", "desk"]);
    expect(pty.kills).toBe(1);
    expect(desktop.filter(([name]) => name === "pty:exit")).toHaveLength(1);
    expect(sent.slice(2)).toMatchObject([
      { viewerId: "v2", event: { type: "terminal.data", terminalId, data: "last" } },
      { viewerId: "v2", event: { type: "terminal.exit", terminalId } },
    ]);
  });

  test("everything but the list is refused while the Desktop switch is off", () => {
    const { terminals, sent } = setup(false);
    terminals.handle({ type: "terminal.list", ...from });
    terminals.handle({ type: "terminal.open", requestId: "r1", cols: 80, rows: 24, ...from });
    expect(sent.map((item) => item.event)).toEqual([
      { type: "terminal.list.ok", enabled: false, terminals: [] },
      {
        type: "terminal.error",
        requestId: "r1",
        code: "disabled",
        message: "桌面端没有开启远程终端。",
      },
    ]);
  });

  test("a phone opens a new terminal in a project and receives coalesced output", async () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const { terminals, sent } = setup(true);
    terminals.handle({
      type: "terminal.open",
      requestId: "r1",
      projectId: "p1",
      cols: 90,
      rows: 30,
      ...from,
    });
    const opened = sent[0].event as { type: string; terminal: { id: string; origin: string } };
    expect(opened).toMatchObject({ type: "terminal.opened", requestId: "r1", replay: "" });
    expect(opened.terminal.origin).toBe("remote");

    pty.emit("a");
    pty.emit("b");
    expect(sent).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent[1].event).toEqual({
      type: "terminal.data",
      terminalId: opened.terminal.id,
      data: "ab",
    });

    terminals.handle({
      type: "terminal.input",
      terminalId: opened.terminal.id,
      data: "ls\r",
      ...from,
    });
    expect(pty.writes).toEqual(["ls\r"]);

    terminals.handle({
      type: "terminal.open",
      requestId: "r2",
      projectId: "nope",
      cols: 80,
      rows: 24,
      ...from,
    });
    expect(sent.at(-1)?.event).toMatchObject({
      type: "terminal.error",
      requestId: "r2",
      code: "not_found",
    });
  });

  test("a closed tab stops receiving output; turning the switch off ends remote shells", async () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const { terminals, sent, broadcasts, online } = setup(true);
    terminals.handle({ type: "terminal.open", requestId: "r1", cols: 80, rows: 24, ...from });
    online.delete("v1");
    pty.emit("secret");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent).toHaveLength(1);

    terminals.setEnabled(false);
    expect(pty.kills).toBe(1);
    expect(broadcasts).toEqual([{ type: "terminal.list.ok", enabled: false, terminals: [] }]);
  });

  test("the switch persists and defaults to off", () => {
    const dir = mkdtempSync(join(tmpdir(), "remote-terminal-policy-"));
    try {
      const file = join(dir, "mobile-remote", "terminal.json");
      expect(new RemoteTerminalPolicy(file).enabled).toBe(false);
      new RemoteTerminalPolicy(file).set(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ enabled: true });
      expect(new RemoteTerminalPolicy(file).enabled).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("terminal history store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "term-hist-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("trimHistory keeps the tail and starts on a line boundary", () => {
    const text = "a".repeat(10) + "\n" + "b".repeat(HISTORY_MAX_CHARS);
    const out = trimHistory(text);
    expect(out.length).toBeLessThanOrEqual(HISTORY_MAX_CHARS);
    expect(out.startsWith("b") || out === "").toBe(true);
    expect(trimHistory("short")).toBe("short");
    const cut = trimHistory("x".repeat(20) + "\nkeep", 10);
    expect(cut).toBe("keep");
  });

  test("saves, loads and forgets by key", async () => {
    const store = new TerminalHistoryStore(dir);
    store.saveSync("term:terminal-1", "hello\r\n");
    expect(store.load("term:terminal-1")?.text).toBe("hello\r\n");
    await store.save("term:terminal-2", "world");
    expect(store.load("term:terminal-2")?.text).toBe("world");
    store.forget("term:terminal-1");
    expect(store.load("term:terminal-1")).toBeNull();
    // Forgetting does not block the key forever: a later save works again.
    await store.save("term:terminal-1", "again");
    expect(store.load("term:terminal-1")?.text).toBe("again");
  });

  test("empty text removes the file instead of writing an empty one", () => {
    const store = new TerminalHistoryStore(dir);
    store.saveSync("term:a", "x");
    store.saveSync("term:a", "");
    expect(store.load("term:a")).toBeNull();
  });

  test("sweep drops files past the TTL and the oldest files past the total cap", () => {
    const now = 100 * 24 * 3600 * 1000;
    // Size of one saved file, so the cap fits exactly the newest one.
    const probe = new TerminalHistoryStore(dir);
    probe.saveSync("term:probe", "n".repeat(200));
    const oneFile = statSync(join(dir, probe.fileName("term:probe"))).size;
    probe.forget("term:probe");
    const store = new TerminalHistoryStore(dir, {
      now: () => now,
      ttlMs: 1000,
      totalMaxBytes: oneFile,
    });
    store.saveSync("term:old", "o");
    store.saveSync("term:mid", "m".repeat(200));
    store.saveSync("term:new", "n".repeat(200));
    const at = (ms: number) => new Date(ms);
    utimesSync(join(dir, store.fileName("term:old")), at(0), at(0)); // past TTL
    utimesSync(join(dir, store.fileName("term:mid")), at(now - 500), at(now - 500));
    utimesSync(join(dir, store.fileName("term:new")), at(now - 100), at(now - 100));
    writeRaw(join(dir, "stale.gz.123.tmp"), "junk");
    utimesSync(join(dir, "stale.gz.123.tmp"), at(0), at(0));
    writeRaw(join(dir, "fresh.gz.456.tmp"), "junk");
    utimesSync(join(dir, "fresh.gz.456.tmp"), at(now - 1000), at(now - 1000));
    store.sweep();
    expect(store.load("term:old")).toBeNull(); // past TTL
    expect(store.load("term:mid")).toBeNull(); // over the total cap
    expect(store.load("term:new")).not.toBeNull(); // newest survives the cap
    const left = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    expect(left).toEqual(["fresh.gz.456.tmp"]); // only temps older than 60s are reaped
  });

  test("a newer saveSync wins over an older in-flight async save", async () => {
    const store = new TerminalHistoryStore(dir);
    const pending = store.save("term:race", "older");
    store.saveSync("term:race", "newer");
    await pending;
    expect(store.load("term:race")?.text).toBe("newer");
    expect(readdirSync(dir).some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  test("forget cancels an in-flight save but later saves work again", async () => {
    const store = new TerminalHistoryStore(dir);
    const pending = store.save("term:f", "gone");
    store.forget("term:f");
    await pending;
    expect(store.load("term:f")).toBeNull();
    store.saveSync("term:f", "back");
    expect(store.load("term:f")?.text).toBe("back");
  });

  test("restoreBanner resets terminal modes before the separator", () => {
    const banner = restoreBanner(Date.UTC(2026, 11, 2, 7, 5));
    expect(banner).toContain("\x1b[?1049l"); // leave alternate screen
    expect(banner).toContain("\x1b[0m");
    expect(banner).toMatch(/2026-12-0\d \d\d:\d\d/);
  });
});

describe("pty history", () => {
  let dir: string;
  let store: TerminalHistoryStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pty-hist-"));
    store = new TerminalHistoryStore(dir);
    configureTerminalHistory(store);
  });
  afterEach(() => {
    ptyKillAll();
    configureTerminalHistory(null);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a phone shell is visible in its project, shares live output and reopens as saved text", async () => {
    const pty = makePty();
    let spawns = 0;
    _setPtyForTest({
      spawn: () => {
        spawns++;
        return pty;
      },
    });
    const sent: Array<[string, unknown]> = [];
    const owner = makeWebContents(1, sent);
    const other = makeWebContents(2);
    const changes: number[] = [];
    const unsub = onRemoteTerminalCatalogChanged(() => changes.push(1));
    const id = "term:remote::fixture";
    const handle = "term:shared:test-a";
    const cwd = realpathSync.native(dir);
    const options = { sessionId: handle, remoteId: id, cwd, cols: 80, rows: 24 };
    try {
      expect(ptyRemoteStart({ sessionId: id, cwd: dir }).ok).toBe(true);
      pty.emit("before attach\r\n");
      expect(await sharedTerminalsForDirectory(cwd)).toMatchObject([{ id, live: true }]);
      expect(await sharedTerminalsForDirectory(tmpdir())).toEqual([]);
      expect(attachDesktopToRemote(other, { ...options, cwd: tmpdir() }).ok).toBe(false);
      expect(attachDesktopToRemote(owner, options)).toEqual({ ok: true, live: true });
      expect(sent).toContainEqual([
        "pty:data",
        { sessionId: handle, data: "before attach\r\n", replay: true },
      ]);
      ptyWrite(other, handle, "wrong window");
      ptyWrite(owner, handle, "from desk");
      expect(pty.writes).toEqual(["from desk"]);
      pty.emit("live output\r\n");
      expect(sent).toContainEqual(["pty:data", { sessionId: handle, data: "live output\r\n" }]);
      detachDesktopFromRemote(owner, handle);
      ptyWrite(owner, handle, "after detach");
      expect(pty.writes).toEqual(["from desk"]);
      expect(pty.kills).toBe(0);
      pty.exit(0);
      configureTerminalHistory(new TerminalHistoryStore(dir));
      expect(await sharedTerminalsForDirectory(cwd)).toMatchObject([{ id, live: false }]);
      expect(attachDesktopToRemote(owner, options)).toEqual({ ok: true, live: false });
      expect(sent.at(-1)).toEqual([
        "pty:data",
        { sessionId: handle, data: "before attach\r\nlive output\r\n", replay: true },
      ]);
      expect(attachDesktopToRemote(other, { ...options, cwd: tmpdir() }).ok).toBe(false);
      expect(spawns).toBe(1);
      expect(changes).toHaveLength(2);
    } finally {
      unsub();
    }
  });

  test("a new shell replays saved text first, followed by the reset banner", () => {
    store.saveSync("term:terminal-9", "old output\r\n");
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const sent: Array<[string, unknown]> = [];
    const wc = makeWebContents(1, sent);
    ptyStart(wc, { sessionId: "term:b::s:terminal-9@w", historyKey: "term:terminal-9" });
    const first = sent[0]![1] as { data: string; replay?: boolean };
    expect(first.replay).toBe(true);
    expect(first.data.startsWith("old output\r\n")).toBe(true);
    expect(first.data).toContain("\x1b[?1049l");
  });

  test("quitting flushes the live buffer synchronously", () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    ptyStart(makeWebContents(1), { sessionId: "term:b::s:t1@w", historyKey: "term:t1" });
    pty.emit("$ ls\r\nfile\r\n");
    ptyKillAll();
    expect(store.load("term:t1")?.text).toContain("file");
  });

  test("closing a terminal deletes its saved text", () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const wc = makeWebContents(1);
    ptyStart(wc, { sessionId: "term:b::s:t2@w", historyKey: "term:t2" });
    pty.emit("secret\r\n");
    expect(ptyKill(wc, "term:b::s:t2@w", { historyKey: "term:t2" })).toEqual({ busy: null });
    ptyKillAll();
    expect(store.load("term:t2")).toBeNull();
    expect(pty.kills).toBe(1);
  });

  test("probe reports a foreground program and leaves the shell running", () => {
    const pty = Object.assign(makePty(), { process: "vim" });
    _setPtyForTest({ spawn: () => pty });
    const wc = makeWebContents(1);
    ptyStart(wc, { sessionId: "term:b::s:t3@w", historyKey: "term:t3" });
    expect(ptyKill(wc, "term:b::s:t3@w", { probe: true })).toEqual({ busy: "vim" });
    expect(pty.kills).toBe(0);
  });

  test("probe treats the login shell itself as idle", () => {
    const pty = Object.assign(makePty(), { process: `-${basename(resolveShell())}` });
    _setPtyForTest({ spawn: () => pty });
    const wc = makeWebContents(1);
    ptyStart(wc, { sessionId: "term:b::s:t4@w" });
    expect(ptyKill(wc, "term:b::s:t4@w", { probe: true })).toEqual({ busy: null });
  });

  test("forgetting history works even when the shell is already gone", () => {
    store.saveSync("term:t5", "x");
    expect(ptyKill(makeWebContents(1), "term:b::s:t5@w", { historyKey: "term:t5" })).toEqual({
      busy: null,
    });
    expect(store.load("term:t5")).toBeNull();
  });
});

describe("pty live buffer", () => {
  test("a full buffer drops whole lines, never starting mid-escape", () => {
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const sent: Array<[string, unknown]> = [];
    const wc = makeWebContents(1, sent);
    ptyStart(wc, { sessionId: "term:b::s:cap@w" });
    const max = 256 * 1024;
    pty.emit("\x1b[38;5;196m" + "A".repeat(100) + "\r\n");
    pty.emit("B".repeat(max - 50) + "\r\n" + "tail");
    sent.length = 0;
    ptyStart(wc, { sessionId: "term:b::s:cap@w" });
    const replay = sent.find(([channel]) => channel === "pty:data")![1] as { data: string };
    expect(replay.data.startsWith("B")).toBe(true);
    expect(replay.data).not.toContain("A");
    expect(replay.data.endsWith("tail")).toBe(true);
    expect(replay.data.length).toBeLessThanOrEqual(max);
  });

  test("per-session history keys for real buckets pass the Host id check", () => {
    expect(
      isValidPtySessionId(
        "term:3f1c2b9e-8d47-4a5e-9b1a-2c3d4e5f6a7b::s-mabc123-1a2b3c4d:terminal-1764633600000",
      ),
    ).toBe(true);
    expect(isValidPtySessionId("term:__no_repo__::_none_:terminal-1")).toBe(true);
    expect(isValidPtySessionId("term:r-lx2k9a-abc123::s-lx2k9b-1a2b3c4d:terminal-1")).toBe(true);
  });
});

describe("pty history hardening", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pty-hist2-"));
  });
  afterEach(() => {
    ptyKillAll();
    configureTerminalHistory(null);
    rmSync(dir, { recursive: true, force: true });
  });
  async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  }

  test("the throttled timer flush writes the buffer", async () => {
    const store = new TerminalHistoryStore(dir);
    configureTerminalHistory(store, { flushDelayMs: 5 });
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    ptyStart(makeWebContents(1), { sessionId: "term:b::s:h1@w", historyKey: "term:h1" });
    pty.emit("timer text\r\n");
    await waitFor(() => store.load("term:h1") !== null);
    expect(store.load("term:h1")?.text).toContain("timer text");
  });

  test("a failed async save is retried by the synchronous flush on kill", async () => {
    class Failing extends TerminalHistoryStore {
      saves = 0;
      override async save(): Promise<void> {
        this.saves++;
        throw new Error("disk full");
      }
    }
    const store = new Failing(dir);
    configureTerminalHistory(store, { flushDelayMs: 5 });
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    ptyStart(makeWebContents(1), { sessionId: "term:b::s:h2@w", historyKey: "term:h2" });
    pty.emit("must survive\r\n");
    await waitFor(() => store.saves >= 2); // failed once, then retried
    expect(store.saves).toBeGreaterThanOrEqual(2);
    expect(store.load("term:h2")).toBeNull();
    ptyKillAll();
    expect(store.load("term:h2")?.text).toContain("must survive");
  });

  test("a shell that exits on its own flushes its text", () => {
    const store = new TerminalHistoryStore(dir);
    configureTerminalHistory(store);
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    ptyStart(makeWebContents(1), { sessionId: "term:b::s:h3@w", historyKey: "term:h3" });
    pty.emit("bye\r\n");
    pty.exit(0);
    expect(store.load("term:h3")?.text).toContain("bye");
  });

  test("a store that throws on load does not break the new shell", () => {
    class Broken extends TerminalHistoryStore {
      override load(): never {
        throw new Error("corrupt");
      }
    }
    configureTerminalHistory(new Broken(dir));
    const pty = makePty();
    _setPtyForTest({ spawn: () => pty });
    const sent: Array<[string, unknown]> = [];
    const result = ptyStart(makeWebContents(1, sent), {
      sessionId: "term:b::s:h4@w",
      historyKey: "term:h4",
    });
    expect(result.ok).toBe(true);
    pty.emit("still flows");
    expect(sent.some(([, p]) => (p as { data?: string }).data === "still flows")).toBe(true);
  });

  test("forget does not block a new session with the same key from saving", () => {
    const store = new TerminalHistoryStore(dir);
    configureTerminalHistory(store);
    store.saveSync("term:h5", "old");
    const wc = makeWebContents(1);
    const first = makePty();
    _setPtyForTest({ spawn: () => first });
    ptyStart(wc, { sessionId: "term:b::s:h5a@w", historyKey: "term:h5" });
    ptyKill(wc, "term:b::s:h5a@w", { historyKey: "term:h5" });
    expect(store.load("term:h5")).toBeNull();
    const second = makePty();
    _setPtyForTest({ spawn: () => second });
    ptyStart(wc, { sessionId: "term:b::s:h5b@w", historyKey: "term:h5" });
    second.emit("fresh\r\n");
    ptyKillAll();
    expect(store.load("term:h5")?.text).toContain("fresh");
  });

  test("closing in one window keeps the text another window still shows", () => {
    const store = new TerminalHistoryStore(dir);
    configureTerminalHistory(store);
    store.saveSync("term:h6", "seed\r\n");
    const wc1 = makeWebContents(1);
    const wc2 = makeWebContents(2);
    const p1 = makePty();
    const p2 = makePty();
    _setPtyForTest({ spawn: () => p1 });
    ptyStart(wc1, { sessionId: "term:b::s:h6@w1", historyKey: "term:h6" });
    _setPtyForTest({ spawn: () => p2 });
    ptyStart(wc2, { sessionId: "term:b::s:h6@w2", historyKey: "term:h6" });
    ptyKill(wc1, "term:b::s:h6@w1", { historyKey: "term:h6" });
    expect(store.load("term:h6")).not.toBeNull();
    p2.emit("more\r\n");
    ptyKillAll();
    expect(store.load("term:h6")?.text).toContain("more");
  });
});
