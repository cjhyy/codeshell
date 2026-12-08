// Regression: valid arrows between consecutive route stations used to hide all other exits.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const html = fs.readFileSync(path.join(__dirname, "desktop-chat.html"), "utf8");
const {nodes, groups, routes, layouts, compactLayouts} = JSON.parse(
  html.match(/<script id="data" type="application\/json">([^<]*)<\/script>/)[1]
);
function assertExits(layout, key, id) {
  const byKey = new Map(layout.nodes.map(([key,id]) => [key,id]));
  const actual = layout.edges.filter(([from]) => from === key)
    .map(([,dest,label]) => [byKey.get(dest),label]);
  assert.deepEqual(actual.sort(), [...nodes[id].next].sort(), id + " at " + key);
}
for (const [size, collection] of Object.entries({desktop:layouts, mobile:compactLayouts})) {
  test(size + " overview splits and rejoins visibly", () => {
    const graph=collection.branches;
    for (const [key, targets] of Object.entries({
      manager:["native","external"], result:["reply","prepare"], launch:["started","failed"],
    })) {
      assert.deepEqual(graph.edges.filter(e=>e[0]===key).map(e=>e[1]).sort(),targets.sort());
      const positions=targets.map(target=>graph.nodes.find(n=>n[0]===target));
      assert.ok(Math.abs(positions[0][2]-positions[1][2]) >= graph.cardWidth);
    }
    assert.deepEqual(graph.edges.filter(e=>e[1]==="result").map(e=>e[0]).sort(),["external","native"]);
    assert.deepEqual(graph.edges.filter(e=>e[1]==="receipt").map(e=>e[0]).sort(),["failed","started"]);
  });
  for (const [name, route] of Object.entries(routes)) {
    test(size + " route " + name + " draws every labeled exit at each visit", () => {
      route.ids.forEach((id,i)=>assertExits(collection[name],String(i),id));
    });
  }
}
test("chapter diagrams draw exits across chapter boundaries", () => {
  for (const group of Object.keys(groups))
    for (const n of Object.values(nodes).filter(n=>n.group===group))
      assertExits(layouts[group],n.id,n.id);
});
