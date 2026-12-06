import { expect, mock, test } from "bun:test";
import { BrowserTakeovers, type TakeoverTarget } from "./takeover.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function target() {
  let close: (() => void) | undefined;
  const dispose = mock(() => {});
  const open = mock(() => {});
  const snapshot = deferred<{ url: string; elements: [] }>();
  const resume = mock(() => snapshot.promise);
  const resource: TakeoverTarget = {
    title: "Fixture",
    url: "https://example.test/",
    preview: async () => "jpeg",
    show: open,
    resume,
    dispose,
    closed: (fn) => {
      close = fn;
      return () => {
        close = undefined;
      };
    },
  };
  return { resource, dispose, open, snapshot, resume, close: () => close?.() };
}

test("reservation precedes async opening; button retries observe one resume and a new observation", async () => {
  const jobs = new BrowserTakeovers();
  const browser = target();
  const opening = deferred<TakeoverTarget>();
  const one = jobs.start("s", "s:child", "id", "login", () => opening.promise);
  expect(jobs.waiting("s:child")).toBe(true);
  const same = jobs.start("s", "s:child", "id", "login", () => {
    throw new Error("duplicate");
  });
  expect((await jobs.start("s", "s:child", "other", "login", () => opening.promise)).ok).toBe(
    false,
  );
  opening.resolve(browser.resource);
  expect(await one).toEqual(await same);
  expect((await jobs.status("foreign", "id")).ok).toBe(false);
  expect(await jobs.present("foreign", "id", "return")).toBeNull();
  expect((await jobs.present("s", "id", "status"))?.preview).toBe("jpeg");
  expect(JSON.stringify(await jobs.status("s:child", "id"))).not.toContain("jpeg");
  const waiter = jobs.status("s:child", "id", 5_000);
  const first = jobs.present("s", "id", "return");
  const retry = jobs.present("s", "id", "return");
  expect(browser.resume).toHaveBeenCalledTimes(1);
  browser.snapshot.resolve({ url: "https://example.test/complete", elements: [] });
  expect((await first)?.state).toBe("returned");
  expect(await retry).toEqual(await first);
  expect((await waiter).resumedSnapshot?.url).toContain("complete");
  expect(browser.dispose).toHaveBeenCalledTimes(1);
});

test("close and session deletion cancel pending readers, including during open and resume", async () => {
  const jobs = new BrowserTakeovers();
  const first = target();
  await jobs.start("s", "s", "one", "other", async () => first.resource);
  const returning = jobs.present("s", "one", "return");
  first.close();
  first.snapshot.resolve({ url: "https://example.test/stale", elements: [] });
  expect((await returning)?.state).toBe("cancelled");
  expect((await jobs.status("s", "one")).resumedSnapshot).toBeUndefined();
  const second = target();
  const opening = deferred<TakeoverTarget>();
  const pending = jobs.start("s", "s", "two", "other", () => opening.promise);
  const waiting = jobs.status("s", "two", 5000);
  jobs.forgetSession("s");
  opening.resolve(second.resource);
  expect((await pending).takeover?.state).toBe("cancelled");
  expect((await waiting).takeover?.state).toBe("cancelled");
  expect(second.dispose).toHaveBeenCalledTimes(1);
  expect(await jobs.present("s", "two", "status")).toBeNull();
});

test("a window that loses session ownership during tab opening cannot return the browser", async () => {
  const jobs = new BrowserTakeovers();
  const browser = target();
  const opening = deferred<TakeoverTarget>();
  const started = jobs.start("s", "s", "one", "login", () => opening.promise);
  let current = true;
  const returning = jobs.present("s", "one", "return", () => {
    if (!current) throw new Error("Window changed session");
  });
  current = false;
  opening.resolve(browser.resource);
  await started;
  await expect(returning).rejects.toThrow("Window changed session");
  expect(browser.resume).not.toHaveBeenCalled();
  expect((await jobs.status("s", "one")).takeover?.state).toBe("waiting");
  jobs.cancelSession("s");
});
