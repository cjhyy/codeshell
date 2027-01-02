import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { GoalProgressView, type GoalExtendOpts } from "./GoalProgressView";

function buttons(node: Node): HTMLElement[] {
  return [
    ...((node as HTMLElement).tagName === "BUTTON" ? [node as HTMLElement] : []),
    ...Array.from(node.childNodes).flatMap(buttons),
  ];
}
const props = (node: HTMLElement) =>
  (node as unknown as Record<string, { onClick(): void; disabled?: boolean }>)[
    Object.keys(node).find((name) => name.startsWith("__reactProps$"))!
  ]!;

test("a failed extension can be asked for again, as the same request", async () => {
  ensureMiniDom();
  const container = document.createElement("div");
  const root = createRoot(container);
  const asked: GoalExtendOpts[] = [];
  const answers: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const click = () =>
    act(async () => {
      props(buttons(container)[0]!).onClick();
      await flushMicrotasks();
    });
  const answer = (settle: () => void) =>
    act(async () => {
      settle();
      await flushMicrotasks();
    });
  try {
    await act(async () =>
      root.render(
        <GoalProgressView
          message={{
            kind: "goal_progress", id: "near", goalId: "g", status: "approaching_limit",
            round: 9, turnsRemaining: 1, nearest: "turns",
          }}
          onExtend={(opts) => {
            asked.push(opts);
            return new Promise<void>((resolve, reject) => answers.push({ resolve, reject }));
          }}
        />,
      ),
    );
    await click();
    expect(props(buttons(container)[0]!).disabled).toBe(true);
    await answer(() => answers[0]!.reject(Error("timed out")));
    expect(props(buttons(container)[0]!).disabled).toBe(false);
    await click();
    expect(asked).toHaveLength(2);
    expect(asked[0]!.operationId).toBeString();
    expect(asked[1]).toEqual(asked[0]!);
    await answer(() => answers[1]!.resolve());
    expect(buttons(container)).toEqual([]);
  } finally {
    await act(async () => root.unmount());
  }
});
