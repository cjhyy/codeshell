import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import {
  fixture,
  user,
  tool,
  result,
  done,
  delta,
  project,
} from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";

for (const [modelStop, label] of [
  ["refused", "模型拒绝了这次请求。"],
  ["filtered", "模型提供方过滤了这次回复。"],
  [undefined, undefined],
] as const) {
  test(
    "live process visibility, partial reply and unique provider status on " +
      (modelStop ?? "ordinary completion"),
    async () => {
      ensureMiniDom();
      const frames = [
        user("test"),
        tool("step", "commandExecution", { command: "test" }),
        result("step", "visible"),
        delta("部分回复"),
      ];
      const end = done("部分回复", {
        outcome: { didWork: true, backgroundPending: false, ...(modelStop ? { modelStop } : {}) },
      });
      const f = await fixture(frames);
      const el = document.createElement("div"),
        root = createRoot(el);
      const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
      const nodes = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(nodes)];
      const text = (n: any): string =>
        n.childNodes?.length
          ? Array.from(n.childNodes).map(text).join("")
          : (n.nodeValue ?? n.textContent ?? "");
      const find = (key: string) => nodes(el).filter((n) => props(n)[key] !== undefined);
      try {
        await act(async () => {
          root.render(<SessionMessages client={f.client} />);
          await f.client.open("s");
        });
        const press = () =>
          act(async () =>
            props(find("data-process")[0]).onClick({ currentTarget: find("data-process")[0] }),
          );
        expect(find("data-tool-card")).toHaveLength(0);
        await press();
        expect(find("data-tool-card")).toHaveLength(1);
        const { items, itemsView, ...turn } = project([...frames, end, end]).open.turns[0]!;
        expect(itemsView).toBe("full");
        await act(async () => {
          for (const item of items!) f.send("session-v2/item/completed", { item });
          f.send("session-v2/turn/completed", { turn });
          f.send("session-v2/turn/completed", { turn });
        });
        expect(props(find("data-turn-id")[0])["data-turn-status"]).toBe("completed");
        expect(text(el).split("部分回复")).toHaveLength(2);
        expect(find("data-model-stop")).toHaveLength(label ? 1 : 0);
        // What the reader opened stays open however the turn ended.
        expect(find("data-tool-card")).toHaveLength(1);
        if (label) {
          expect(text(el).split(label)).toHaveLength(2);
          await press();
          expect(find("data-tool-card")).toHaveLength(0);
          expect(text(el)).toContain(label);
        }
      } finally {
        act(() => root.unmount());
        f.client.dispose();
      }
    },
  );
}
