// Expand an exact source span on demand. Function bodies, type syntax and
// component implementations are never evaluated just because a value is created.
function expressionFlow(ts, sf, from, until) {
  let root;
  function locate(n) {
    if (n.end < until || n.getStart(sf) > from) return;
    if (n.getStart(sf) === from && n.end === until) {
      root = n;
      return;
    }
    ts.forEachChild(n, locate);
  }
  locate(sf);
  if (!root) return null;
  const nodes = [],
    edges = [];
  const text = (n) => n.getText(sf).replace(/\s+/g, " ").slice(0, 122);
  function op(kind, n, caption) {
    nodes.push([kind, n.getStart(sf), n.end, caption, null]);
    return nodes.length - 1;
  }
  function connect(a, b, label = "") {
    edges.push([a, b, label]);
    return a;
  }
  const done = op("end", root, "本步求值完成");
  function step(kind, n, t, next) {
    return connect(op(kind, n, t), next);
  }
  function series(parts, next) {
    for (const p of [...parts].reverse()) next = visit(p, next);
    return next;
  }
  function ref(n, next) {
    if (ts.isPropertyAccessExpression(n))
      return visit(n.expression, step("step", n.name, "定位属性 " + text(n.name), next));
    if (ts.isElementAccessExpression(n))
      return visit(n.expression, visit(n.argumentExpression, step("step", n, "定位下标", next)));
    return step("step", n, "定位 " + text(n), next);
  }
  function member(n, next, bypass) {
    const call = ts.isCallExpression(n) || ts.isNewExpression(n);
    const base = n.expression;
    let tail;
    if (call) {
      const kind = ts.isNewExpression(n) ? "new" : "call";
      tail = series(
        n.arguments || [],
        step(kind, n, (kind === "new" ? "构造 " : "调用 ") + text(base), next),
      );
    } else if (ts.isElementAccessExpression(n))
      tail = visit(n.argumentExpression, step("step", n, "取下标对应的值", next));
    else tail = step("step", n.name, "读取属性 " + text(n.name), next);
    if (n.questionDotToken) {
      const gate = op("condition", base, "基值为空？");
      connect(gate, bypass, "空值，跳过余下链");
      connect(gate, tail, "有值");
      tail = gate;
    }
    return n.flags & ts.NodeFlags.OptionalChain && base.flags & ts.NodeFlags.OptionalChain
      ? member(base, tail, bypass)
      : visit(base, tail);
  }
  function visit(n, next) {
    if (!n) return next;
    if (ts.isTypeNode(n)) return next;
    if (ts.isFunctionLike(n) && n.body) return step("callback", n, "创建函数值", next);
    if (
      ts.isCallExpression(n) ||
      ts.isNewExpression(n) ||
      ts.isPropertyAccessExpression(n) ||
      ts.isElementAccessExpression(n)
    )
      return member(n, next, next);
    if (ts.isBinaryExpression(n)) {
      const token = n.operatorToken.kind,
        symbol = n.operatorToken.getText(sf);
      const assignment =
        token >= ts.SyntaxKind.FirstAssignment && token <= ts.SyntaxKind.LastAssignment;
      const dest = assignment ? step("step", n, "写入 " + text(n.left), next) : next;
      if (["&&", "||", "??", "&&=", "||=", "??="].includes(symbol)) {
        const gate = op("condition", n.left, "检查左值 " + symbol),
          and = symbol.startsWith("&&"),
          nil = symbol.startsWith("??");
        connect(gate, visit(n.right, dest), nil ? "空值" : and ? "真" : "假");
        connect(gate, next, nil ? "已有值" : and ? "假" : "真");
        return visit(n.left, gate);
      }
      const apply =
        token === ts.SyntaxKind.EqualsToken
          ? dest
          : step("step", n.operatorToken, "运算 " + symbol, dest);
      // A destructuring assignment evaluates its right-hand value before unpacking.
      if (
        token === ts.SyntaxKind.EqualsToken &&
        (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left))
      )
        return visit(n.right, step("step", n.left, "解构并赋值 " + text(n.left), next));
      const right = visit(n.right, apply);
      return assignment && token === ts.SyntaxKind.EqualsToken
        ? ref(n.left, right)
        : visit(n.left, right);
    }
    if (ts.isConditionalExpression(n)) {
      const gate = op("condition", n.condition, "选择条件分支");
      connect(gate, visit(n.whenTrue, next), "是");
      connect(gate, visit(n.whenFalse, next), "否");
      return visit(n.condition, gate);
    }
    if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) {
      const k = ts.isAwaitExpression(n) ? "await" : "yield",
        a = op(k, n, k === "await" ? "等待结果" : "产出值");
      connect(a, next, "恢复");
      return visit(n.expression, a);
    }
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n))
      return visit(
        n.expression,
        step(
          ts.isReturnStatement(n) ? "return" : "throw",
          n,
          ts.isReturnStatement(n) ? "返回值" : "抛出异常",
          next,
        ),
      );
    if (ts.isVariableStatement(n)) return series(n.declarationList.declarations, next);
    if (ts.isVariableDeclarationList(n)) return series(n.declarations, next);
    if (ts.isVariableDeclaration(n))
      return visit(n.initializer, step("step", n.name, "绑定 " + text(n.name), next));
    if (
      ts.isExpressionStatement(n) ||
      ts.isAsExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isParenthesizedExpression(n) ||
      ts.isNonNullExpression(n) ||
      ts.isTypeAssertionExpression(n)
    )
      return visit(n.expression, next);
    if (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) {
      const sign = ts.tokenToString(n.operator) || "",
        a = step("step", n, (ts.isPostfixUnaryExpression(n) ? "后缀 " : "前缀 ") + sign, next);
      return visit(n.operand, a);
    }
    if (ts.isTypeOfExpression(n) || ts.isVoidExpression(n))
      return visit(
        n.expression,
        step("step", n, ts.isTypeOfExpression(n) ? "取得类型" : "结果为 undefined", next),
      );
    if (ts.isDeleteExpression(n)) return ref(n.expression, step("step", n, "删除属性", next));
    if (ts.isArrayLiteralExpression(n))
      return series(n.elements, step("step", n, "组成数组", next));
    if (ts.isObjectLiteralExpression(n))
      return series(n.properties, step("step", n, "组成对象", next));
    if (ts.isPropertyAssignment(n)) {
      const write = step("step", n.name, "定义属性 " + text(n.name), next),
        value = visit(n.initializer, write);
      return ts.isComputedPropertyName(n.name) ? visit(n.name.expression, value) : value;
    }
    if (ts.isShorthandPropertyAssignment(n))
      return visit(n.name, step("step", n, "定义同名属性", next));
    if (ts.isSpreadAssignment(n) || ts.isSpreadElement(n))
      return visit(n.expression, step("step", n, "展开值", next));
    if (ts.isTemplateExpression(n))
      return series(
        n.templateSpans.map((s) => s.expression),
        step("step", n, "组成模板字符串", next),
      );
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || n.kind === ts.SyntaxKind.ThisKeyword)
      return step("step", n, "读取 " + text(n), next);
    if (
      ts.isLiteralExpression(n) ||
      [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
        n.kind,
      )
    )
      return step("step", n, "取值 " + text(n), next);
    return step("step", n, "执行 " + text(n), next);
  }
  const first = visit(root, done),
    entry = op("entry", root, "开始本步求值");
  connect(entry, first);
  return [nodes, edges, entry];
}
if (typeof module !== "undefined" && module.exports) module.exports = expressionFlow;
