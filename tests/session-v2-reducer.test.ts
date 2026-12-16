import { test, expect } from "bun:test";
import { matrix, ledger, audit, review } from "./helpers/session-v2/reducer-review.js";
import { compare, replay, type Comparison } from "./helpers/session-v2/reducer-compare.js";
import { allItems, normalize, type ReplayCase } from "./helpers/session-v2/replay-cases.js";
import { reasons, type Rule } from "./helpers/session-v2/reducer-ledger.js";

const { names, recorded, scenarios } = matrix();

test("§9.1 用原对象去重，录制及每个场景名都可查", () => {
  expect([recorded.length, Object.keys(scenarios).length, names.size]).toEqual([24, 28, 40]);
  const frames = [...names.keys()].flatMap((s) => s.frames);
  expect(frames.length).toBe(792);
  expect(
    ["recorded", "adapted", "supplement"].map(
      (origin) => frames.filter((f) => f.origin === origin).length,
    ),
  ).toEqual([727, 54, 11]);
  const rules = new Set<Rule>();
  for (const [sample, aliases] of names) {
    const book = ledger(sample);
    expect(review(book)).toHaveLength(book.links.length);
    for (const l of book.links) rules.add(l.rule);
    for (const [name, scenario] of Object.entries(scenarios)) {
      if (scenario.sample === sample) expect(aliases).toContain(name);
    }
  }
  expect(Object.keys(reasons).sort()).toEqual([...rules].sort());
  expect(review(ledger(scenarios["takeover-claude"].sample), "id6")).toHaveLength(1);
  expect(review(ledger(scenarios["agent-cross-turn"].sample), "id4:id6")).toHaveLength(1);
});

for (const [sample, aliases] of names) {
  test("§9.1 " + aliases.join(" / "), () => {
    const book = ledger(sample);
    audit(book);
    let n = 0;
    for (const step of replay(book)) compare(book, ++n, step);
    expect(n).toBe(sample.frames.length);
  });
}

test("§9.1 从空状态重复两遍，去除渲染噪声后每一帧相同", () => {
  let carried = 0,
    legacy = 0,
    items = 0,
    nestedTools = 0,
    children = 0;
  for (const sample of names.keys()) {
    const book = ledger(sample);
    const first = [...replay(book)];
    const second = [...replay(book)];
    expect(normalize(second)).toEqual(normalize(first));
    carried += first.filter((s) => s.carried).length;
    const last = first.at(-1)!;
    legacy += last.legacy.messages.length;
    nestedTools += last.legacy.messages.reduce((sum, m) => sum + Number(m.toolCount ?? 0), 0);
    const all = allItems(last.view);
    items += all.length;
    children += all.filter((i) => i.parentItemId).length;
  }
  expect({ carried, legacy, nestedTools, items, children }).toEqual({
    carried: 782,
    legacy: 224,
    nestedTools: 9,
    items: 218,
    children: 9,
  });
});

// 改的是实跑所得独立副本，先验原帧通过，再验相同对照能拒绝单点破坏。
function rejects(
  title: string,
  sample: ReplayCase,
  at: number,
  damage: (step: Comparison) => void,
) {
  test("负对照 " + title, () => {
    const book = ledger(sample);
    const step = structuredClone([...replay(book)][at - 1]!);
    compare(book, at, step);
    damage(step);
    expect(() => compare(book, at, step)).toThrow("与条目对照不符");
  });
}
const cross = scenarios["agent-cross-turn"].sample;
const parallel = scenarios.parallel.sample;
rejects("遗漏旧系统标记", cross, 15, (s) => {
  s.legacy.messages.pop();
});
rejects("重复新条目", parallel, 10, (s) => {
  const items = s.view.turns[0]!.items;
  items.push(items[2]!);
});
rejects("乱序结果不能改变展示顺序", parallel, 10, (s) => {
  const items = s.view.turns[0]!.items;
  [items[2], items[3]] = [items[3]!, items[2]!];
});
rejects("接管重放的第二条同 id 旧消息正文错误", scenarios["takeover-claude"].sample, 15, (s) => {
  s.legacy.messages[3]!.text = "wrong";
});
rejects("终态文字改变", cross, 12, (s) => {
  Object.assign(s.view.turns[1]!.items[1]!, { text: { text: "wrong" } });
});
rejects("命令参数改变", parallel, 10, (s) => {
  Object.assign(s.view.turns[0]!.items[2]!, { args: { value: { command: "wrong" } } });
});
rejects("重复使用错误的业务 id", parallel, 10, (s) => {
  s.legacy.messages[2]!.id = s.legacy.messages[3]!.id;
});
rejects("旧工具回包改变", parallel, 10, (s) => {
  s.legacy.messages[2]!.result = "wrong";
});
rejects("子工具回包改变", cross, 11, (s) => {
  Object.assign(s.view.turns[0]!.children.id4![0]!, { result: { text: "wrong" } });
});
rejects("子项错挂", cross, 11, (s) => {
  s.view.turns[0]!.children.id4![0]!.parentItemId = "id8";
});
rejects("迟到的工作跨轮错挂", scenarios["drive-next-turn"].sample, 15, (s) => {
  const [first, second] = s.view.turns;
  const work = first!.items.pop()!;
  second!.items.push({ ...work, turnId: second!.turnId });
});
rejects("异步问题提前完成", scenarios["async-answer"].sample, 13, (s) => {
  s.view.turns[0]!.items[1]!.status = "completed";
});
rejects("撤销水位丢失", scenarios.retry.sample, 40, (s) => {
  s.view.removed.pop();
});
rejects("额外的文件摘要", scenarios["room-diff"].sample, 8, (s) => {
  s.view.turns[0]!.stats.changedFiles!.count++;
});
rejects("漏投本应进入旧 stream 的补充回执", scenarios["drive-restart"].sample, 13, (s) => {
  s.legacy.messages.pop();
});

test("负对照 拒绝过期、替换及重复认领的差异理由", () => {
  const book = ledger(scenarios["drive-cancel"].sample);
  audit(book);
  const entry = book.links.find((l) => l.rule === "cancel")!;
  book.links.push(entry);
  expect(() => audit(book)).toThrow("重复认领");
  book.links.pop();
  Object.assign(entry, { rule: "drive" });
  expect(() => audit(book)).toThrow("解释项失配");
  book.links.splice(book.links.indexOf(entry), 1);
  expect(() => audit(book)).toThrow("解释项失配");
});
