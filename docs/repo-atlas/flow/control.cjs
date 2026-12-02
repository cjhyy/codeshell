// Build control-flow graphs from the same pinned source and compiler call sites as the atlas.
const fs = require("node:fs"),
  path = require("node:path"),
  zlib = require("node:zlib");
const ts = require(process.env.ATLAS_TYPESCRIPT || "typescript");
const [work, output] = process.argv.slice(2);
const read = (p) => JSON.parse(zlib.gunzipSync(fs.readFileSync(p)));
const compress = (value) => zlib.gzipSync(JSON.stringify(value), { level: 6 }).toString("base64");
const roots = ["codeshell", "codeshell-services"],
  counts = { files: 0, bodies: 0, nodes: 0, edges: 0 };
function compile(name, text, detail) {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const all = [sf],
    ids = new Map([[sf, 0]]),
    coord = (o) => {
      const p = sf.getLineAndCharacterOfPosition(o);
      return [p.line + 1, p.character + 1];
    };
  const start = (n) => n.getStart(sf),
    code = (n) => n.getText(sf),
    isFn = (n) => ts.isFunctionLike(n) && !!n.body;
  const modules = new Map(
    detail.modules.map(([line, kind, spec, file]) => [[line, spec].join(":"), [file, 0, 0]]),
  );
  const references = new Map(
    detail.refs.filter((v) => v[4] >= 0).map((v) => [[v[0], v[1]].join(":"), v.slice(4, 7)]),
  );
  const fields = new Set();
  const instanceField = (n) =>
    ts.isPropertyDeclaration(n) &&
    n.initializer &&
    !n.modifiers?.some((t) => t.kind === ts.SyntaxKind.StaticKeyword);
  const calls = new Map(
    detail.calls.map(([l, c, k, x, f, dl, dc]) => [l + ":" + c + ":" + x, [f, dl, dc]]),
  );
  function discover(n) {
    if (isFn(n) || instanceField(n)) {
      ids.set(n, all.length);
      all.push(n);
      if (instanceField(n)) fields.add(n);
    }
    ts.forEachChild(n, discover);
  }
  ts.forEachChild(sf, discover);
  function provenance(fn) {
    if (fn === sf) return ["模块初始化", 0, text.length, [], 0];
    const p = fn.parent,
      aliases = [],
      names = [];
    if (fields.has(fn))
      return [
        (p.name ? code(p.name) + "." : "") + code(fn.name) + " · 字段初始化",
        start(fn),
        fn.end,
        [],
        0,
      ];
    if (fn.name) {
      aliases.push(start(fn.name));
      names.push(code(fn.name));
    }
    if (p.name && (p.initializer === fn || (p === fn.parent && ts.isPropertyAssignment(p)))) {
      aliases.push(start(p.name));
      if (!names.length) names.push(code(p.name));
    }
    if (ts.isConstructorDeclaration(fn) && p.name) {
      aliases.push(start(p.name));
      names.push(code(p.name) + ".constructor");
    }
    if (!names.length && ts.isCallExpression(p))
      names.push(code(p.expression).slice(-80) + " · 回调 " + (p.arguments.indexOf(fn) + 1));
    if (!names.length && ts.isBinaryExpression(p)) names.push(code(p.left).slice(-80));
    if (!names.length && p.parent && ts.isJsxAttribute(p.parent))
      names.push(code(p.parent.name) + " · 回调");
    if (ts.isMethodDeclaration(fn) && p.name) names.unshift(code(p.name) + ".");
    let outer = fn.parent;
    while (outer && !ids.has(outer)) outer = outer.parent;
    return [
      names.join("") || "匿名函数",
      start(fn),
      fn.end,
      [...new Set(aliases)].map(coord),
      ids.get(outer) ?? 0,
    ];
  }
  function graph(fn) {
    const info = provenance(fn),
      nodes = [],
      edges = [];
    function add(k, n, a, b, title, target) {
      const id = nodes.length;
      nodes.push([k, a ?? start(n), b ?? n.end, title || "", target || null]);
      return id;
    }
    function line(k, n, title, target) {
      return add(k, n, null, null, title, target);
    }
    function nodeAt(k, n, caption) {
      return add(k, n, start(n), start(n), caption);
    }
    function to(a, b, label = "") {
      if (a != null && b != null) edges.push([a, b, label]);
    }
    const done = add("end", fn, fn.end, fn.end, "完成"),
      fail = add("error", fn, fn.end, fn.end, "异常离开");
    const isOpt = (n) => !!(n.flags & ts.NodeFlags.OptionalChain);
    function chain(n, next, skip, env) {
      if (!n || n === skip) return next;
      if (isFn(n)) {
        const a = line("callback", n, "定义回调", [ids.get(n)]);
        to(a, next);
        return a;
      }
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
        const open = ts.isJsxElement(n) ? n.openingElement : n,
          tag = open.tagName;
        const name = ts.isPropertyAccessExpression(tag) ? tag.name : tag;
        const a = line("jsx", n, code(tag), references.get(coord(start(name)).join(":")));
        to(a, next);
        next = a;
        const values = [...open.attributes.properties, ...(n.children || [])];
        for (const part of values.reverse()) next = chain(part, next, skip, env);
        return next;
      }
      if (ts.isConditionalExpression(n)) {
        const gate = line("condition", n.condition, "条件表达式");
        to(gate, chain(n.whenTrue, next, skip, env), "是");
        to(gate, chain(n.whenFalse, next, skip, env), "否");
        return chain(n.condition, gate, skip, env);
      }
      if (ts.isBinaryExpression(n)) {
        const op = code(n.operatorToken);
        if (["&&", "||", "??", "&&=", "||=", "??="].includes(op)) {
          const gate = line("condition", n.left, op),
            and = op.startsWith("&&"),
            nullish = op.startsWith("??");
          to(gate, chain(n.right, next, skip, env), nullish ? "空值" : and ? "真" : "假");
          to(gate, next, nullish ? "已有值" : and ? "假" : "真");
          return chain(n.left, gate, skip, env);
        }
      }
      if (ts.isClassExpression(n)) return classInit(n, next, env);
      const callable =
        ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n);
      if (callable || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
        function descend(part, continuation, bypass) {
          if (!part) return continuation;
          const call =
            ts.isCallExpression(part) ||
            ts.isNewExpression(part) ||
            ts.isTaggedTemplateExpression(part);
          const base = ts.isTaggedTemplateExpression(part) ? part.tag : part.expression;
          let tail = continuation;
          if (call) {
            const [l, c] = coord(start(part)),
              expr = code(base),
              t = calls.get(l + ":" + c + ":" + expr.slice(0, 160));
            let callableBase = base;
            while (ts.isParenthesizedExpression(callableBase))
              callableBase = callableBase.expression;
            const arg = part.arguments?.[0],
              dependency =
                arg &&
                ts.isStringLiteralLike(arg) &&
                (base.kind === ts.SyntaxKind.ImportKeyword || expr === "require")
                  ? modules.get([l, arg.text].join(":"))
                  : null;
            const direct =
              dependency?.[0] >= 0
                ? dependency
                : isFn(callableBase)
                  ? [ids.get(callableBase)]
                  : t && t[0] >= 0
                    ? t
                    : null;
            const invoke = line(
              ts.isNewExpression(part) ? "new" : "call",
              part,
              expr.slice(0, 160),
              direct,
            );
            to(invoke, tail);
            if (env.trap != null) to(invoke, env.trap, "可能抛错");
            tail = invoke;
            const args = ts.isTaggedTemplateExpression(part)
              ? [part.template]
              : part.arguments || [];
            for (let i = args.length - 1; i >= 0; i--) tail = chain(args[i], tail, skip, env);
          } else if (ts.isElementAccessExpression(part)) {
            tail = chain(part.argumentExpression, tail, skip, env);
          }
          if (part.questionDotToken) {
            const gate = line("condition", base, "可选链");
            to(gate, bypass, "空值");
            to(gate, tail, "有值");
            tail = gate;
          }
          return isOpt(part) && isOpt(base)
            ? descend(base, tail, bypass)
            : chain(base, tail, skip, env);
        }
        return descend(n, next, next);
      }
      if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) {
        const a = line(
          ts.isAwaitExpression(n) ? "await" : "yield",
          n,
          ts.isAwaitExpression(n) ? "等待完成" : "挂起迭代",
        );
        to(a, next, "恢复");
        if (env.trap != null) to(a, env.trap, "可能抛错");
        return chain(n.expression, a, skip, env);
      }
      let kids = [];
      ts.forEachChild(n, (c) => {
        if (!ts.isTypeNode(c)) kids.push(c);
      });
      for (let i = kids.length - 1; i >= 0; i--) next = chain(kids[i], next, skip, env);
      return next;
    }
    function classInit(n, next, env) {
      let tail = next;
      for (const m of [...n.members].reverse()) {
        if (ts.isClassStaticBlockDeclaration(m)) {
          tail = block(m.body.statements, tail, env);
          continue;
        }
        if (fields.has(m)) {
          const field = line("field", m, "登记实例字段 " + code(m.name), [ids.get(m)]);
          to(field, tail);
          tail = field;
        }
        if (m.initializer && m.modifiers?.some((t) => t.kind === ts.SyntaxKind.StaticKeyword))
          tail = chain(m.initializer, tail, null, env);
        if (m.name && ts.isComputedPropertyName(m.name))
          tail = chain(m.name.expression, tail, null, env);
      }
      for (const h of [...(n.heritageClauses || [])].reverse())
        if (h.token === ts.SyntaxKind.ExtendsKeyword)
          for (const type of [...h.types].reverse()) tail = chain(type.expression, tail, null, env);
      return tail;
    }
    function block(statements, next, env) {
      for (let i = statements.length - 1; i >= 0; i--) next = stmt(statements[i], next, env);
      return next;
    }
    function stmt(n, next, env, label) {
      if (ts.isBlock(n) || ts.isModuleBlock(n)) return block(n.statements, next, env);
      if (ts.isIfStatement(n)) {
        const a = line("condition", n.expression, "if");
        to(a, stmt(n.thenStatement, next, env), "是");
        to(a, n.elseStatement ? stmt(n.elseStatement, next, env) : next, "否");
        return chain(n.expression, a, null, env);
      }
      if (
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n) ||
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n)
      ) {
        const iter = ts.isForOfStatement(n) || ts.isForInStatement(n),
          cond = iter ? n.expression : n.condition || n.expression;
        const gate = cond
          ? line("loop", cond, iter ? "还有下一项？" : "循环条件")
          : nodeAt("loop", n, "持续循环");
        const test = cond && !iter ? chain(cond, gate, null, env) : gate;
        let step = test;
        if (n.incrementor) {
          const update = line("step", n.incrementor, "更新循环变量");
          to(update, test, "重复");
          step = chain(n.incrementor, update, null, env);
        }
        const inner = {
          ...env,
          jump: (k, l) => (!l || l === label ? (k === "break" ? next : step) : env.jump(k, l)),
        };
        const body = stmt(n.statement, step, inner);
        to(gate, body, iter ? "下一项" : "进入");
        if (cond) to(gate, next, iter ? "耗尽" : "退出");
        if (ts.isDoStatement(n)) return body;
        if (iter) return chain(n.expression, test, null, env);
        if (n.initializer) {
          const init = line("step", n.initializer, "初始化循环");
          to(init, test);
          return chain(n.initializer, init, null, env);
        }
        return test;
      }
      if (ts.isLabeledStatement(n))
        return stmt(
          n.statement,
          next,
          { ...env, jump: (k, l) => (l === n.label.text && k === "break" ? next : env.jump(k, l)) },
          n.label.text,
        );
      if (ts.isSwitchStatement(n)) {
        const clauses = [...n.caseBlock.clauses],
          enter = [],
          inner = { ...env, jump: (k, l) => (k === "break" && !l ? next : env.jump(k, l)) };
        let fall = next;
        for (let j = clauses.length - 1; j >= 0; j--) {
          fall = block(clauses[j].statements, fall, inner);
          enter[j] = fall;
        }
        let scan = enter[clauses.findIndex(ts.isDefaultClause)] ?? next;
        for (let j = clauses.length - 1; j >= 0; j--) {
          const c = clauses[j];
          if (!ts.isCaseClause(c)) continue;
          const m = line("condition", c.expression, "case");
          to(m, enter[j], "匹配");
          to(m, scan, "不匹配");
          scan = chain(c.expression, m, null, env);
        }
        const a = line("switch", n.expression, "switch");
        to(a, scan);
        return chain(n.expression, a, null, env);
      }
      if (ts.isTryStatement(n)) {
        const exits = new Map();
        function through(dest) {
          if (!n.finallyBlock) return dest;
          if (!exits.has(dest)) {
            const a = nodeAt("finally", n.finallyBlock, "进入 finally");
            exits.set(dest, a);
            to(a, stmt(n.finallyBlock, dest, env));
          }
          return exits.get(dest);
        }
        const out = through(next),
          inner = {
            ...env,
            ret: () => through(env.ret()),
            jump: (k, l) => through(env.jump(k, l)),
          };
        const failure = through(env.trap ?? fail);
        let trap = failure;
        if (n.catchClause) {
          const c = nodeAt("catch", n.catchClause, "捕获异常");
          to(c, stmt(n.catchClause.block, out, { ...inner, trap: failure }));
          trap = c;
        }
        return stmt(n.tryBlock, out, { ...inner, trap });
      }
      if (
        ts.isReturnStatement(n) ||
        ts.isThrowStatement(n) ||
        ts.isBreakStatement(n) ||
        ts.isContinueStatement(n)
      ) {
        const k = ts.isReturnStatement(n)
          ? "return"
          : ts.isThrowStatement(n)
            ? "throw"
            : ts.isBreakStatement(n)
              ? "break"
              : "continue";
        const a = line(k, n, k),
          dest =
            k === "return"
              ? env.ret()
              : k === "throw"
                ? (env.trap ?? fail)
                : env.jump(k, n.label?.text);
        to(a, dest, k === "continue" ? "重复" : "");
        return chain(n.expression, a, null, env);
      }
      if (n.modifiers?.some((t) => t.kind === ts.SyntaxKind.DeclareKeyword)) return next;
      if (ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) {
        if (n.isTypeOnly || n.importClause?.isTypeOnly) return next;
        const target = modules.get([coord(start(n))[0], n.moduleSpecifier.text].join(":"));
        const id = line(
          "load",
          n,
          "模块依赖 " + n.moduleSpecifier.text,
          target?.[0] >= 0 ? target : null,
        );
        to(id, next);
        return id;
      }
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isInterfaceDeclaration(n) ||
        ts.isTypeAliasDeclaration(n) ||
        ts.isEmptyStatement(n) ||
        (ts.isImportDeclaration(n) && n.importClause?.isTypeOnly)
      )
        return next;
      if (ts.isModuleDeclaration(n) && n.body) return stmt(n.body, next, env);
      const a = line("step", n, "");
      to(a, next);
      if (ts.isClassDeclaration(n)) return classInit(n, a, env);
      return chain(n, a, null, env);
    }
    const env = { ret: () => done, trap: null, jump: () => fail };
    let first = done;
    if (fn === sf) {
      if (!sf.isDeclarationFile) first = block(sf.statements, done, env);
    } else if (fields.has(fn)) {
      const set = line("step", fn, "写入实例字段");
      to(set, done);
      first = chain(fn.initializer, set, null, env);
    } else if (ts.isBlock(fn.body)) first = block(fn.body.statements, done, env);
    else {
      const ret = line("return", fn.body, "返回表达式");
      to(ret, done);
      first = chain(fn.body, ret, null, env);
    }
    if (fn.parameters) {
      for (const param of [...fn.parameters].reverse()) {
        if (!param.initializer) continue;
        const gate = line("condition", param.name, "参数未提供？");
        to(gate, chain(param.initializer, first, null, env), "是");
        to(gate, first, "否");
        first = gate;
      }
    }
    const begin = add("entry", fn, info[1], info[1], info[0]);
    to(begin, first);
    return [info, nodes, edges, begin];
  }
  return all.map(graph);
}
function main() {
  const dir = path.join(output, "flow-data");
  fs.mkdirSync(dir, { recursive: true });
  function write(key, value) {
    fs.writeFileSync(
      path.join(dir, key + ".js"),
      "flowReceive(" + JSON.stringify(key) + "," + JSON.stringify(compress(value)) + ");\n",
    );
  }
  for (const [r, repo] of roots.entries()) {
    const base = path.join(work, repo),
      idx = path.join(base, "index"),
      inv = read(path.join(idx, "inventory.gz")),
      search = [];
    for (const [id, [file, size, lines, kind]] of inv.entries()) {
      if (kind !== "JS/TS") continue;
      const source = fs.readFileSync(path.join(base, "snapshot", file), "utf8"),
        d = read(path.join(idx, id + ".gz"));
      const graphs = compile(file, source, d);
      const offsets = [0];
      for (let n = 0; n < source.length; n++) if (source.charCodeAt(n) === 10) offsets.push(n + 1);
      graphs.forEach(([info, nodes, edges], j) => {
        search.push([id, j, info[0], info[1], info[2], info[3], info[4]]);
        counts.nodes += nodes.length;
        counts.edges += edges.length;
      });
      write("g" + r + "-" + id, [source, offsets, graphs.map((g) => g.slice(1))]);
      counts.bodies += graphs.length;
      counts.files++;
    }
    write("functions" + r, search);
  }
  fs.writeFileSync(path.join(dir, "counts.json"), JSON.stringify(counts));
  console.log(JSON.stringify(counts));
}
if (require.main === module) main();
module.exports = compile;
