(async function () {
  "use strict";
  const $ = (id) => document.getElementById(id),
    svg = $("board"),
    world = $("world"),
    panel = $("inspector");
  const esc = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
    );
  async function unpack(raw) {
    const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    return new Response(
      new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
    ).json();
  }
  const data = await unpack($("sceneData").textContent),
    scenes = new Map(data.all.map((s) => [s.id, s]));
  const compressed = new Map(),
    requests = new Map(),
    records = new Map();
  globalThis.flowReceive = (key, raw) => compressed.set(key, raw);
  globalThis.atlasReceive = (map) => Object.entries(map).forEach(([k, v]) => compressed.set(k, v));
  function fetchScript(path) {
    if (!requests.has(path)) {
      requests.set(
        path,
        new Promise((resolve, reject) => {
          const tag = document.createElement("script");
          tag.src = path;
          tag.onload = () => {
            tag.remove();
            resolve();
          };
          tag.onerror = () => {
            tag.remove();
            requests.delete(path);
            reject(Error("读取失败 " + path));
          };
          document.head.append(tag);
        }),
      );
    }
    return requests.get(path);
  }
  async function read(key, script = "flow-data/" + key + ".js") {
    const embedded = document.getElementById("packed-" + key);
    if (embedded) {
      if (!records.has(key)) records.set(key, unpack(embedded.textContent));
      const result = records.get(key);
      if (records.size > 72) records.delete(records.keys().next().value);
      return result;
    }
    if (records.has(key)) return records.get(key);
    await fetchScript(script);
    if (!compressed.has(key)) throw Error("缺少离线数据 " + key);
    const result = unpack(compressed.get(key));
    records.set(key, result);
    if (records.size > 72) records.delete(records.keys().next().value);
    return result;
  }
  let catalogs, catWork;
  const tables = [new Map(), new Map()];
  async function catalog() {
    if (!catWork)
      catWork = Promise.all(
        [0, 1].map(async (r) => {
          const rows = await read("functions" + r);
          if (data.native) rows.push(...(await read("native-functions" + r)));
          for (const row of rows) {
            if (!tables[r].has(row[0])) tables[r].set(row[0], []);
            tables[r].get(row[0])[row[1]] = row;
          }
          return rows;
        }),
      ).then((cs) => (catalogs = cs));
    return catWork;
  }
  const fnKey = (r, f, i) => "fn-" + [r, f, i].join("-");
  function lineOf(starts, offset) {
    let lo = 0,
      hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid;
    }
    return lo + 1;
  }
  const kindName = {
    entry: "进入",
    end: "结束",
    condition: "判断",
    step: "执行",
    branch: "分支",
    return: "返回",
    throw: "抛出",
    new: "构造",
    call: "调用",
    storage: "存储 / 回执",
    error: "异常",
    await: "等待",
    yield: "产出",
    loop: "循环",
    switch: "分派",
    catch: "捕获",
    finally: "清理",
    break: "跳出",
    continue: "继续",
    callback: "定义回调",
    field: "实例字段",
    load: "模块依赖",
    jsx: "创建组件元素",
  };
  function compact(s, n) {
    let width = 0,
      out = "";
    for (const c of String(s).replace(/\s+/g, " ")) {
      width += c.charCodeAt(0) > 255 ? 1 : 0.56;
      if (width > n) return out + "…";
      out += c;
    }
    return out;
  }
  function nodeLines(text, w) {
    const whole = String(text).replace(/\s+/g, " "),
      a = compact(whole, w);
    if (!a.endsWith("…")) return [a];
    const prefix = a.slice(0, -1);
    return [prefix, compact(whole.slice(prefix.length).trim(), w)];
  }
  function sourceTag(n, w) {
    const path = data.files[n.s[0]][n.s[1]].split("/").pop(),
      suffix = ":" + n.s[2];
    return compact(path, w - suffix.length * 0.57) + suffix;
  }
  const states = [],
    extra = [],
    baseRight = Math.max(...data.all.map((s) => s.x + s.w));
  let expandX = baseRight + 160;
  let current,
    selected = -1,
    tx = 0,
    ty = 0,
    k = 1,
    mode = "stories",
    limit = 80,
    frame = 0,
    version = 0,
    navVersion = 0,
    noticeTimer;
  const combined = () => data.all.concat(extra);
  function message(t) {
    $("message").textContent = t;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => ($("message").textContent = ""), 3500);
  }
  function fail(e) {
    console.error(e);
    message(e.message || String(e));
  }
  function size() {
    return [svg.clientWidth, svg.clientHeight];
  }
  function queue() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
  }
  const outlines = { condition: 1, branch: 1, switch: 1, loop: 1 };
  function shape(n, w, h) {
    if (outlines[n.k])
      return (
        '<path class="shape" d="M12 0H' +
        (w - 12) +
        "L" +
        w +
        " " +
        h / 2 +
        "L" +
        (w - 12) +
        " " +
        h +
        "H12L0 " +
        h / 2 +
        'Z"/>'
      );
    return (
      '<rect class="shape" width="' +
      w +
      '" height="' +
      h +
      '" rx="' +
      (["entry", "end", "return", "throw", "error"].includes(n.k) ? h / 2 : 8) +
      '"/>'
    );
  }
  function anchor(s, i) {
    const p = s.geo.ns[i];
    return [s.x + 18 + p.x, s.y + 44 + p.y];
  }
  function mid(pts) {
    let length = -1,
      result = pts[0];
    for (let j = 1; j < pts.length; j++) {
      const [a, b] = [pts[j - 1], pts[j]],
        weight = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (weight > length) {
        length = weight;
        result = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      }
    }
    return result;
  }
  function edge(pts, label, cl = "", show = true) {
    let out =
      '<polyline class="edge ' + cl + '" points="' + pts.map((p) => p.join(",")).join(" ") + '"/>';
    if (show && label) {
      const [x, y] = mid(pts);
      out +=
        '<text class="edge-label" text-anchor="middle" x="' +
        x +
        '" y="' +
        (y - 5) +
        '">' +
        esc(label) +
        "</text>";
    }
    return out;
  }
  function render() {
    const [W, H] = size(),
      l = -tx / k - 90,
      t = -ty / k - 75,
      r = (W - tx) / k + 90,
      b = (H - ty) / k + 75;
    const visible = (x, y, w, h) => x <= r && y <= b && x + w >= l && y + h >= t;
    let markup = "";
    for (const z of data.zones) {
      if (visible(z.x, z.y, z.w, 44))
        markup +=
          '<text class="zone-title" x="' +
          z.x +
          '" y="' +
          (z.y + 22) +
          '" font-size="' +
          Math.min(140, Math.max(24, 12 / k)) +
          '">' +
          esc(z.t) +
          "</text>";
    }
    const bridges = [];
    const activeLinks = data.links.filter(
      (q) =>
        (q[0] === current?.id && q[1] === selected) || (q[2] === current?.id && q[3] === selected),
    );
    for (const [a, i, d, j, label] of activeLinks) {
      const A = anchor(scenes.get(a), i),
        B = anchor(scenes.get(d), j),
        m = (A[0] + B[0]) / 2;
      if (activeLinks.length < 12)
        bridges.push(
          edge(
            [
              [A[0], A[1] + 30],
              [A[0], A[1] + 44],
              [B[0], B[1] - 44],
              [B[0], B[1] - 30],
            ],
            label,
            "bridge",
            false,
          ),
        );
    }
    for (const s of combined()) {
      if (!visible(s.x, s.y, s.w, s.h)) continue;
      const isCurrent = s === current;
      markup +=
        '<g class="scene ' +
        (isCurrent ? "current" : "") +
        '" data-s="' +
        esc(s.id) +
        '" transform="translate(' +
        s.x +
        " " +
        s.y +
        ')"><rect class="boundary" width="' +
        s.w +
        '" height="' +
        s.h +
        '" rx="14"/>';
      markup +=
        '<text class="scene-title" x="18" y="29" data-focus="' +
        esc(s.id) +
        '">' +
        esc(compact(s.t, Math.min(58, (s.w - 36) / 20))) +
        '</text><g transform="translate(18 44)">';
      const ox = s.x + 18,
        oy = s.y + 44,
        lod = k < 0.115 && !isCurrent;
      if (lod) {
        const paths = s.geo.es.map((pts) => "M" + pts.map((p) => p.join(",")).join("L")).join("");
        markup += '<path d="' + paths + '" fill="none" stroke="#749b9b" stroke-width="3"/>';
        for (const p of s.geo.ns)
          markup +=
            '<rect x="' +
            (p.x - p.w / 2) +
            '" y="' +
            (p.y - p.h / 2) +
            '" width="' +
            p.w +
            '" height="' +
            p.h +
            '" rx="9" fill="#c4dcd7"/>';
      } else {
        s.e.forEach(([a, b, label, tag], j) => {
          const pts = s.geo.es[j];
          if (!pts?.length) return;
          const seen = pts.some((p, m) => {
            const prev = pts[Math.max(m - 1, 0)];
            return visible(
              ox + Math.min(p[0], prev[0]),
              oy + Math.min(p[1], prev[1]),
              Math.abs(p[0] - prev[0]),
              Math.abs(p[1] - prev[1]),
            );
          });
          if (seen)
            markup += edge(
              pts,
              label,
              (tag || "") + (isCurrent && (a === selected || b === selected) ? " active" : ""),
              k > 0.28,
            );
        });
        s.n.forEach((n, j) => {
          const g = s.geo.ns[j],
            x = g.x - g.w / 2,
            y = g.y - g.h / 2;
          if (!visible(ox + x, oy + y, g.w, g.h)) return;
          const sub = s.body
            ? (kindName[n.k] || n.k) + " · L" + n.s[2]
            : sourceTag(n, (g.w - 26) / 10.5);
          markup +=
            '<g class="graph-node ' +
            esc(n.k) +
            (isCurrent && j === selected ? " selected" : "") +
            '" data-i="' +
            j +
            '" role="button" tabindex="' +
            (k > 0.3 ? "0" : "-1") +
            '" aria-label="' +
            esc(n.t) +
            '" transform="translate(' +
            x +
            " " +
            y +
            ')"><title>' +
            esc(n.t + " · " + sub) +
            "</title>" +
            shape(n, g.w, g.h);
          if (k > 0.15) {
            const rows = nodeLines(n.t, (g.w - 26) / 15),
              y0 = rows.length > 1 ? 18 : g.h / 2 - 2;
            rows.forEach((row, z) => {
              markup +=
                '<text class="node-title" x="13" y="' + (y0 + z * 16) + '">' + esc(row) + "</text>";
            });
            markup += '<text class="node-sub" x="13" y="' + (g.h - 8) + '">' + esc(sub) + "</text>";
          }
          markup += "</g>";
        });
      }
      markup += "</g></g>";
    }
    world.setAttribute("transform", "translate(" + tx + " " + ty + ") scale(" + k + ")");
    world.innerHTML = markup + bridges.join("");
    $("zoom").value = Math.round(k * 100) + "%";
  }
  function center(x, y, scale, forNode = false) {
    const [w, h] = size();
    k = Math.max(0.001, Math.min(2.8, scale));
    const dock = forNode && !panel.hidden ? (w < 650 ? 0 : Math.min(395, w * 0.36)) : 0;
    tx = (w - dock) / 2 - x * k;
    ty = (forNode && !panel.hidden && w < 650 ? h * 0.29 : h * 0.51) - y * k;
    queue();
  }
  function fit(s) {
    const [w, h] = size(),
      scale = Math.min((w - 32) / s.w, (h - 110) / s.h, 1.25);
    if (scale < 0.39) {
      const id = s.entry ?? s.n.findIndex((n) => n.k === "entry");
      const [x, y] = anchor(s, Math.max(0, id));
      center(x, y, Math.min(0.9, (w - 36) / 210));
    } else center(s.x + s.w / 2, s.y + s.h / 2, scale);
  }
  function fitFull(s) {
    const [w, h] = size();
    center(s.x + s.w / 2, s.y + s.h / 2, Math.min((w - 30) / s.w, (h - 110) / s.h, 1.35));
  }
  function setHash(s, i) {
    const q = new URLSearchParams(
      s.body ? { r: s.body[0], f: s.body[1], b: s.body[2] } : { s: s.id },
    );
    if (s.expression) {
      q.set("x", s.expression[0]);
      q.set("y", s.expression[1]);
    }
    if (i >= 0) q.set("n", i);
    history.replaceState(null, "", "#" + q.toString());
  }
  function show(s, i = -1, remember = true, move = true) {
    if (!s) return;
    if (i >= s.n.length) i = -1;
    if (remember && current && (current !== s || selected !== i))
      states.push([current, selected, k, tx, ty]);
    current = s;
    selected = i;
    version++;
    $("current").textContent = s.t;
    $("scope").textContent = s.expression ? "表达式求值" : s.body ? "函数控制流" : s.g;
    $("back").disabled = !states.length;
    document.body.classList.remove("nav-open");
    setHash(s, i);
    panel.hidden = i < 0;
    if (i < 0) {
      if (move) fit(s);
    } else {
      inspect(s, i, version).catch(fail);
      if (move) {
        const [x, y] = anchor(s, i);
        center(x, y, Math.max(0.83, Math.min(1.16, k)), true);
      }
    }
    $("nav")
      .querySelectorAll(".sel")
      .forEach((el) => el.classList.remove("sel"));
    for (const el of $("nav").querySelectorAll("[data-scene]"))
      if (el.dataset.scene === s.id) el.classList.add("sel");
    queue();
  }
  function back() {
    const prev = states.pop();
    if (!prev) {
      if (selected >= 0) show(current, -1, false);
      return;
    }
    show(prev[0], prev[1], false, false);
    [k, tx, ty] = prev.slice(2);
    queue();
  }
  function btn(text, attrs, cls = "") {
    return "<button " + attrs + (cls ? ' class="' + cls + '"' : "") + ">" + esc(text) + "</button>";
  }
  const docPaths = ["codeshell", "codeshell-services"];
  function sourceOf(s, i) {
    return s.n[i].s;
  }
  function snippet(lines, ln, end) {
    const last = Math.min(lines.length, Math.max(ln + 3, Math.min(end + 1, ln + 13)));
    let html = '<div class="source">';
    for (let j = Math.max(1, ln - 2); j <= last; j++)
      html +=
        '<div class="' +
        (j >= ln && j <= end ? "hot" : "") +
        '"><b>' +
        j +
        "  </b>" +
        esc(lines[j - 1]) +
        "</div>";
    return html + "</div>";
  }
  function nearby(rows, starts, source, line, col) {
    const start = starts[line - 1] ?? 0,
      end = starts[line] ?? source.length + 1,
      offset = start + Math.max(col - 1, source.slice(start, end).search(/\S/), 0);
    const same = rows.filter((q) => q[1] && q[3] >= start && q[3] < end && q[3] <= offset + 96);
    const contained = rows.filter((q) => q[3] <= offset && q[4] > offset);
    // For a declaration line before a multiline lambda, prefer the declared body.
    const declared = same
      .filter((q) => q[4] >= end && !q[2].includes("回调"))
      .sort((a, b) => a[3] - b[3])[0];
    return declared || contained.sort((a, b) => a[4] - a[3] - (b[4] - b[3]))[0] || rows[0];
  }
  function targetRow(r, file, target) {
    if (!target) return null;
    if (target.length === 3 && target[1] === 0) return tables[r].get(target[0])?.[0];
    if (target.length === 1) return tables[r].get(file)?.[target[0]];
    const [f, line, col] = target,
      rows = tables[r].get(f);
    return rows?.find((v) => v[5].some((a) => a[0] === line && a[1] === col));
  }
  async function inspect(s, i, token) {
    const n = s.n[i],
      [r, f, l, col] = sourceOf(s, i),
      path = data.files[r][f];
    const outgoing = s.e.filter((e) => e[0] === i),
      exits = data.links.filter((q) => q[0] === s.id && q[1] === i);
    panel.innerHTML =
      btn("×", 'class="dismiss" aria-label="关闭详情" data-close') +
      "<h2>" +
      esc(n.t) +
      '</h2><div class="source-id">' +
      esc(docPaths[r] + "/" + path + " · L" + l + ":" + col) +
      "</div>" +
      (n.ex ? "<p>" + esc(n.ex) + "</p>" : "") +
      (outgoing.length
        ? '<h3>下一步</h3><div class="tools">' +
          outgoing
            .map(([a, b, label]) =>
              btn((label ? label + " → " : "→ ") + compact(s.n[b].t, 28), 'data-next="' + b + '"'),
            )
            .join("") +
          "</div>"
        : "") +
      (exits.length
        ? '<h3>关联流程</h3><div class="tools">' +
          exits
            .map((q) =>
              btn(
                q[4] + " → " + scenes.get(q[2]).t,
                'data-bridge="' + esc(q[2]) + '" data-node="' + q[3] + '"',
              ),
            )
            .join("") +
          "</div>"
        : "") +
      '<div id="evidence">正在读取源码…</div>';
    panel.querySelector("[data-close]").className = "dismiss";
    panel.scrollTop = 0;
    await catalog();
    if (token !== version) return;
    const rows = tables[r].get(f);
    let lines,
      flowTools = "",
      exact = "",
      end = l;
    if (rows) {
      const [src, starts, graphs] = await read("g" + r + "-" + f);
      if (token !== version) return;
      lines = src.split(/\r?\n/);
      if (s.body) {
        const raw = s.expression ? n.op : graphs[s.body[2]][0][n.raw],
          resolved = targetRow(r, f, raw[4]);
        end = lineOf(starts, Math.max(raw[1], raw[2] - 1));
        exact = src.slice(raw[1], raw[2]);
        if (resolved)
          flowTools = btn(
            ({
              callback: "展开回调定义",
              field: "展开实例字段初始化",
              jsx: "打开组件实现",
              load: "打开模块初始化",
            }[raw[0]] || "进入被调函数") +
              " → " +
              compact(resolved[2], 32),
            'data-fn="' + [r, resolved[0], resolved[1]] + '"',
            "primary",
          );
        else if (raw[4]?.length === 3) {
          const [tf, rawLine, rawCol] = raw[4],
            tl = rawLine || 1,
            tc = rawCol || 1;
          flowTools = btn(
            (rawLine ? "查看调用目标声明" : "查看模块入口") + " · L" + tl,
            'data-decl="' + [r, tf, tl, tc] + '"',
          );
        } else if (raw[0] === "call" || raw[0] === "new") {
          flowTools = "<p>此调用由运行时绑定，或目标位于仓库之外。</p>";
        }
        if (!s.expression && raw[2] > raw[1] && /\.[cm]?[jt]sx?$/.test(path)) {
          flowTools += btn(
            "按求值顺序展开表达式",
            'data-expression="' + [...s.body, raw[1], raw[2]] + '"',
          );
        }
      } else {
        const match = n.into ? rows[n.into[2]] : nearby(rows, starts, src, l, col);
        flowTools = btn(
          "展开函数流程 → " + compact(match[2], 32),
          'data-fn="' +
            [r, f, match[1]] +
            '" data-line="' +
            l +
            '" ' +
            (n.into ? 'data-position="' + n.into[3] + '"' : ""),
          "primary",
        );
      }
    } else {
      const detail = await read("f" + r + "-" + f, "data/f" + r + "-" + Math.floor(f / 32) + ".js");
      if (token !== version) return;
      lines = typeof detail.text === "string" ? detail.text.split(/\r?\n/) : [n.code || ""];
    }
    if (token !== version) return;
    const callerActions = [];
    if (s.body && ["end", "return", "error", "throw"].includes(n.k)) {
      const call = data.links.filter((q) => q[2] === s.id && q[4] === "调用").at(-1);
      if (call) {
        const origin = scenes.get(call[0]);
        callerActions.push(
          btn(
            "返回调用处 " + origin.t,
            'data-bridge="' + esc(call[0]) + '" data-node="' + call[1] + '"',
          ),
        );
      }
    }
    $("evidence").innerHTML =
      '<div class="tools">' +
      flowTools +
      callerActions.join("") +
      "</div><h3>源码</h3>" +
      snippet(lines, l, end) +
      (exact
        ? "<details><summary>查看完整表达式或语句</summary><pre>" + esc(exact) + "</pre></details>"
        : "");
    if (rows && /\.(?:[cm]?[jt]sx?|swift|py)$/.test(path))
      $("evidence").insertAdjacentHTML(
        "beforeend",
        '<div class="tools">' +
          btn("查看本步代码引用", 'data-refs="' + [r, f, l, end] + '"') +
          '</div><div id="refList"></div>',
      );
  }
  async function body(r, f, idx, origin, focusLine, explicitNode) {
    await catalog();
    const rec = tables[r].get(f)?.[idx];
    if (!rec) throw Error("没有找到该函数");
    const id = fnKey(r, f, idx);
    let s = scenes.get(id);
    if (!s) {
      const [src, starts, graphs] = await read("g" + r + "-" + f),
        [raw, edges, entry] = graphs[idx];
      const keep = new Set([entry]);
      edges.forEach(([a, b]) => {
        keep.add(a);
        keep.add(b);
      });
      const map = new Map();
      const nodes = [];
      raw.forEach(([kind, a, b, caption], j) => {
        if (!keep.has(j)) return;
        map.set(j, nodes.length);
        const l = lineOf(starts, a),
          line = String(src.slice(a, Math.min(b, a + 180)))
            .replace(/\s+/g, " ")
            .trim();
        let t = caption || line || kindName[kind] || kind;
        if (
          ["condition", "loop", "switch", "return", "throw", "step"].includes(kind) &&
          caption &&
          line
        )
          t = caption + " · " + line;
        if (kind === "entry") t = "进入 " + t;
        nodes.push({ k: kind, t, s: [r, f, l, 1 + a - starts[l - 1]], raw: j });
      });
      const e = edges.map(([a, b, label]) => [
        map.get(a),
        map.get(b),
        label,
        label === "可能抛错" ? "error" : "",
      ]);
      const geo = flowLayout(nodes, e, null, "TB", true);
      s = {
        id,
        t: rec[2],
        g: "函数控制流",
        entry: map.get(entry),
        n: nodes,
        e,
        geo,
        w: geo.w + 36,
        h: geo.h + 66,
        x: expandX,
        y: 80,
        body: [r, f, idx],
      };
      expandX += s.w + 100;
      scenes.set(id, s);
      extra.push(s);
    }
    if (
      origin &&
      origin[0].id !== id &&
      !data.links.some((q) => q[0] === origin[0].id && q[1] === origin[1] && q[2] === id)
    ) {
      data.links.push([
        origin[0].id,
        origin[1],
        id,
        s.entry,
        origin[0].body
          ? { callback: "定义", field: "初始化定义", jsx: "组件实现", load: "模块依赖" }[
              origin[0].n[origin[1]].k
            ] || "调用"
          : "源码实现",
      ]);
    }
    let j = explicitNode ?? -1;
    if (j < 0 && focusLine) {
      const options = s.n
        .map((n, i) => [i, n])
        .filter(([_, n]) => n.s[2] === focusLine && n.k !== "entry");
      if (options.length) j = options[options.length - 1][0];
    }
    show(s, j < 0 ? s.entry : j);
    return s;
  }
  let loadParser;
  const astCache = new Map();
  async function expression(r, f, fn, from, to, origin, j = -1) {
    if (!loadParser)
      loadParser = read("parser").then((src) => {
        const tag = document.createElement("script");
        tag.textContent = src;
        document.head.append(tag);
        tag.remove();
        return globalThis.ts;
      });
    const [ts, [src, starts, graphs]] = await Promise.all([loadParser, read("g" + r + "-" + f)]);
    const id = "expr-" + [r, f, fn, from, to].join("-");
    let s = scenes.get(id);
    if (!s) {
      const key = r + "-" + f;
      if (!astCache.has(key)) {
        if (astCache.size > 3) astCache.delete(astCache.keys().next().value);
        astCache.set(key, ts.createSourceFile(data.files[r][f], src, ts.ScriptTarget.Latest, true));
      }
      const compiled = expressionFlow(ts, astCache.get(key), from, to);
      if (!compiled) {
        message("此处是编译器生成的控制点，请从相邻的源码语句展开。");
        return;
      }
      const [raw, edges, entry] = compiled,
        targets = new Map();
      for (const [kind, a, b, caption, target] of graphs[fn][0])
        if (target) targets.set([kind, a, b].join("/"), target);
      const n = raw.map((op) => {
        const [kind, a, b, t] = op,
          l = lineOf(starts, a);
        op[4] = targets.get([kind, a, b].join("/")) || null;
        return { t, k: kind, op, s: [r, f, l, 1 + a - starts[l - 1]] };
      });
      const geo = flowLayout(n, edges, null, "TB", true);
      s = {
        id,
        t: "求值 · " + compact(src.slice(from, to), 40),
        g: "表达式求值",
        entry,
        n,
        e: edges,
        geo,
        x: expandX,
        y: 80,
        w: geo.w + 36,
        h: geo.h + 66,
        body: [r, f, fn],
        expression: [from, to],
      };
      scenes.set(id, s);
      extra.push(s);
      expandX += s.w + 100;
    }
    if (
      origin &&
      !data.links.some((q) => q[0] === origin[0].id && q[1] === origin[1] && q[2] === id)
    )
      data.links.push([origin[0].id, origin[1], id, s.entry, "展开求值"]);
    show(s, j >= 0 ? j : -1);
  }
  function openDecl(coordinates, remember) {
    const [r, f, l, c] = coordinates.split(",").map(Number),
      key = "decl-" + coordinates;
    if (!data.files[r]?.[f] || !Number.isInteger(l) || l < 1) return;
    let decl = scenes.get(key);
    if (!decl) {
      const n = [
          { t: "调用目标声明", k: "entry", s: [r, f, l, c], ex: "这里是编译器定位的仓内声明。" },
        ],
        geo = flowLayout(n, []);
      decl = {
        id: key,
        t: "调用目标声明",
        n,
        e: [],
        geo,
        g: "源码",
        x: expandX,
        y: 80,
        w: geo.w + 36,
        h: geo.h + 66,
      };
      expandX += decl.w + 100;
      scenes.set(key, decl);
      extra.push(decl);
    }
    show(decl, 0, remember);
  }
  panel.addEventListener("click", async (ev) => {
    const b = ev.target.closest("button");
    if (!b) return;
    const d = b.dataset;
    try {
      if ("close" in d) {
        show(current, -1, false, false);
        return;
      }
      if ("next" in d) {
        show(current, +d.next);
        return;
      }
      if (d.bridge) {
        show(scenes.get(d.bridge), +d.node);
        return;
      }
      if (d.expression) {
        await expression(...d.expression.split(",").map(Number), [current, selected]);
        return;
      }
      if (d.fn) {
        const [r, f, i] = d.fn.split(",").map(Number);
        await body(
          r,
          f,
          i,
          [current, selected],
          +d.line,
          d.position === undefined ? undefined : +d.position,
        );
        return;
      }
      if (d.refs) {
        const tok = version,
          [r, f, l, end] = d.refs.split(",").map(Number),
          dta = await read("f" + r + "-" + f, "data/f" + r + "-" + Math.floor(f / 32) + ".js");
        if (tok !== version) return;
        const refs = dta.refs.filter((row) => row[0] >= l && row[0] <= end);
        $("refList").innerHTML = refs.length
          ? refs
              .map(([ln, c, role, name, to, tl, tc]) => {
                const info = esc("L" + ln + ":" + c + " · " + role + " · " + dta.names[name]);
                return to >= 0
                  ? '<button class="ref" data-decl="' +
                      [r, to, tl, tc] +
                      '">' +
                      info +
                      " ↗</button>"
                  : '<div class="ref">' + info + "</div>";
              })
              .join("")
          : "本段没有标识符引用。";
        b.hidden = true;
        return;
      }
      if (d.decl) {
        openDecl(d.decl, true);
      }
    } catch (e) {
      fail(e);
    }
  });
  function pick(s) {
    return btn(s.t, 'data-scene="' + esc(s.id) + '"', "pick" + (s === current ? " sel" : ""));
  }
  async function nav() {
    const turn = ++navVersion,
      q = $("query").value.trim().toLowerCase(),
      terms = q.split(/\s+/).filter(Boolean);
    if (mode === "stories") {
      const result = data.all.filter((s) =>
        terms.every((v) =>
          (s.t + " " + s.g + " " + s.id + " " + s.n.map((n) => n.t).join(" "))
            .toLowerCase()
            .includes(v),
        ),
      );
      $("resultCount").textContent = result.length + " 条流程";
      const visible = q ? result.slice(0, limit) : result;
      $("nav").innerHTML =
        [...new Set(visible.map((s) => s.g))]
          .map(
            (group) =>
              "<details " +
              (q || ["总览", "运行路径"].includes(group) ? "open" : "") +
              "><summary>" +
              esc(group) +
              "</summary>" +
              visible
                .filter((s) => s.g === group)
                .map(pick)
                .join("") +
              "</details>",
          )
          .join("") + (q && result.length > limit ? btn("更多结果", "data-more") : "");
    } else {
      $("resultCount").textContent = "正在读取函数…";
      await catalog();
      if (turn !== navVersion) return;
      let count = 0,
        markup = "";
      catalogs.forEach((rows, r) => {
        for (const [f, i, name] of rows) {
          const path = data.files[r][f],
            nameLow = name.toLowerCase();
          if (!terms.every((v) => nameLow.includes(v) || path.toLowerCase().includes(v))) continue;
          if (count++ < limit)
            markup +=
              '<button class="pick" data-fn="' +
              [r, f, i] +
              '">' +
              esc(name) +
              "<small>" +
              esc(path) +
              "</small></button>";
        }
      });
      $("resultCount").textContent = count.toLocaleString() + " 个函数或模块入口";
      $("nav").innerHTML = markup + (count > limit ? btn("更多结果", "data-more") : "");
    }
    if (!$("nav").textContent) $("nav").innerHTML = '<div class="empty">没有匹配的结果</div>';
  }
  $("nav").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-more")) {
      limit += 100;
      nav().catch(fail);
    } else if (b.dataset.scene) show(scenes.get(b.dataset.scene));
    else if (b.dataset.fn) body(...b.dataset.fn.split(",").map(Number)).catch(fail);
  };
  function tab(next) {
    mode = next;
    limit = 80;
    $("query").value = "";
    $("query").placeholder = next === "stories" ? "搜索流程或功能" : "搜索函数名或目录";
    $("byStory").setAttribute("aria-pressed", String(next === "stories"));
    $("byFn").setAttribute("aria-pressed", String(next !== "stories"));
    nav().catch(fail);
    $("query").focus();
  }
  $("byStory").onclick = () => tab("stories");
  $("byFn").onclick = () => tab("functions");
  let searchTimer;
  $("query").oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      limit = 80;
      nav().catch(fail);
    }, 120);
  };
  $("back").onclick = back;
  $("menu").onclick = () => document.body.classList.toggle("nav-open");
  for (const [button, key] of [
    ["overview", "overview"],
    ["mimi", "mimi"],
    ["server", "http-request"],
  ])
    $(button).onclick = () => show(scenes.get(key));
  function scaleBy(f, x = svg.clientWidth / 2, y = svg.clientHeight / 2) {
    const old = k;
    k = Math.max(0.001, Math.min(3.2, old * f));
    tx = x - ((x - tx) * k) / old;
    ty = y - ((y - ty) * k) / old;
    queue();
  }
  $("plus").onclick = () => scaleBy(1.28);
  $("minus").onclick = () => scaleBy(1 / 1.28);
  $("fit").onclick = () => {
    show(current, -1, false, false);
    fitFull(current);
  };
  $("all").onclick = () => {
    show(current, -1, false, false);
    $("current").textContent = "整张执行流程图";
    $("scope").textContent = data.all.length.toLocaleString() + " 条流程";
    const all = combined(),
      w = Math.max(...all.map((s) => s.x + s.w)),
      h = Math.max(...all.map((s) => s.y + s.h));
    fitFull({ x: 0, y: 0, w, h });
  };
  svg.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      if (e.shiftKey) {
        tx -= e.deltaY;
        queue();
      } else
        scaleBy(
          Math.exp(-Math.max(-240, Math.min(240, e.deltaY)) * 0.002),
          e.clientX - rect.left,
          e.clientY - rect.top,
        );
    },
    { passive: false },
  );
  let drag;
  const touches = new Map();
  let pinch;
  svg.onpointerdown = (e) => {
    if (e.button !== 0) return;
    touches.set(e.pointerId, [e.clientX, e.clientY]);
    const hit = e.target.closest("[data-i],[data-focus],.scene");
    drag = { x: e.clientX, y: e.clientY, tx, ty, hit, moved: false };
    svg.setPointerCapture(e.pointerId);
    if (touches.size === 2) {
      const [a, b] = [...touches.values()];
      pinch = Math.hypot(a[0] - b[0], a[1] - b[1]);
      drag.moved = true;
    }
  };
  svg.onpointermove = (e) => {
    if (!touches.has(e.pointerId) || !drag) return;
    touches.set(e.pointerId, [e.clientX, e.clientY]);
    if (touches.size === 2) {
      const [a, b] = [...touches.values()],
        d = Math.hypot(a[0] - b[0], a[1] - b[1]),
        rect = svg.getBoundingClientRect();
      if (pinch > 0)
        scaleBy(d / pinch, (a[0] + b[0]) / 2 - rect.left, (a[1] + b[1]) / 2 - rect.top);
      pinch = d;
      return;
    }
    const dx = e.clientX - drag.x,
      dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.moved) {
      tx = drag.tx + dx;
      ty = drag.ty + dy;
      queue();
    }
  };
  function activate(hit) {
    if (!hit) return;
    const id = hit.closest(".scene")?.dataset.s,
      s = scenes.get(id);
    if (s) show(s, hit.hasAttribute("data-i") ? +hit.dataset.i : -1);
  }
  svg.onpointerup = (e) => {
    const hit = drag && !drag.moved ? drag.hit : null;
    touches.delete(e.pointerId);
    if (!touches.size) drag = null;
    else {
      const a = [...touches.values()][0];
      drag = { x: a[0], y: a[1], tx, ty, moved: true };
    }
    pinch = null;
    activate(hit);
  };
  svg.onpointercancel = (e) => {
    touches.delete(e.pointerId);
    drag = null;
    pinch = null;
  };
  svg.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      activate(e.target.closest("[data-i],[data-focus]"));
      e.preventDefault();
      return;
    }
    const v = { ArrowLeft: [70, 0], ArrowRight: [-70, 0], ArrowUp: [0, 70], ArrowDown: [0, -70] }[
      e.key
    ];
    if (v) {
      tx += v[0];
      ty += v[1];
      e.preventDefault();
      queue();
    }
    if (["+", "=", "-"].includes(e.key)) scaleBy(e.key === "-" ? 0.8 : 1.25);
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      document.body.classList.remove("nav-open");
      if (!panel.hidden) show(current, -1, false, false);
      else back();
    }
  });
  new ResizeObserver(queue).observe(svg);
  const packedSVG = document.getElementById("packed-staticSvg");
  if (packedSVG) {
    const link = document.querySelector('a[href="execution-flow.svg"]');
    let svgURL;
    link.onclick = async (ev) => {
      if (svgURL) return;
      ev.preventDefault();
      const bytes = Uint8Array.from(atob(packedSVG.textContent), (c) => c.charCodeAt(0));
      const blob = await new Response(
        new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
      ).blob();
      svgURL = URL.createObjectURL(new Blob([blob], { type: "image/svg+xml" }));
      link.href = svgURL;
      link.download = "execution-flow.svg";
      link.click();
    };
  }
  async function route() {
    const q = new URLSearchParams(location.hash.slice(1)),
      j = q.has("n") ? Number(q.get("n")) : -1;
    if (q.has("x") && q.has("b"))
      await expression(+q.get("r"), +q.get("f"), +q.get("b"), +q.get("x"), +q.get("y"), null, j);
    else if (q.has("b")) await body(+q.get("r"), +q.get("f"), +q.get("b"), null, null, j);
    else if (/^decl-\d+,\d+,\d+,\d+$/.test(q.get("s") || "")) openDecl(q.get("s").slice(5), false);
    else show(scenes.get(q.get("s")) || scenes.get("overview"), j, false);
  }
  window.addEventListener("hashchange", () => route().catch(fail));
  await nav();
  await route();
  document.body.dataset.ready = "true";
})().catch((e) => {
  document.getElementById("message").textContent = "图谱读取失败 · " + e.message;
  console.error(e);
});
