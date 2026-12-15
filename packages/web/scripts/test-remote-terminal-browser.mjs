/**
 * Real RemoteTerminal + RemoteTerminalChannel in headless Chrome over a synthetic transport.
 * No PTY, socket, account or network: every server frame below is fabricated by the fixture.
 *
 * Phone: the actual TerminalSurface DOM component (expo/dom shimmed) with terminal-surface.css,
 * driven the way NativeTerminal drives it. Web: the standalone page with remote-terminal.css.
 *
 * node packages/web/scripts/test-remote-terminal-browser.mjs [--evidence <new dir>]
 */
/* global window, document, requestAnimationFrame, innerWidth, innerHeight, performance, Touch, TouchEvent */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(path.join(repo, "packages/desktop/package.json"));
const { build } = require("esbuild");
const { chromium } = require("playwright");
// The phone app has its own React; one copy (the web package's) must serve both trees.
const webRequire = createRequire(path.join(repo, "packages/web/package.json"));
const evidenceAt = process.argv.indexOf("--evidence");
const evidence =
  evidenceAt < 0
    ? await mkdtemp(path.join(tmpdir(), "codeshell-terminal-"))
    : process.argv[evidenceAt + 1];
if (evidenceAt >= 0) await mkdir(evidence, { recursive: false });

const SERVER = String.raw`
const lines = (id, n) => Array.from({ length: n }, (_, i) => id + " " + i).join("\r\n");
export function createServer(deliver) {
  const s = { events: [], hold: false, held: [], created: 0, replayLines: 80,
    terminals: [["alpha", "/fixture/app"], ["bravo", "/fixture/app"]].map(([id, cwd], i) =>
      ({ id, title: id, pid: i + 10, origin: "desktop", cwd })) };
  const later = (ev) => setTimeout(() => deliver(ev), 0);
  s.respond = (ev) => {
    if (ev.type === "terminal.list") later({ type: "terminal.list.ok", enabled: true, terminals: s.terminals.slice() });
    if (ev.type === "terminal.open") {
      let terminal = s.terminals.find((t) => t.id === ev.terminalId);
      if (!ev.terminalId) {
        terminal = { id: "new-" + ++s.created, title: "new-" + s.created, pid: 90 + s.created, origin: "remote", cwd: "/fixture/app" };
        s.terminals.push(terminal);
      }
      if (!terminal) return later({ type: "terminal.error", requestId: ev.requestId, code: "not_found", message: "gone" });
      const frame = { type: "terminal.opened", requestId: ev.requestId, terminal, replay: lines(terminal.id, s.replayLines) };
      if (s.hold) s.held.push(frame); else later(frame);
    }
    if (ev.type === "terminal.kill") later({ type: "terminal.exit", terminalId: ev.terminalId, exitCode: 0 });
  };
  s.release = () => s.held.splice(0).forEach(later);
  return s;
}`;

const PHONE = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import TerminalSurface from "../../../apps/mobile/src/TerminalSurface";
import { createServer } from "./fixture-server";
const surface = React.createRef();
const deliver = (ev) => surface.current.receive(JSON.stringify(ev));
const server = (window.server = createServer(deliver));
const lang = window.fixtureLanguage || "zh";
window.control = undefined;
let net = { online: true, generation: 1 };
function Phone() {
  const [state, setState] = React.useState(net);
  window.setNet = (next) => setState((net = { ...net, ...next }));
  // NativeTerminal's gate: only the current socket generation reaches the server.
  const send = React.useCallback(async (ev, revision) => {
    if (!net.online || revision !== net.generation) return;
    server.events.push(ev);
    server.respond(ev);
  }, []);
  return <TerminalSurface ref={surface} online={state.online} generation={state.generation}
    project={{ id: "p1", name: "Fixture app", path: "/fixture/app" }} language={lang}
    send={send} onControls={async (c) => { window.control = c; }} />;
}
window.deliver = deliver;
window.select = (id) => surface.current.open(id);
window.create = () => surface.current.create();
createRoot(document.getElementById("root")).render(<Phone />);`;

const WEB = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { RemoteTerminal } from "./RemoteTerminal";
import { RemoteTerminalChannel } from "../src/hooks/remoteTerminalChannel";
import { createServer } from "./fixture-server";
const channel = new RemoteTerminalChannel();
const server = (window.server = createServer((ev) => channel.accept(ev)));
channel.bind((ev) => { server.events.push(ev); server.respond(ev); return true; }, true, 1);
window.deliver = (ev) => channel.accept(ev);
createRoot(document.getElementById("root")).render(<RemoteTerminal channel={channel} projectId="p1" />);`;

const shim = {
  name: "fixture",
  setup(b) {
    b.onResolve({ filter: /^react(-dom)?(\/.*)?$/ }, (args) => ({
      path: webRequire.resolve(args.path),
    }));
    b.onResolve({ filter: /^expo\/dom$/ }, () => ({ path: "expo-dom", namespace: "fixture" }));
    b.onResolve({ filter: /^\.\/fixture-server$/ }, () => ({
      path: "server",
      namespace: "fixture",
    }));
    b.onResolve({ filter: /^@codeshell\/(account-ui|web)\// }, (args) => ({
      path: require.resolve(
        args.path.startsWith("@codeshell/account-ui/")
          ? path.join(repo, "packages/web/app", args.path.slice(22) + ".tsx")
          : path.join(repo, "packages/web/src", args.path.slice(14) + ".ts"),
      ),
    }));
    b.onLoad({ filter: /.*/, namespace: "fixture" }, (args) => ({
      contents:
        args.path === "server"
          ? SERVER
          : "import {useImperativeHandle} from 'react';export const useDOMImperativeHandle=(r,f,d)=>useImperativeHandle(r,f,d);",
      loader: "js",
      resolveDir: repo,
    }));
  },
};
async function bundle(contents) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: path.join(repo, "packages/web/app"), loader: "tsx" },
    jsx: "automatic",
    bundle: true,
    write: false,
    outdir: evidence,
    platform: "browser",
    format: "iife",
    plugins: [shim],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  return {
    js: outputFiles.find((f) => f.path.endsWith(".js")).text,
    css: outputFiles.find((f) => f.path.endsWith(".css")).text,
  };
}
const bundles = { phone: await bundle(PHONE), web: await bundle(WEB) };

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CODESHELL_TEST_CHROMIUM ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined),
  args: ["--disable-background-networking", "--disable-sync", "--no-first-run"],
});
const errors = [],
  blocked = [],
  metrics = [];
let page;

async function load(kind, { width, height, lang = "zh" }) {
  const context = await browser.newContext({
    viewport: { width, height },
    isMobile: kind === "phone",
    hasTouch: kind === "phone",
    offline: true,
    serviceWorkers: "block",
    deviceScaleFactor: 1,
  });
  await context.route("**/*", (r) => (blocked.push(r.request().url()), r.abort()));
  page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setContent(
    `<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div></body></html>`,
  );
  await page.evaluate((l) => (window.fixtureLanguage = l), lang);
  await page.addStyleTag({
    // The phone page is styled by terminal-surface.css alone; the web host is a flex column
    // like the Workbench page, which must not let xterm's canvas widen the page.
    content:
      (kind === "web"
        ? ":root{--muted:#a4adbe;--border:#2a303b;--accent:#658cff;--accent-text:#fff}body{margin:0;height:100vh;display:flex}#root{flex:1;display:flex;min-height:0}"
        : "") + bundles[kind].css,
  });
  await page.addScriptTag({ content: bundles[kind].js });
  return context;
}
const frames = () =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
const state = () =>
  page.evaluate(() => {
    const rows = [...document.querySelectorAll(".xterm-rows > div")].map((r) =>
      r.textContent.trim(),
    );
    const keys = document.querySelector(".remote-terminal-keys");
    const jump = document.querySelector(".remote-terminal-latest");
    return {
      focus: document.activeElement === document.querySelector(".xterm-helper-textarea"),
      ctrl: document.querySelector('[data-key="ctrl"]')?.getAttribute("aria-pressed"),
      keyboard: document.querySelector('[data-key="keyboard"]')?.getAttribute("aria-pressed"),
      selected: window.control?.selected,
      top: rows[0],
      rows,
      jump: jump && !jump.hidden ? jump.getBoundingClientRect().toJSON() : null,
      keys: keys && !keys.hidden ? keys.getBoundingClientRect().toJSON() : null,
      screen: document.querySelector(".remote-terminal-screen")?.getBoundingClientRect().toJSON(),
      viewport: { width: innerWidth, height: innerHeight },
      overflowX: document.documentElement.scrollWidth > innerWidth,
    };
  });
const sent = (type) => page.evaluate((t) => window.server.events.filter((e) => e.type === t), type);
const inputs = async () =>
  (await sent("terminal.input")).map((e) => [e.terminalId, e.data, !!e.reply]);
async function attached(id, last = 79) {
  await page.waitForFunction(
    ([id, last]) =>
      window.control?.selected === id &&
      !window.control?.opening &&
      document.querySelector(".xterm-rows")?.textContent.includes(id + " " + last),
    [id, last],
  );
  await frames();
}
/** Wait out a touch fling: sub-line glide steps can hold a row for several frames, so ask for 1 s. */
async function settle() {
  let last,
    since = Date.now();
  for (;;) {
    await page.waitForTimeout(100);
    const top = (await state()).top;
    if (top !== last) {
      last = top;
      since = Date.now();
    } else if (Date.now() - since >= 1000) return last;
  }
}
const tap = (name) => page.locator(`[data-key="${name}"]`).tap();
const clearEvents = () => page.evaluate(() => (window.server.events.length = 0));
function inside(rect, viewport, label) {
  assert(rect, label + " is visible");
  assert(rect.top >= 0 && rect.left >= 0, `${label} starts on screen ${JSON.stringify(rect)}`);
  assert(
    rect.bottom <= viewport.height + 0.5,
    `${label} bottom ${rect.bottom} > ${viewport.height}`,
  );
  assert(rect.right <= viewport.width + 0.5, `${label} right ${rect.right} > ${viewport.width}`);
}
async function layout(kind, size, label) {
  const s = await state();
  inside(s.keys, s.viewport, `${label} key bar`);
  assert(!s.overflowX, `${label} has no horizontal page overflow`);
  assert(s.screen.height >= 40, `${label} keeps a usable screen (${s.screen.height}px)`);
  await page.screenshot({
    path: path.join(evidence, `${kind}-${label}-${size.width}x${size.height}.png`),
  });
  metrics.push({ kind, label, ...size, keys: s.keys, screen: s.screen, jump: s.jump });
  return s;
}

/**
 * Hold the page's animation frames so a touch fling (and xterm's rendering) advances only when
 * the test steps it: "while the fling is still running" is then a frame count, not a race.
 */
const holdFrames = () =>
  page.evaluate(() => {
    let next = 1e9;
    const queue = new Map();
    const nativeCancel = window.cancelAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => (queue.set(++next, callback), next);
    window.cancelAnimationFrame = (id) => queue.delete(id) || nativeCancel(id);
    window.pendingFrames = () => queue.size;
    window.stepFrames = (count) => {
      for (let i = 0; i < count; i++) {
        const batch = [...queue.values()];
        queue.clear();
        const now = performance.now();
        for (const callback of batch) callback(now);
      }
    };
  });
const step = (count) => page.evaluate((n) => window.stepFrames(n), count);
/** Wait with timer polling (held frames never fire), stepping one frame per poll. */
const until = (predicate, arg) =>
  page.waitForFunction(
    ([source, value]) => (window.stepFrames(1), new Function("v", `return (${source})(v)`)(value)),
    [predicate.toString(), arg],
    { polling: 10 },
  );
/** One finger on the terminal with fixed event times, so the fling speed is exact. */
const finger = (type, y, time) =>
  page.evaluate(
    ([type, y, time]) => {
      const target = document.querySelector(".xterm-screen");
      const box = target.getBoundingClientRect();
      const point = new Touch({
        identifier: 1,
        target,
        clientX: box.left + box.width / 2,
        clientY: box.top + y,
      });
      const event = new TouchEvent(type, {
        bubbles: true,
        cancelable: true,
        touches: type === "touchend" ? [] : [point],
        changedTouches: [point],
      });
      Object.defineProperty(event, "timeStamp", { value: time });
      target.dispatchEvent(event);
    },
    [type, y, time],
  );
/** Drag down (toward older output) in 32 px moves every 16 ms, then lift: a 2 px/ms fling. */
async function flingUp(start = 0) {
  await finger("touchstart", 40, start);
  for (let i = 1; i <= 3; i++) await finger("touchmove", 40 + 32 * i, start + 16 * i);
  await finger("touchend", 136, start + 48);
}
const lineOf = (row) => Number(row.split(" ").at(-1));
/** The view stays exactly at `top` for 120 more frames: no old fling, drag or frame survives. */
async function stays(top, label) {
  for (let i = 0; i < 12; i++) {
    await step(10);
    assert.equal((await state()).top, top, `${label}: view stays put (frame ${(i + 1) * 10})`);
  }
}

const PHONE_SIZES = [
  { width: 320, height: 350 },
  { width: 390, height: 350 },
  { width: 390, height: 700 },
  { width: 700, height: 300 },
];
try {
  for (const size of PHONE_SIZES) {
    const context = await load("phone", size);
    // 1. First show attaches the newest existing terminal without taking the keyboard.
    await attached("bravo");
    let s = await state();
    assert.equal(s.focus, false, "first show leaves the keyboard down");
    assert.deepEqual(
      (await sent("terminal.open")).map((e) => e.terminalId),
      ["bravo"],
    );
    await layout("phone", size, "first");

    // 2. Ctrl latched on bravo does not survive a switch; the switch does not focus.
    await tap("ctrl");
    assert.equal((await state()).ctrl, "true");
    await page.evaluate(() => window.select("alpha"));
    await attached("alpha");
    s = await state();
    assert.equal(s.ctrl, "false", "switch clears Ctrl");
    assert.equal(s.focus, false, "switch leaves the keyboard down");
    assert.deepEqual(
      (await sent("terminal.detach")).map((e) => e.terminalId),
      ["bravo"],
    );

    // 3. Explicit tap on the terminal types into it; Ctrl then applies once to this terminal.
    await page.locator(".xterm-screen").tap();
    assert.equal((await state()).focus, true, "tap on the terminal opens the keyboard");
    await page.keyboard.press("a");
    await tap("ctrl");
    await page.keyboard.press("c");
    await page.keyboard.press("b");
    for (const key of ["esc", "tab", "up"]) await tap(key);
    assert.deepEqual(await inputs(), [
      ["alpha", "a", false],
      ["alpha", "\x03", false],
      ["alpha", "b", false],
      ["alpha", "\x1b", false],
      ["alpha", "\t", false],
      ["alpha", "\x1b[A", false],
    ]);

    // 4. The keyboard button is an explicit show/hide; special keys do not pop the keyboard.
    await tap("keyboard");
    s = await state();
    assert.equal(s.focus, false, "keyboard button hides the keyboard");
    assert.equal(s.keyboard, "false");
    await tap("esc");
    assert.equal((await state()).focus, false, "Esc keeps the keyboard down while reading");
    await tap("keyboard");
    s = await state();
    assert.equal(s.focus, true, "keyboard button shows the keyboard");
    assert.equal(s.keyboard, "true");
    await tap("keyboard");

    // 5. Reading up: output does not pull the view back; one tap returns to the latest.
    await page.locator(".xterm-screen").hover();
    await page.mouse.wheel(0, -600);
    await page.waitForFunction(() => !document.querySelector(".remote-terminal-latest")?.hidden);
    const reading = (await state()).top;
    assert.notEqual(reading, "alpha 61", "wheel scrolled up");
    await page.evaluate(() =>
      window.deliver({
        type: "terminal.data",
        terminalId: "alpha",
        data: "\r\nalpha 80\r\nalpha 81",
      }),
    );
    await frames();
    s = await state();
    assert.equal(s.top, reading, "new output does not move a reader");
    inside(s.jump, s.viewport, "jump to latest");
    assert(s.jump.bottom <= s.keys.top + 0.5, "jump button does not cover the key bar");
    await layout("phone", size, "reading");
    assert.equal((await state()).focus, false, "jump does not open the keyboard");
    await page.locator(".remote-terminal-latest").tap();
    await frames();
    s = await state();
    assert(
      s.rows.some((r) => r === "alpha 81"),
      "jump shows the latest output",
    );
    assert.equal(s.jump, null, "jump hides at the bottom");
    assert.equal(s.focus, false, "jump keeps the keyboard down");
    await page.evaluate(() =>
      window.deliver({ type: "terminal.data", terminalId: "alpha", data: "\r\nalpha 82" }),
    );
    await frames();
    s = await state();
    assert(s.rows.includes("alpha 82") && s.jump === null, "at the bottom, output is followed");

    // Touch drag scrolls the same way a finger does on a phone.
    const cdp = await context.newCDPSession(page);
    const box = await page.locator(".xterm-screen").boundingBox();
    await cdp.send("Input.synthesizeScrollGesture", {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
      yDistance: Math.round(box.height / 2),
      gestureSourceType: "touch",
      speed: 1200,
    });
    await page.waitForFunction(() => !document.querySelector(".remote-terminal-latest")?.hidden);
    const touchTop = await settle();
    assert.equal((await state()).focus, false, "touch scrolling does not open the keyboard");

    // 6. Reconnect: Ctrl cleared, nothing typed meanwhile is sent, a late old reply is ignored,
    //    the reader keeps their place, and the keyboard stays down.
    await tap("ctrl");
    await page.evaluate(() => (window.server.hold = true));
    await page.evaluate(() => window.setNet({ online: false }));
    await page.evaluate(() => window.setNet({ online: true, generation: 2 }));
    await page.waitForFunction(() => window.control?.opening === true);
    const stale = await page.evaluate(() => window.server.held.length);
    assert.equal(stale, 1, "reconnect reattaches alpha once");
    await page.evaluate(() => window.setNet({ online: false }));
    await page.evaluate(() => window.setNet({ online: true, generation: 3 }));
    await page.waitForFunction(() => window.server.held.length === 2);
    s = await state();
    assert.equal(s.ctrl, "false", "reconnect clears Ctrl");
    await clearEvents();
    await page.locator(".xterm-screen").tap();
    await page.keyboard.press("z");
    assert.equal(
      await page.locator('[data-key="tab"]').isDisabled(),
      true,
      "keys wait for reattach",
    );
    assert.equal(await page.locator('[data-key="ctrl"]').isDisabled(), true);
    assert.deepEqual(await inputs(), [], "nothing is sent while reattaching");
    await page.locator('[data-key="keyboard"]').tap();
    // Both replies arrive; only the reply to the current request may attach.
    await page.evaluate(() => {
      const [old, current] = window.server.held.splice(0);
      window.deliver({ ...old, replay: "stale replay" });
      window.deliver(current);
    });
    // The reader was scrolled up, so the restored view shows their line, not the newest one.
    await page.waitForFunction(
      (top) =>
        !window.control?.opening &&
        document.querySelector(".xterm-rows > div")?.textContent.trim() === top,
      touchTop,
    );
    await frames();
    s = await state();
    assert(!s.rows.includes("stale replay"), "a late reply from an old socket is ignored");
    assert.equal(s.focus, false, "reconnect leaves the keyboard down");
    assert.equal(s.top, touchTop, "reconnect keeps a reader's place");
    assert.deepEqual(await inputs(), [], "no queued input is replayed after reattach");
    await page.evaluate(() => (window.server.hold = false));

    // 7. Exit: input state cleared, keys disabled, nothing sent to the ended terminal.
    await page.locator(".xterm-screen").tap();
    await tap("ctrl");
    await page.evaluate(() =>
      window.deliver({ type: "terminal.exit", terminalId: "alpha", exitCode: 3 }),
    );
    await page.waitForFunction(() => window.control?.ended === true);
    s = await state();
    assert.equal(s.ctrl, "false", "exit clears Ctrl");
    assert.equal(s.focus, false, "exit hides the keyboard");
    await clearEvents();
    await page.keyboard.press("q");
    assert.equal(await page.locator('[data-key="esc"]').isDisabled(), true);
    assert.deepEqual(await inputs(), [], "an ended terminal receives nothing");
    await layout("phone", size, "ended");

    // 8. Only an explicit create opens a new terminal; replays and reconnects never do.
    const opens = (await sent("terminal.open")).filter((e) => !e.terminalId);
    assert.deepEqual(opens, [], "nothing created implicitly");
    await page.evaluate(() => window.create());
    await attached("new-1");
    const created = (await sent("terminal.open")).filter((e) => !e.terminalId);
    assert.equal(created.length, 1);
    assert.equal(created[0].projectId, "p1");
    assert.equal((await state()).focus, false);

    // 9. Disabled by the computer: everything input-related disappears and nothing is sent.
    await page.locator(".xterm-screen").tap();
    await clearEvents();
    await page.evaluate(() =>
      window.deliver({ type: "terminal.list.ok", enabled: false, terminals: [] }),
    );
    await page.waitForFunction(() => window.control?.enabled === false);
    await page.keyboard.press("x");
    s = await state();
    assert.equal(s.keys, null, "keys hidden when remote terminals are off");
    assert.equal(s.focus, false);
    assert.deepEqual(await inputs(), []);
    await context.close();
  }

  // A touch fling still running must not outlive what replaces the view: jump to latest, a
  // switch, a new terminal, a reconnect replay, an exit, or remote terminals being turned off.
  for (const size of [
    { width: 320, height: 350 },
    { width: 390, height: 540 },
  ]) {
    for (const action of [
      "jump",
      "switch",
      "create",
      "reconnect",
      "exit",
      "disable",
      "unfinished-drag",
    ]) {
      const label = `${size.width}x${size.height} mid-fling ${action}`;
      await load("phone", size);
      await attached("bravo");
      const bottom = await state();
      await holdFrames();
      await clearEvents();
      if (action === "unfinished-drag") {
        // The finger is still down and moving when the reader jumps to the latest output.
        await finger("touchstart", 40, 0);
        await finger("touchmove", 100, 16);
        await step(2);
        assert(lineOf((await state()).top) < lineOf(bottom.top), `${label}: drag scrolled up`);
      } else {
        await flingUp();
        await step(4);
        const gliding = await state();
        await step(2);
        const moving = await state();
        // Normal inertia is kept: the fling is still carrying the view when the action happens.
        assert(lineOf(moving.top) < lineOf(gliding.top), `${label}: fling is still running`);
      }
      await page.locator(".remote-terminal-latest").waitFor();

      if (action === "jump" || action === "unfinished-drag") {
        await page.locator(".remote-terminal-latest").tap();
        if (action === "unfinished-drag") {
          // The same finger keeps moving fast and lifts: that old drag may not scroll or fling.
          await finger("touchmove", 160, 32);
          await finger("touchmove", 220, 48);
          await finger("touchend", 220, 48);
        }
        await until(() => document.querySelector(".remote-terminal-latest").hidden);
        await stays(bottom.top, label);
        assert.equal((await state()).rows.at(-1), "bravo 79", `${label}: shows the latest`);
      } else if (action === "switch" || action === "create") {
        const target = action === "switch" ? "alpha" : "new-1";
        await page.evaluate(
          (a) => (a === "switch" ? window.select("alpha") : window.create()),
          action,
        );
        await until(
          (id) =>
            window.control?.selected === id &&
            !window.control.opening &&
            document.querySelector(".xterm-rows").textContent.includes(id + " 79"),
          target,
        );
        const expected = bottom.top.replace("bravo", target);
        await stays(expected, label);
        const s = await state();
        assert.equal(s.rows.at(-1), `${target} 79`, `${label}: new terminal shows its latest`);
        assert.equal(s.jump, null, `${label}: new terminal is not left reading`);
      } else if (action === "reconnect") {
        // The reader's place is where the view was when the socket changed.
        await page.evaluate(() => (window.server.hold = true));
        await page.evaluate(() => window.setNet({ online: false }));
        await page.evaluate(() => window.setNet({ online: true, generation: 2 }));
        await page.waitForFunction(() => window.server.held.length === 1, null, { polling: 10 });
        await step(2);
        const place = (await state()).top;
        await page.evaluate(() => window.server.release());
        await until(() => !window.control.opening);
        await step(2);
        assert.equal((await state()).top, place, `${label}: replay restores the reader's place`);
        await stays(place, label);
        assert.notEqual((await state()).jump, null, `${label}: still reading after replay`);
      } else if (action === "exit") {
        await page.evaluate(() =>
          window.deliver({ type: "terminal.exit", terminalId: "bravo", exitCode: 0 }),
        );
        await until(() => window.control?.ended === true);
        await step(2);
        await stays((await state()).top, label);
      } else {
        await page.evaluate(() =>
          window.deliver({ type: "terminal.list.ok", enabled: false, terminals: [] }),
        );
        await until(() => window.control?.enabled === false);
        await step(2);
        // Hidden xterm renders nothing, so a live fling is the only thing that asks for frames.
        assert.equal(await page.evaluate(() => window.pendingFrames()), 0, `${label}: fling ends`);
        // Turned back on: the newest terminal is shown at its latest output and stays there.
        await page.evaluate(() =>
          window.deliver({
            type: "terminal.list.ok",
            enabled: true,
            terminals: window.server.terminals.slice(),
          }),
        );
        await until(
          () =>
            window.control?.selected === "bravo" &&
            !window.control.opening &&
            document.querySelector(".xterm-rows").textContent.includes("bravo 79"),
        );
        await stays(bottom.top, label);
      }
      const s = await state();
      assert.equal(s.focus, false, `${label}: keyboard stays down`);
      assert.deepEqual(await inputs(), [], `${label}: nothing is typed`);
      if (size.width === 320) await layout("phone", size, `mid-fling-${action}`);

      // A new drag after the boundary still scrolls and flings normally.
      if (action === "jump" || action === "switch") {
        const from = lineOf(s.top);
        await flingUp(1000);
        await step(4);
        const early = lineOf((await state()).top);
        await step(120);
        const late = lineOf((await state()).top);
        assert(early < from && late < early, `${label}: a new fling still glides`);
        await stays((await state()).top, `${label} new fling ends`);
      }
      await page.context().close();
    }
  }

  // English phone strings come from the phone's language, not the webview's storage.
  {
    const context = await load("phone", { width: 390, height: 350, lang: "en" });
    await attached("bravo");
    await page.mouse.wheel(0, -400);
    await page.locator(".xterm-screen").hover();
    await page.mouse.wheel(0, -400);
    await page.waitForFunction(() => !document.querySelector(".remote-terminal-latest")?.hidden);
    assert.equal(
      await page.locator('[data-key="keyboard"]').getAttribute("aria-label"),
      "Keyboard",
    );
    assert.equal(
      await page.locator(".remote-terminal-latest").getAttribute("aria-label"),
      "Jump to latest output",
    );
    await layout("phone", { width: 390, height: 350 }, "english");
    await context.close();
  }

  // Standalone web keeps its existing behaviour: header controls, and opening focuses.
  for (const size of [
    { width: 390, height: 640 },
    { width: 1024, height: 640 },
  ]) {
    const context = await load("web", size);
    await page.waitForFunction(() =>
      document.querySelector(".xterm-rows")?.textContent.includes("bravo 79"),
    );
    await frames();
    let s = await state();
    assert.equal(s.focus, true, "standalone page still focuses the terminal it opens");
    assert.equal(await page.locator(".remote-terminal-status").textContent(), "运行中");
    await page.locator('[data-key="ctrl"]').click();
    await page.getByLabel("选择终端").selectOption("alpha");
    await page.waitForFunction(() =>
      document.querySelector(".xterm-rows")?.textContent.includes("alpha 79"),
    );
    s = await state();
    assert.equal(s.ctrl, "false", "standalone switch clears Ctrl too");
    await page.keyboard.press("a");
    assert.deepEqual((await inputs()).at(-1), ["alpha", "a", false]);
    assert.deepEqual(
      (await sent("terminal.open")).filter((e) => !e.terminalId),
      [],
      "standalone never creates implicitly",
    );
    await page.getByRole("button", { name: "新建终端" }).click();
    await page.waitForFunction(() =>
      document.querySelector(".xterm-rows")?.textContent.includes("new-1 79"),
    );
    await layout("web", size, "standalone");
    await context.close();
  }
} catch (error) {
  // Leave the evidence a failing run needs: page errors, traffic and the visible rows.
  const dump = await page
    ?.evaluate(() => ({
      events: window.server?.events,
      control: window.control,
      rows: document.querySelector(".xterm-rows")?.textContent.slice(-200),
    }))
    .catch((e) => String(e));
  console.error(JSON.stringify({ errors, dump }, null, 1).slice(0, 4000));
  throw error;
} finally {
  await browser.close();
  await writeFile(
    path.join(evidence, "metrics.json"),
    JSON.stringify({ metrics, errors, blocked }, null, 2),
  );
}
assert.deepEqual(errors, []);
assert.deepEqual(blocked, []);
console.log(`remote terminal browser checks passed (${metrics.length} layouts) → ${evidence}`);
