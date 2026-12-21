import assert from "node:assert/strict";
import { recordedCases, type ReplayCase } from "./replay-cases.js";
import { verifyScenario } from "./scenario-source.js";
import { replayScenarios } from "./scenarios.js";
import { Ledger, newEvents, reasons, type Rule } from "./reducer-ledger.js";
import { content, tools } from "./reducer-content.js";
import { agents, work } from "./reducer-work.js";

export function matrix() {
  const recorded = recordedCases();
  const names = new Map(
    recorded.map((s, i) => {
      const scenes = s.name.split(":")[2]!.split("+");
      return [s, [String(i), s.name, ...scenes.map((scene) => "recorded/" + scene)]];
    }),
  );
  const scenarios = replayScenarios(recorded);
  for (const [name, scenario] of Object.entries(scenarios)) {
    verifyScenario(scenario);
    const { sample } = scenario;
    if (!names.has(sample)) names.set(sample, []);
    names.get(sample)!.push(name);
  }
  const keys = [...names.keys()].map((s) => new Ledger(s).key);
  assert.equal(new Set(keys).size, keys.length);
  for (const key of Object.keys(notes)) assert(keys.includes(key), "过期对照 " + key);
  return { recorded, scenarios, names };
}

export function ledger(sample: ReplayCase) {
  const book = new Ledger(sample);
  const { key } = book;
  content(book, key);
  tools(book, key);
  agents(book, key);
  work(book, key);
  book.links.sort((a, b) => a.refs[0]! - b.refs[0]!);
  return book;
}

// [首帧, 中文理由码, 全部旧键, 全部新键]。+ 连接同一去向的多条轨迹，
// 包含已消失的占位和重建的摘要。通用一一映射及工具前的空占位在 audit 按帧校验。
type Note = [number, Rule, string, string];
const notes: Record<string, Note[]> = {
  5: [
    [4, "todo", "id5", ""],
    [16, "spawn", "id9", ""],
    [18, "agent", "id10", "id10+id10:agentMessage:0+id10:agentMessage:1+id10:agentMessage:2"],
    [20, "todo", "id12", ""],
    [52, "todo", "id24", ""],
    [56, "todo", "id26", ""],
    [69, "todo", "id29", ""],
    [73, "todo", "id31", ""],
  ],
  6: [[3, "native", "id4+bg-done@8", "id4"]],
  7: [
    [3, "native", "id4+bg-done@15", "id4"],
    [5, "terminal", "", "id2:agentMessage:0"],
    [12, "terminal", "", "id7:agentMessage:0"],
  ],
  8: [[4, "question", "id5", "id5"]],
  9: [[4, "question", "id5", "id5"]],
  11: [
    [15, "looseShell", "bg-done@15", "id8"],
    [20, "todo", "id11", ""],
    [32, "todo", "id17", ""],
    [35, "revoke", "id18", "id2:agentMessage:1"],
  ],
  13: [[25, "diff", "turn-diff:id2+files-changed@25+files-changed@44", "id2:fileChange:turn"]],
  19: [[31, "orphan", "bg-done@31", "id14"]],
  20: [
    [4, "todo", "id5", ""],
    [29, "looseFiles", "bg-done@29", "id17+id2:fileChange:work:id17"],
  ],
  22: [
    [5, "aborted", "id5", ""],
    [7, "looseShell", "bg-done@7", "id6"],
  ],
  23: [
    [1, "reuse", "user@1", "id3"],
    [20, "looseCli", "bg-done@20", "id10"],
  ],
  "async-answer": [
    [4, "replied", "id5", "id5"],
    [14, "answer", "user@14", "ask-user-request"],
    [16, "terminal", "", "id7:agentMessage:0"],
  ],
  "async-close": [[4, "closed", "id5", "id5"]],
  "approval-restart": [[5, "approval", "", "manual"]],
  rotation: [[5, "repeat", "id4", "id4"]],
  "room-long": [[4, "long", "id4", "id4"]],
  "room-diff": [
    [6, "diff", "turn-diff:id2+files-changed@6+files-changed@8", "id2:fileChange:turn"],
  ],
  "room-withheld": [[4, "withheld", "id4", "id4"]],
  "takeover-codex": [[3, "codex", "id4+assistant@6", "codex-item"]],
  "takeover-claude": [
    [4, "replayQuestion", "id5", "id5"],
    [7, "claude", "id6+id6+assistant@14", "message-uuid:block:2"],
  ],
  "drive-next-turn": [
    [1, "reuse", "user@1", "id3"],
    [8, "drive", "id7+bg-done@15", "id7+id10"],
  ],
  "drive-worktree": [[7, "tree", "id7+bg-done@13", "id7+id17+id2:fileChange:work:id17"]],
  "drive-foreground": [[4, "foreground", "id23+bg-done@6", "id23+id10"]],
  "drive-cancel": [[8, "cancel", "id7+bg-done@13", "id7+id14"]],
  "drive-restart": [[8, "restart", "id7+bg-done@13", "id7+lost-work"]],
  "shell-exit": [[3, "shell", "id6+bg-done@13", "id6"]],
};

function frames(link: Ledger["links"][number]) {
  const refs = [...link.refs];
  for (const row of [...link.old, ...link.items]) {
    refs.push(row.first, ...row.changes.map((c) => c.at));
    if (row.until) refs.push(row.until);
  }
  return [...new Set(refs)].sort((a, b) => a - b);
}

export function audit(book: Ledger) {
  const claims = new Set<string>();
  const touched = new Set<number>();
  const entries: Note[] = [];
  const claim = (key: string) => {
    assert(!claims.has(key), "重复认领 " + key);
    claims.add(key);
  };
  for (const link of book.links) {
    assert(reasons[link.rule]?.trim(), "缺少解释");
    for (const at of frames(link)) {
      assert(book.sample.frames[at - 1], "过期帧 " + at);
      touched.add(at);
    }
    const first = link.refs[0]!;
    const old = link.old[0]?.initial;
    const item = link.items[0]?.initial;
    for (const row of link.old) claim(["old", row.first, row.parent, row.initial.id].join("/"));
    for (const row of link.items) claim(["new", row.initial.turnId, row.initial.itemId].join("/"));
    if (link.rule === "empty") {
      assert.equal(old?.kind, "assistant");
      assert.equal(old?.text, "");
      assert.equal(old?.done, false);
      assert.equal(book.event(first, "stream_request_start").agentId, undefined);
      assert.equal(link.old.length, 1);
      assert.equal(link.items.length, 0);
      book.event(link.old[0]!.until!, "tool_use_start");
    } else if (["user", "text", "tool", "child", "compact"].includes(link.rule)) {
      assert.equal(link.old.length, 1);
      assert.equal(link.items.length, 1);
      assert.equal(link.old[0]!.first, first);
      assert.equal(link.items[0]!.until, undefined);
      const common = {
        user: "user",
        text: "assistant",
        child: "tool",
        tool: "tool",
        compact: "context_boundary",
      };
      assert.equal(old!.kind, common[link.rule as keyof typeof common]);
      assert.equal(!!item!.parentItemId, link.rule === "child");
      if (old!.kind === "tool") {
        assert.equal(old!.id, item!.toolCallId);
        assert.equal(link.old[0]!.parent, item!.parentItemId);
        assert.equal(book.event(first, "tool_use_start").toolCall.id, old!.id);
      }
      if (link.rule === "text") {
        assert.equal(item!.type, "agentMessage");
        const delta = book.event(item!.ordinal, "text_delta");
        assert.equal(item!.turnId, delta.runId);
        assert(item!.ordinal >= first && item!.ordinal < link.refs[1]!);
      } else {
        assert.equal(item!.ordinal, first);
        if (link.rule === "user") assert.equal(item!.itemId, old!.clientMessageId);
      }
    } else
      entries.push([
        first,
        link.rule,
        link.old.map((o) => o.initial.id).join("+"),
        link.items.map((i) => i.initial.itemId).join("+"),
      ]);
  }
  assert.deepStrictEqual(entries, notes[book.key] ?? [], "解释项失配 " + book.sample.name);
  for (const { ordinal, event } of book.sample.frames) {
    if (event.type === "session_started" || (event.type === "turn_complete" && !event.text))
      continue;
    assert(touched.has(ordinal), "未认领 " + book.sample.name + " #" + ordinal + " " + event.type);
  }
}

export function review(book: Ledger, filter?: string) {
  audit(book);
  const rows: string[] = [];
  for (const link of book.links) {
    const ids = [
      ...link.old.flatMap((o) => [o.initial.id, o.parent, o.initial.clientMessageId]),
      ...link.items.flatMap((i) => [
        i.initial.itemId,
        i.initial.parentItemId,
        i.initial.workId,
        i.initial.requestId,
        ...i.changes.flatMap((c) => [c.patch.workId, c.patch.requestId]),
      ]),
    ];
    if (filter && !ids.includes(filter)) continue;
    const describe = (t: (typeof link.old)[number] | (typeof link.items)[number]) => {
      const row = t.initial;
      const name =
        "kind" in row
          ? [t.parent, row.kind, row.id, row.toolName].filter(Boolean).join("/")
          : [row.turnId, row.parentItemId, row.type, row.itemId].filter(Boolean).join("/");
      const state = (v: Record<string, unknown>) => {
        const flags = [
          v.status,
          v.done === true ? "done" : v.done === false ? "open" : undefined,
          v.final ? "final" : undefined,
          v.cancelled ? "cancelled" : undefined,
          v.outcome,
          v.decision,
          v.withheld ? "withheld" : undefined,
          v.workId && "work=" + v.workId,
          v.externalSessionId && "session=" + v.externalSessionId,
          v.requestId && "request=" + v.requestId,
          v.answers && "answers=" + v.answers,
          v.answeredBy && "answeredBy=" + v.answeredBy,
          v.background ? "background" : undefined,
          v.scope && "scope=" + v.scope,
          v.exitCode !== undefined ? "exit=" + v.exitCode : undefined,
        ].filter(Boolean);
        return flags.length ? " " + flags.join(" ") : "";
      };
      return (
        name +
        " #" +
        t.first +
        state(row) +
        t.changes
          .map(
            ({ at, patch }) =>
              " →" +
              at +
              (state(patch) ||
                " " +
                  Object.keys(patch)
                    .filter((k) => patch[k] !== undefined)
                    .join(",")),
          )
          .join("") +
        (t.until ? " ×" + t.until : "")
      );
    };
    const refs = frames(link).map((n) => {
      const { source, origin, event } = book.sample.frames[n - 1]!;
      const src = source ? source.sampleIndex + "." + source.frame : "补充";
      const scope = event.runId ?? ("agentId" in event ? event.agentId : undefined);
      const owner =
        event.type === "background_agent_completed" ? event.originClientMessageId : undefined;
      return (
        n +
        "=" +
        src +
        (origin === "adapted" ? "改" : "") +
        "/" +
        event.type +
        (scope ? "@" + scope : "") +
        (owner ? "(origin=" + owner + ")" : "") +
        (newEvents.has(event.type) ? "(旧无输入)" : "")
      );
    });
    rows.push(
      [
        link.old.map(describe).join(" + ") || "∅",
        " ⇔ ",
        link.items.map(describe).join(" + ") || "∅",
        "\n  ",
        refs.join(" "),
        "\n  ",
        reasons[link.rule],
      ].join(""),
    );
  }
  return rows;
}

// 纯查询，不载入 renderer、不写文件。按场景别名或录制编号和可选业务 id 查验收表。
if (import.meta.main) {
  const [name, id] = process.argv.slice(2);
  const { names } = matrix();
  if (!name) for (const aliases of names.values()) console.log(aliases.join(" / "));
  else {
    const sample = [...names].find(([, aliases]) => aliases.includes(name))?.[0];
    assert(sample, "未知场景");
    console.log(sample.name, "#首次出现 →更新 ×消失，来源为录制编号.原帧");
    console.log(
      "仅对照旧 stream，ask_user 等旁路未投递。缺 itemSource 的原片按默认 native 通道核对。",
    );
    const book = ledger(sample);
    for (const { at, e } of book.find("turn_complete")) {
      if (!e.agentId)
        console.log(
          e.runId,
          "#" + at,
          e.reason,
          e.completionKind ?? "",
          e.usage ? "含独立轮用量" : "",
          e.text ? "有最终回复" : "无最终回复",
        );
    }
    console.log(review(book, id).join("\n") || (id ? "无匹配条目" : "两侧均无条目"));
  }
}
