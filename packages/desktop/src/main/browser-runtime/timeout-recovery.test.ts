import { expect, test } from "bun:test";
import type { BrowserBridge } from "@cjhyy/code-shell-core";
import { BrowserTimeoutRecovery } from "./timeout-recovery.js";

const timeout = '{"ok":false,"code":"TIMEOUT","detail":"driver deadline"}';
const signal = new AbortController().signal;

test("two timeouts reattach once without replaying actions, and the next timeout stops the run", async () => {
  const guard = new BrowserTimeoutRecovery();
  let reconnects = 0;
  let attempts = 0;
  const bridge = {
    recoverTransport: async () => {
      reconnects++;
      return true;
    },
  } as unknown as BrowserBridge;
  const call = () =>
    guard.run("click", bridge, signal, async () => {
      attempts++;
      return timeout;
    });
  expect(await call()).toBe(timeout);
  expect(await call()).toContain("Take a fresh snapshot");
  expect(await call()).toContain("browser_transport_timeout");
  expect(await call()).toContain("browser_transport_timeout");
  expect(reconnects).toBe(1);
  expect(attempts).toBe(3);
});

test("declared waits and separate Runs do not spend the recovery allowance", async () => {
  let reconnects = 0;
  const bridge = {
    recoverTransport: async () => {
      reconnects++;
      return true;
    },
  } as unknown as BrowserBridge;
  const guard = new BrowserTimeoutRecovery();
  for (let i = 0; i < 4; i++)
    expect(await guard.run("waitForLoad", bridge, signal, async () => timeout)).toBe(timeout);
  expect(await guard.run("snapshot", bridge, signal, async () => timeout)).toBe(timeout);
  expect(
    await new BrowserTimeoutRecovery().run("snapshot", bridge, signal, async () => timeout),
  ).toBe(timeout);
  expect(reconnects).toBe(0);
});

test("an aborted run never reattaches", async () => {
  const guard = new BrowserTimeoutRecovery();
  const controller = new AbortController();
  const bridge = {
    recoverTransport: async () => {
      throw new Error("unexpected");
    },
  } as unknown as BrowserBridge;
  expect(await guard.run("snapshot", bridge, controller.signal, async () => timeout)).toBe(timeout);
  expect(
    await guard.run("snapshot", bridge, controller.signal, async () => {
      controller.abort();
      return timeout;
    }),
  ).toBe(timeout);
});

test("an action nobody awaits any more neither spends the allowance nor blocks its Run", async () => {
  const guard = new BrowserTimeoutRecovery();
  let request = new AbortController();
  let reconnects = 0;
  const bridge = {
    recoverTransport: async (run: AbortSignal) => {
      reconnects++;
      request.abort();
      return !run.aborted;
    },
  } as unknown as BrowserBridge;
  const click = (next: () => Promise<string>) =>
    guard.run("click", bridge, signal, next, request.signal);
  for (let i = 0; i < 4; i++) {
    request = new AbortController();
    const ended = async () => {
      request.abort();
      return timeout;
    };
    expect(await click(ended)).toBe(timeout);
  }
  expect(reconnects).toBe(0);

  // Ended during the reconnect: the target is restored for the rest of the Run.
  request = new AbortController();
  expect(await click(async () => timeout)).toBe(timeout);
  expect(await click(async () => timeout)).toContain("Take a fresh snapshot");
  expect(reconnects).toBe(1);
  request = new AbortController();
  expect(await click(async () => '{"ok":true}')).toBe('{"ok":true}');
});
