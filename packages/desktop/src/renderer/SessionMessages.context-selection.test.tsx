import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  all,
  cleanup,
  content,
  delayed,
  exchange,
  host,
  props,
  tick,
} from "./test-utils/v3Host.fixture";
import { ensureMiniDom } from "./test-utils/renderHook";
import { SessionMessages } from "./messages/session/SessionMessages";

const result = { mode: "selection", sessionId: "target" };
async function picker(page?: number) {
  ensureMiniDom();
  const f = await host(
    {
      s: [
        ...exchange("a", "first", "one"),
        ...exchange("b", "same", "two"),
        ...exchange("c", "same", "three"),
      ],
      other: exchange("d", "other", "four"),
    },
    page,
  );
  await f.client.open("s");
  const el = document.createElement("div"),
    root = createRoot(el);
  const calls: unknown[] = [],
    active: boolean[] = [],
    changes: boolean[] = [],
    titles: unknown[] = [];
  let summaries = 0;
  const replies = [delayed(), delayed()];
  const descriptor = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: {
      forkSession: (input: unknown) => replies[calls.push(input) - 1]!.promise,
    },
  });
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
    if (descriptor) Object.defineProperty(window, "codeshell", descriptor);
    else Reflect.deleteProperty(window, "codeshell");
  });
  const render = (request: number) =>
    act(async () => {
      root.render(
        <SessionMessages
          client={f.client}
          actions={{
            contextSelection: {
              request,
              onChange: (value) => changes.push(value),
              onCreated: (result, options) => {
                active.push(options!.shouldActivate());
                titles.push(result.titleSuggestion);
              },
              onSummarize: () => {
                summaries++;
              },
            },
          }}
        />,
      );
      await tick();
    });
  const find = (key: string, value: unknown) =>
    all(el)
      .map(props)
      .find((p) => p[key] === value);
  const turn = (i: number) => find("data-context-turn-index", i);
  const merge = () => find("data-context-action", "merge");
  const click = (p: any) =>
    act(() => {
      p.onClick();
    });
  const switchToOther = () =>
    act(async () => {
      await f.client.open("other");
      await tick();
    });
  const finish = (fail = false, n = 0) =>
    act(async () => {
      if (fail) replies[n]!.reject(Error("copy failed"));
      else replies[n]!.resolve(result);
      await tick();
    });
  await render(0);
  expect(merge()).toBeUndefined();
  await render(1);
  return {
    el,
    turn,
    merge,
    find,
    click,
    switchToOther,
    finish,
    render,
    calls,
    active,
    changes,
    titles,
    summaries: () => summaries,
    client: f.client,
  };
}

test("selection clears on a new Session and does not consume a previous request again", async () => {
  const p = await picker();
  p.click(p.turn(0));
  await p.switchToOther();
  expect(p.merge()).toBeUndefined();
  expect(p.changes.at(-1)).toBe(false);
  await p.render(2);
  expect(p.turn(0)["aria-pressed"]).toBe(false);
});
test("cancel during a copy does not close or send a command to the source", async () => {
  const p = await picker();
  p.click(p.turn(0));
  p.click(p.merge());
  const cancel = all(p.el)
    .map(props)
    .find(
      (x) =>
        x.onClick &&
        x["aria-label"] &&
        !x["data-context-action"] &&
        x["aria-pressed"] === undefined,
    );
  p.click(cancel);
  expect(p.merge().disabled).toBe(true);
  expect(p.calls).toHaveLength(1);
  await p.finish();
  expect(p.active).toEqual([true]);
  expect(p.merge()).toBeUndefined();
});
test("a deferred success registers without taking focus from another Session", async () => {
  const p = await picker();
  p.click(p.turn(0));
  p.click(p.merge());
  await p.switchToOther();
  await p.finish();
  expect(p.active).toEqual([false]);
  expect(p.titles).toEqual(["first"]);
});
test("a deferred failure cannot surface in another Session", async () => {
  const p = await picker();
  p.click(p.turn(0));
  p.click(p.merge());
  await p.switchToOther();
  await p.finish(true);
  expect(content(p.el)).not.toContain("copy failed");
  expect(p.merge()).toBeUndefined();
});
test("picked turns and tools freeze synchronously, even for stale handlers", async () => {
  const p = await picker();
  p.click(p.turn(1));
  const second = p.turn(0),
    checkbox = p.find("type", "checkbox");
  act(() => {
    p.merge().onClick();
    second.onClick();
    checkbox.onChange({ currentTarget: { checked: true } });
  });
  expect(p.turn(0).disabled).toBe(true);
  expect(p.turn(0)["aria-pressed"]).toBe(false);
  expect(p.find("type", "checkbox").checked).toBe(false);
  await p.finish();
});
test("coalesces clicks, retains selection on failure and unlocks retry", async () => {
  const p = await picker();
  p.click(p.turn(1));
  const merge = p.merge();
  act(() => {
    merge.onClick();
    merge.onClick();
  });
  expect(p.calls).toHaveLength(1);
  await p.finish(true);
  expect(content(p.el)).toContain("copy failed");
  expect(p.turn(1)["aria-pressed"]).toBe(true);
  p.click(p.merge());
  expect(p.calls[1]).toEqual(p.calls[0]);
  await p.finish(false, 1);
  expect(p.active).toEqual([true]);
});
test("sends the snapshot and chosen turns in source order, without the intervening turn", async () => {
  const p = await picker();
  p.click(p.turn(2));
  p.click(p.turn(0));
  act(() => p.find("type", "checkbox").onChange({ currentTarget: { checked: true } }));
  p.click(p.merge());
  expect(p.calls).toEqual([
    {
      mode: "selection",
      sourceSessionId: "s",
      incarnation: "stream",
      watermark: 9,
      turnIds: ["a", "c"],
      includeToolHistory: true,
    },
  ]);
  await p.finish();
  expect(p.titles).toEqual(["first"]);
});
test("with nothing picked the action asks the source model for a summary", async () => {
  const p = await picker();
  p.click(p.merge());
  expect(p.summaries()).toBe(1);
  expect(p.calls).toEqual([]);
  expect(p.merge()).toBeUndefined();
});
test("a paged tail keeps its identity when earlier identical prompts are prepended", async () => {
  const p = await picker(1);
  p.click(p.turn(0));
  await act(async () => {
    await p.client.current!.older();
    await tick();
  });
  expect(p.client.current!.state.turns.map((t) => t.turnId)).toEqual(["a", "b", "c"]);
  expect(p.turn(2)["aria-pressed"]).toBe(true);
  p.click(p.merge());
  expect(p.calls[0]).toMatchObject({ turnIds: ["c"], includeToolHistory: false });
  await p.finish();
});
