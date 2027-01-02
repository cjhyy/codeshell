import assert from "node:assert/strict";
import test from "node:test";
import {
  compareClients,
  compareKinds,
  definedMethods,
  inspectClient,
} from "./check-session-clients.mjs";

const look = (source, file = "x.ts") => inspectClient(file, source);

test("a request method is known by its params and result; a notification is not one", () => {
  const source = `const all = {
    "session-v2/a": { params: z.x(), result: z.y() },
    "session-v2/b": helper(id),
    "session-v2/c": z.strictObject({}),
  };`;
  assert.deepEqual(definedMethods("x.ts", source), ["session-v2/a", "session-v2/b"]);
  assert.equal(compareKinds(["session-v2/brand/new"])[0].includes("read or a write"), true);
});

test("naming a write counts, also through a constant; types and comparisons do not", () => {
  const stop = "session-v2/sessions/stop";
  assert.deepEqual(look(`rpc("${stop}", p);`).writes, { [stop]: 1 });
  assert.deepEqual(look(`const stop = "${stop}";`).writes, { [stop]: 1 });
  assert.deepEqual(look(`type S = Params<"${stop}">; if (m === "${stop}") f();`).writes, {});
  assert.deepEqual(look(`rpc("session-v2/items/read", p);`).writes, {});
  assert.deepEqual(look("rpc(`session-v2/sessions/${name}`, p);").writes, { "built name": 1 });
  assert.deepEqual(look(`rpc("agent/" + name, p);`).writes, { "built name": 1 });
});

test("older window commands and engine names are counted", () => {
  const found = look(`window.codeshell.run(x); window.codeshell.log("run");
    if (kind === "codex") a(); switch (k) { case "claude-code": } const label = { codex: 1 };`);
  assert.deepEqual(found.bridge, { run: 1 });
  assert.equal(found.engines, 2);
});

test("a write from a catch, a timer or a loop is a repeat; a plain handler is not", () => {
  const send = `rpc("session-v2/sessions/submitInput", p)`;
  const where = (source) => look(source).repeats.map((item) => item.where);
  assert.deepEqual(where(`try { f(); } catch { ${send}; }`), ["catch"]);
  assert.deepEqual(where(`f().catch(() => ${send});`), ["catch"]);
  assert.deepEqual(where(`setTimeout(() => { ${send}; }, 5);`), ["timer"]);
  assert.deepEqual(where(`for (;;) { await ${send}; }`), ["loop"]);
  assert.deepEqual(where(`async function s() { try { await ${send}; } catch {} }`), []);
  assert.deepEqual(where(`const onClick = () => ${send};`), []);
});

test("growth, unrecorded drops and unexplained repeats are all reported", () => {
  const now = (engines, repeats = []) => ({ writes: {}, bridge: { run: 1 }, engines, repeats });
  const registry = { "a.ts": { bridge: { run: 1 }, engines: 2 } };
  assert.deepEqual(compareClients([["a.ts", now(2)]], registry), []);
  assert.equal(compareClients([["a.ts", now(3)]], registry).length, 1);
  assert.equal(compareClients([["a.ts", now(1)]], registry).length, 1);
  assert.equal(
    compareClients(
      [
        ["new.ts", now(0)],
        ["a.ts", now(2)],
      ],
      registry,
    ).length,
    1,
  );
  const again = [{ name: "codeshell.run", where: "loop", line: 4 }];
  assert.equal(compareClients([["a.ts", now(2, again)]], registry).length, 1);
  const explained = {
    "a.ts": { ...registry["a.ts"], repeats: { "codeshell.run": "Each pass sends another one." } },
  };
  assert.deepEqual(compareClients([["a.ts", now(2, again)]], explained), []);
  assert.equal(compareClients([["a.ts", now(2)]], explained).length, 1);
});
