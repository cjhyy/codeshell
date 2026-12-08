const assert = require("node:assert/strict"),
  compile = require("./control.cjs");
const fixture = [
  "function run(items, opt) {",
  " outer: for (let i=0;i<items.length;i++){",
  "   try {",
  "     if (i === 0) continue outer;",
  "     if (items[i]) return opt?.go?.(work(i));",
  "     break outer;",
  "   } finally { cleanup(i); }",
  " }",
  " fallback();",
  "}",
  "const twice = v => v * 2;",
  "class Counter { value = getValue(); static label = label(); }",
  "function choose(v){switch(v){case 1: first(); case 2: second();break;default: third();}}",
].join("\n");
const graphs = compile("fixture.ts", fixture, { calls: [], modules: [], refs: [] });
const findGraph = (name) => graphs.find(([info]) => info[0] === name);
const [_, nodes, edges] = findGraph("run");
const targets = (rows, i) => rows.filter((e) => e[0] === i).map((e) => [e[1], e[2]]);
function reachable(start, end, stop = new Set()) {
  const todo = [start],
    seen = new Set();
  while (todo.length) {
    const i = todo.pop();
    if (i === end) return true;
    if (seen.has(i) || stop.has(i)) continue;
    seen.add(i);
    todo.push(...targets(edges, i).map((e) => e[0]));
  }
  return false;
}
for (const kind of ["continue", "break", "return"]) {
  const i = nodes.findIndex((n) => n[0] === kind),
    [[dest]] = targets(edges, i);
  assert.equal(nodes[dest][0], "finally", kind + " must run cleanup");
  const [[action]] = targets(edges, dest);
  assert.equal(nodes[action][3], "cleanup");
  assert.deepEqual(
    targets(edges, i).map((x) => x[0]),
    [dest],
  );
}
const gates = nodes.flatMap((n, i) => (n[3] === "可选链" ? [i] : [])),
  nested = nodes.findIndex((n) => n[3] === "work");
assert.equal(gates.length, 2);
for (const g of gates) {
  const yes = targets(edges, g).find((x) => x[1] === "有值")[0],
    no = targets(edges, g).find((x) => x[1] === "空值")[0];
  assert(reachable(yes, nested));
  assert(!reachable(no, nested));
}
const cont = nodes.findIndex((n) => n[0] === "continue"),
  update = nodes.findIndex((n) => n[3] === "更新循环变量");
assert(reachable(cont, update));
assert(
  findGraph("twice")[1].some((n) => n[0] === "return" && fixture.slice(n[1], n[2]) === "v * 2"),
);
assert(findGraph("Counter.value · 字段初始化")[1].some((n) => n[3] === "getValue"));
assert(!graphs[0][1].some((n) => n[3] === "getValue"));
assert(graphs[0][1].some((n) => n[3] === "label"));
const [, ns, es] = findGraph("choose"),
  first = ns.findIndex((n) => n[3] === "first"),
  second = ns.findIndex((n) => n[3] === "second");
const [[afterFirst]] = targets(es, first);
assert.equal(targets(es, afterFirst)[0][0], second);
console.log(
  "Verified finally exits, labeled jumps, optional calls, implicit return, class fields and switch fallthrough.",
);
