// Shared geometry for the exported map and the interactive function expansions.
function flowLayout(nodes, edges, fixed, rankdir = "LR", detail = false) {
  const w = detail ? 224 : 176,
    h = detail ? 56 : 60;
  if (fixed) {
    const ns = fixed.map(([c, r]) => ({ x: 102 + c * 211, y: 64 + r * 94, w, h }));
    const route = typeof routeLanes === "function" ? routeLanes : require("./ortho.cjs");
    return {
      ns,
      es: route(ns, edges),
      w: Math.max(...ns.map((n) => n.x)) + w / 2 + 16,
      h: Math.max(...ns.map((n) => n.y)) + h / 2 + 14,
    };
  }
  if (detail && nodes.length > 100) {
    // The spine follows executable edges first. Long branches and back edges have side tracks.
    const order = [],
      seen = new Set(),
      out = new Map();
    edges.forEach(([a, b, label]) => {
      if (!out.has(a)) out.set(a, []);
      out.get(a).push([b, label]);
    });
    const start = nodes.findIndex((n) => n.k === "entry"),
      stack = [Math.max(start, 0)];
    while (stack.length) {
      const i = stack.pop();
      if (seen.has(i)) continue;
      seen.add(i);
      order.push(i);
      for (const [j] of [...(out.get(i) || [])].reverse()) stack.push(j);
    }
    nodes.forEach((_, i) => {
      if (!seen.has(i)) order.push(i);
    });
    const rank = new Map(order.map((id, i) => [id, i]));
    const ns = nodes.map((_, i) => ({ x: 244, y: 48 + rank.get(i) * 82, w, h }));
    const es = edges.map(([a, b], j) => {
      const A = ns[a],
        B = ns[b];
      if (rank.get(b) === rank.get(a) + 1)
        return [
          [A.x, A.y + h / 2],
          [B.x, B.y - h / 2],
        ];
      const d = rank.get(b) > rank.get(a) ? 1 : -1,
        x = A.x + d * (w / 2 + 18 + (j % 11) * 8);
      return [
        [A.x + (d * w) / 2, A.y],
        [x, A.y],
        [x, B.y],
        [B.x + (d * w) / 2, B.y],
      ];
    });
    return { ns, es, w: 495, h: order.length * 82 + 30 };
  }
  const dg = typeof dagre !== "undefined" ? dagre : require("./vendor/dagre-1.1.5.min.cjs");
  const g = new dg.graphlib.Graph({ multigraph: true })
    .setGraph({
      rankdir,
      ranksep: detail ? 42 : 55,
      nodesep: detail ? 34 : 44,
      marginx: 16,
      marginy: 16,
      ranker: "longest-path",
    })
    .setDefaultEdgeLabel(() => ({}));
  nodes.forEach((n, i) => g.setNode(String(i), { width: w, height: h }));
  edges.forEach(([a, b, label], j) =>
    g.setEdge(String(a), String(b), { weight: label === "可能抛错" ? 0.15 : 1 }, String(j)),
  );
  dg.layout(g);
  return {
    ns: nodes.map((_, i) => {
      const n = g.node(String(i));
      return { x: n.x, y: n.y, w, h };
    }),
    es: edges.map(([a, b], j) =>
      g.edge(String(a), String(b), String(j)).points.map((p) => [p.x, p.y]),
    ),
    w: g.graph().width,
    h: g.graph().height,
  };
}
if (typeof module !== "undefined" && module.exports) module.exports = flowLayout;
