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
  // The owning UI gets the bare receipt: no page picture of the handed-over form.
  expect(Object.keys((await jobs.present("s", "id", "status"))!).sort()).toEqual([
    "id",
    "reason",
    "state",
    "title",
    "url",
  ]);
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

test("the user can cancel a waiting handoff, including one whose tab is gone", async () => {
  const jobs = new BrowserTakeovers();
  const browser = target();
  await jobs.start("s", "s", "id", "login", async () => browser.resource);
  const waiter = jobs.status("s", "id", 5_000);
  expect((await jobs.present("s", "id", "cancel"))?.state).toBe("cancelled");
  expect((await waiter).takeover?.state).toBe("cancelled");
  expect(jobs.waiting("s")).toBe(false);
  expect(browser.dispose).toHaveBeenCalledTimes(1);
  expect(browser.resume).not.toHaveBeenCalled();
});

test("selecting another panel tab ends a panel handoff instead of leaving it waiting", async () => {
  const { BuiltInBrowserHandoffGrants } = await import("./built-in-handoff.js");
  const guest = { id: 42, once: () => guest, removeListener: () => guest } as never;
  const record = (guestId: number) => ({ guest, guestId, bucket: "b", windowId: 7 }) as never;
  const grants = new BuiltInBrowserHandoffGrants({
    guestRecordForId: (id: number) => record(id),
    bucketForSession: () => "b",
    authorizeGuest: () => {},
    releaseGuest: () => {},
  });
  grants.grant({ sessionId: "s", guestId: 42, sourceWindowId: 7, lifetime: "session" });
  const jobs = new BrowserTakeovers();
  const browser = target();
  const resource = {
    ...browser.resource,
    closed: (fn: () => void) => grants.onSelectionEnded("s", 42, fn),
  };
  await jobs.start("s", "s", "id", "login", async () => resource);
  const waiter = jobs.status("s", "id", 5_000);
  grants.grant({ sessionId: "s", guestId: 43, sourceWindowId: 7, lifetime: "session" });
  expect((await waiter).takeover?.state).toBe("cancelled");
  expect(jobs.waiting("s")).toBe(false);
});

test("a handoff never captures the page it hands to the user", async () => {
  const { captureTakeoverTarget } = await import("./takeover-target.js");
  const capturePage = mock(async () => {
    throw new Error("handoff pages must not be captured");
  });
  const contents = {
    getTitle: () => "Sign up",
    getURL: () => "https://signup.example.test/form",
    capturePage,
    isDestroyed: () => false,
    once: () => {},
    removeListener: () => {},
  };
  const resource = captureTakeoverTarget(
    contents as unknown as Parameters<typeof captureTakeoverTarget>[0],
    async () => {},
    async () => ({ url: "https://signup.example.test/form", elements: [] }),
    () => {},
  );
  const jobs = new BrowserTakeovers();
  const started = await jobs.start("s", "s", "form", "verification", async () => resource);
  const presented = await jobs.present("s", "form", "status");
  await jobs.present("s", "form", "cancel");
  expect(capturePage).not.toHaveBeenCalled();
  expect(JSON.stringify([started, presented])).not.toContain("preview");
  expect(presented).toMatchObject({ state: "waiting", title: "Sign up" });
});
