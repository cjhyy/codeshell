import { expect, test } from "bun:test";
import { mimiStartup } from "./mimi-startup.js";

test("concurrent consumers retry only the failed Mimi startup step", async () => {
  const calls: string[] = [];
  let online = false;
  const start = mimiStartup(new AbortController().signal, [
    () => calls.push("subscribe"),
    async () => {
      calls.push("projection");
      if (!online) throw Error("Host unavailable");
    },
    () => calls.push("ready"),
  ]);
  const first = start();
  expect(start()).toBe(first);
  await expect(first).rejects.toThrow("Host unavailable");
  online = true;
  await Promise.all([start(), start()]);
  await start();
  expect(calls).toEqual(["subscribe", "projection", "projection", "ready"]);
});

test("a late Host reply cannot restart Mimi during desktop shutdown", async () => {
  const stop = new AbortController();
  const pending = Promise.withResolvers<void>();
  let ready = false;
  const start = mimiStartup(stop.signal, [
    () => pending.promise,
    () => {
      ready = true;
    },
  ]);
  const result = start();
  await Promise.resolve();
  stop.abort(Error("shutdown"));
  pending.resolve();
  await expect(result).rejects.toThrow("shutdown");
  await expect(start()).rejects.toThrow("shutdown");
  expect(ready).toBe(false);
});
