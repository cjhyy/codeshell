import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import { delta, done, fixture, user, type Frame } from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";

const model = (extra: object = {}): Frame => ({
  type: "turn_model",
  id: "opus",
  name: "Opus 5.6",
  effort: "high",
  ...extra,
});

for (const [name, frames, line] of [
  ["a finished turn", [user("q"), model(), delta("a"), done("a")], "Opus 5.6 · high · 已完成"],
  ["a running turn", [user("q"), model(), delta("a")], "Opus 5.6 · high · 进行中"],
  [
    "a model without an effort",
    [user("q"), { type: "turn_model", id: "external-cli" }, delta("a"), done("a")],
    "external-cli · 已完成",
  ],
  ["a turn that recorded none", [user("q"), delta("a"), done("a")], undefined],
] as const) {
  test("the turn's own line names its model: " + name, async () => {
    ensureMiniDom();
    const f = await fixture([...frames]);
    const el = document.createElement("div"),
      root = createRoot(el);
    const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
    const nodes = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(nodes)];
    try {
      await act(async () => {
        root.render(<SessionMessages client={f.client} />);
        await f.client.open("s");
      });
      const lines = nodes(el).filter((n) => props(n)["data-turn-model"]);
      expect(lines.map((n) => props(n).children)).toEqual(line ? [line] : []);
    } finally {
      act(() => root.unmount());
      f.client.dispose();
    }
  });
}
