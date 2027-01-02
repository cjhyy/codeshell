import { expect, test } from "bun:test";
import { RetiredRuntimes } from "./retired-runtimes.js";

function fixture() {
  const idle = { live: true, running: false, runActive: false, queuedAtTerminal: 0 };
  let view: typeof idle | undefined = { ...idle };
  const stopped: string[] = [];
  const failures: unknown[] = [];
  let fail: Error | undefined;
  const retired = new RetiredRuntimes({
    view: () => view,
    async stop(id) {
      stopped.push(id);
      if (fail) throw fail;
      view = undefined;
    },
    failed: (_id, error) => failures.push(error),
  });
  return {
    retired,
    stopped,
    failures,
    set: (next: Partial<typeof idle>) => (view = { ...idle, ...next }),
    refuse: (error: Error) => (fail = error),
  };
}

test("a saved native model retires an idle runtime, another external model does not", async () => {
  const f = fixture();
  await f.retired.modelSaved("s", "codex/gpt-6.4");
  await f.retired.modelSaved("s", undefined);
  expect(f.stopped).toEqual([]);
  await f.retired.modelSaved("s", "native-model");
  expect(f.stopped).toEqual(["s"]);
  // Nothing left to stop.
  await f.retired.modelSaved("s", "native-model");
  expect(f.stopped).toEqual(["s"]);
});

test("the running turn and what it already took finish first", async () => {
  const f = fixture();
  f.set({ running: true, runActive: true });
  await f.retired.modelSaved("s", "native-model");
  f.set({ queuedAtTerminal: 1 });
  await f.retired.changed("s");
  expect(f.stopped).toEqual([]);
  f.set({});
  await Promise.all([f.retired.changed("s"), f.retired.changed("s")]);
  expect(f.stopped).toEqual(["s"]);
});

test("going back to an external model while the turn runs keeps the runtime", async () => {
  const f = fixture();
  f.set({ running: true });
  await f.retired.modelSaved("s", "native-model");
  await f.retired.modelSaved("s", "codex/gpt-6.4");
  f.set({});
  await f.retired.changed("s");
  expect(f.stopped).toEqual([]);
});

test("a failed stop is reported once and never fails the saved setting", async () => {
  const f = fixture();
  f.refuse(Error("stuck"));
  await f.retired.modelSaved("s", "native-model");
  await f.retired.changed("s");
  expect(f.stopped).toEqual(["s"]);
  expect(f.failures).toHaveLength(1);
});
