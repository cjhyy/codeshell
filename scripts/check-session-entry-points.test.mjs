import assert from "node:assert/strict";
import test from "node:test";
import { compareEntryPoints, productFiles, sentMethods } from "./check-session-entry-points.mjs";

const methods = (source, file = "x.ts") => sentMethods(file, source).map((item) => item.method);

test("a method passed to a call or set on a request object is a sender", () => {
  assert.deepEqual(methods(`rpc("agent/run", { task });`), ["agent/run"]);
  assert.deepEqual(methods(`send(JSON.stringify({ id, method: "agent/cancel", params }));`), [
    "agent/cancel",
  ]);
  assert.deepEqual(methods(`this.request(Methods.Approve, params);`), ["agent/approve"]);
  assert.deepEqual(methods(`rpc(stop ? "agent/cancel" : ("agent/steer" as const), params);`), [
    "agent/cancel",
    "agent/steer",
  ]);
  assert.deepEqual(methods(`const method = stop ? "agent/cancel" : "agent/steer";`), [
    "agent/cancel",
    "agent/steer",
  ]);
  assert.deepEqual(methods(`const x = <A onClick={() => rpc("agent/run", {})} />;`, "x.tsx"), [
    "agent/run",
  ]);
});

test("handing out or calling a shared sender is a sender", () => {
  assert.deepEqual(
    methods(
      `import { injectMobileRunAndAwaitAcceptance } from "s"; f({ injectRun: injectMobileRunAndAwaitAcceptance });`,
    ),
    ["agent/run"],
  );
  assert.deepEqual(methods(`await injectMobileRunAndAwaitAcceptance(bridge, request);`), [
    "agent/run",
  ]);
  assert.deepEqual(methods(`export function injectMobileRunAndAwaitAcceptance() {}`), []);
});

test("reading, comparing and routing a method is not a sender", () => {
  assert.deepEqual(methods(`if (message.method === "agent/run") return;`), []);
  assert.deepEqual(methods(`switch (m) { case "agent/cancel": break; }`), []);
  assert.deepEqual(
    methods(`if (WRITES.has("agent/run") || ["agent/run"].includes("agent/run")) f();`),
    [],
  );
  assert.deepEqual(methods(`const routes = { [Methods.Run]: handle, "agent/run": handle };`), []);
  assert.deepEqual(methods(`// rpc("agent/run") starts a turn`), []);
});

test("an unregistered sender, an extra request and a stale entry are all reported", () => {
  const registry = {
    "a.ts": { why: "the registered sender", sends: { "agent/run": 1 } },
    "gone.ts": { why: "no longer sends anything", sends: { "agent/run": 1 } },
  };
  const run = (line) => ({ method: "agent/run", line });
  assert.deepEqual(compareEntryPoints([["a.ts", [run(3)]]], { "a.ts": registry["a.ts"] }), []);
  assert.deepEqual(
    compareEntryPoints(
      [
        ["a.ts", [run(3), run(9)]],
        ["b.ts", [run(5)]],
      ],
      registry,
    ),
    [
      "a.ts: sends agent/run 2 time(s) (lines 3, 9), registered 1",
      "b.ts: not registered, sends agent/run (line 5)",
      "gone.ts: registered but no longer sends any request",
    ],
  );
  assert.deepEqual(
    compareEntryPoints([["a.ts", [run(3)]]], { "a.ts": { why: "", sends: { "agent/run": 1 } } }),
    ['a.ts: "why" must say what this sender is for'],
  );
});

test("the scan covers every client", () => {
  const files = productFiles();
  for (const prefix of [
    "packages/desktop/src/main/",
    "packages/desktop/src/preload/",
    "packages/desktop/src/renderer/",
    "packages/web/app/",
    "packages/server/src/",
    "packages/pet/src/",
    "packages/tui/src/",
    "packages/session-client/src/",
    "apps/mobile/",
  ]) {
    assert.ok(
      files.some((file) => file.startsWith(prefix)),
      prefix,
    );
  }
  assert.ok(!files.some((file) => /\.test\.|__tests__|__fixtures__/.test(file)));
});
