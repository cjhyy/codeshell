// Route between boundary ports through the source-authored swimlanes. Block the
// interiors of activity cards and prefer short runs with few direction changes.
function routeLanes(nodes, edges) {
  const pad = 7;
  const boxes = nodes.map((n) => ({
    l: n.x - n.w / 2 - pad,
    r: n.x + n.w / 2 + pad,
    t: n.y - n.h / 2 - pad,
    b: n.y + n.h / 2 + pad,
  }));
  const coords = (lo, hi, c) => {
    const vals = new Set(nodes.map((n) => n[c]));
    for (const box of boxes) {
      vals.add(box[lo]);
      vals.add(box[hi]);
    }
    const sorted = [...vals].sort((a, b) => a - b),
      grid = [sorted[0] - 12];
    for (let i = 0; i < sorted.length; i++) {
      grid.push(sorted[i]);
      if (i + 1 < sorted.length && sorted[i + 1] - sorted[i] > 20)
        grid.push((sorted[i] + sorted[i + 1]) / 2);
    }
    grid.push(sorted.at(-1) + 12);
    return grid;
  };
  const xs = coords("l", "r", "x"),
    ys = coords("t", "b", "y"),
    nx = xs.length,
    ny = ys.length;
  const blocked = new Uint8Array(nx * ny);
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++)
      blocked[x + nx * y] = boxes.some(
        (b) => xs[x] > b.l && xs[x] < b.r && ys[y] > b.t && ys[y] < b.b,
      );
  const ports = (i) => {
    const b = boxes[i],
      n = nodes[i];
    return [
      [b.l, n.y, 0],
      [b.r, n.y, 0],
      [n.x, b.t, 1],
      [n.x, b.b, 1],
    ].map(([x, y, d]) => {
      const at = xs.indexOf(x) + nx * ys.indexOf(y);
      return {
        at,
        dir: d,
        end: [
          x + (x === b.l ? pad : x === b.r ? -pad : 0),
          y + (y === b.t ? pad : y === b.b ? -pad : 0),
        ],
      };
    });
  };
  function push(heap, row) {
    let i = heap.length;
    heap.push(row);
    while (i) {
      const j = (i - 1) >> 1;
      if (heap[j][0] <= row[0]) break;
      heap[i] = heap[j];
      i = j;
    }
    heap[i] = row;
  }
  function pop(heap) {
    const first = heap[0],
      last = heap.pop();
    if (heap.length) {
      let i = 0;
      while (i * 2 + 1 < heap.length) {
        let j = i * 2 + 1;
        if (j + 1 < heap.length && heap[j + 1][0] < heap[j][0]) j++;
        if (last[0] <= heap[j][0]) break;
        heap[i] = heap[j];
        i = j;
      }
      heap[i] = last;
    }
    return first;
  }
  const frequency = new Map(),
    segment = (a, b) => Math.min(a, b) + "/" + Math.max(a, b);
  return edges.map(([src, dst]) => {
    const start = ports(src),
      end = ports(dst),
      startAt = new Map(start.map((p) => [p.at * 2 + p.dir, p])),
      endAt = new Map(end.map((p) => [p.at * 2 + p.dir, p]));
    const dist = new Float64Array(nx * ny * 2).fill(Infinity),
      prev = new Int32Array(nx * ny * 2).fill(-1),
      heap = [];
    start.forEach((p) => {
      const state = p.at * 2 + p.dir;
      dist[state] = 0;
      push(heap, [0, state]);
    });
    let result = -1;
    while (heap.length) {
      const [cost, s] = pop(heap);
      if (cost !== dist[s]) continue;
      if (endAt.has(s)) {
        result = s;
        break;
      }
      const at = s >> 1,
        x = at % nx,
        y = Math.floor(at / nx),
        d = s % 2;
      for (const [xx, yy, axis] of [
        [x - 1, y, 0],
        [x + 1, y, 0],
        [x, y - 1, 1],
        [x, y + 1, 1],
      ]) {
        if (xx < 0 || xx >= nx || yy < 0 || yy >= ny) continue;
        const next = xx + nx * yy;
        if (blocked[next]) continue;
        const step = Math.abs(xs[xx] - xs[x]) + Math.abs(ys[yy] - ys[y]),
          v = next * 2 + axis;
        const sum =
          cost + step + (axis !== d ? 24 : 0) + (frequency.get(segment(at, next)) || 0) * 3;
        if (sum < dist[v]) {
          dist[v] = sum;
          prev[v] = s;
          push(heap, [sum, v]);
        }
      }
    }
    if (result < 0) throw Error("Cannot route swimlane edge " + src + " → " + dst);
    const states = [];
    for (let s = result; s >= 0; s = prev[s]) states.push(s);
    states.reverse();
    const pts = [startAt.get(states[0]).end];
    states.forEach((s, i) => {
      const at = s >> 1;
      pts.push([xs[at % nx], ys[Math.floor(at / nx)]]);
      if (i) {
        const key = segment(at, states[i - 1] >> 1);
        frequency.set(key, (frequency.get(key) || 0) + 1);
      }
    });
    pts.push(endAt.get(result).end);
    const clean = [];
    for (const p of pts) {
      const a = clean.at(-2),
        b = clean.at(-1);
      if (b && p[0] === b[0] && p[1] === b[1]) continue;
      if (a && ((a[0] === b[0] && b[0] === p[0]) || (a[1] === b[1] && b[1] === p[1]))) clean.pop();
      clean.push(p);
    }
    return clean;
  });
}
if (typeof module !== "undefined" && module.exports) module.exports = routeLanes;
