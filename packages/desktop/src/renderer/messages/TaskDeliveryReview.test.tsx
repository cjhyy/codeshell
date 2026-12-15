import { expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import type { ReviewGitDiffResult, ReviewDeliveryRequest } from "../../shared/review";

// Mount the content independently of the portal so a recycled task view can change its identity.
import { TaskDeliveryDiff } from "./TaskDeliveryReview";
function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}
function props(node: any) {
  return node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!];
}
function text(node: any): string {
  return node.nodeType === 3
    ? (node.nodeValue ?? node.textContent ?? "")
    : node.childNodes?.length
      ? Array.from(node.childNodes).map(text).join("")
      : (node.textContent ?? "");
}

test("changing the delivery clears old statistics, filters and diff before the next read resolves", async () => {
  ensureMiniDom();
  const previous = window.codeshell;
  const requests: Array<{
    sessionId: string;
    request: ReviewDeliveryRequest;
    resolve: (result: ReviewGitDiffResult) => void;
    reject: (error: Error) => void;
  }> = [];
  window.codeshell = {
    getReviewDiff: (sessionId: string, request: ReviewDeliveryRequest) =>
      new Promise<ReviewGitDiffResult>((resolve, reject) =>
        requests.push({ sessionId, request, resolve, reject }),
      ),
  } as unknown as typeof previous;
  const container = document.createElement("div");
  const root = createRoot(container);
  const run = async (action: () => void) =>
    act(async () => {
      action();
      await flushMicrotasks();
    });
  const render = (id: string) =>
    run(() =>
      root.render(<TaskDeliveryDiff parentSessionId="owner" job={{ id, startedAt: 123 }} />),
    );
  const click = (label: string) =>
    run(() => {
      const button = nodes(container).find(
        (node) => node.tagName === "BUTTON" && text(node) === label,
      );
      if (!button) throw new Error("missing " + label);
      props(button).onClick();
    });
  const result = (name: string, totalFiles: number): ReviewGitDiffResult => ({
    errors: [],
    repositories: [
      {
        repoRoot: "/main",
        rootId: "root",
        rootIds: ["root"],
        diff:
          "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+" + name + "\n",
        delivery: {
          worktree: "/tasks/" + name,
          branch: "topic-" + name,
          baseRef: "a".repeat(40),
          headRef: "b".repeat(40),
          totalFiles,
          hasUncommittedChanges: true,
          page: { offset: 0, shown: 1, matches: 1, deletions: totalFiles - 1 },
        },
      },
    ],
  });
  try {
    await render("cc-first");
    await run(() => requests[0]!.resolve(result("first", 1)));
    expect(text(container)).toContain("/tasks/first");
    expect(text(container)).toContain("交付时有未提交改动");
    expect(text(container)).toContain("会话工作树");
    expect(text(container)).toContain("/main");
    expect(text(container)).toContain("a".repeat(40) + ".." + "b".repeat(40));
    expect(
      nodes(container).some((node) => node.getAttribute?.("data-review-open-file") != null),
    ).toBe(false);
    await click("排除删除");
    // Keep the current task and total visible while navigating this task,
    // without leaving an old patch or old filtered counts on screen.
    expect(text(container)).toContain("/tasks/first");
    expect(text(container)).toContain("共 1 个文件");
    expect(text(container)).toContain("已显示 0");
    expect(text(container)).not.toContain("匹配 1");
    expect(nodes(container).some((node) => node.getAttribute?.("data-review-path") != null)).toBe(
      false,
    );
    expect(requests[1]?.request).toEqual({
      kind: "drive-delivery",
      jobId: "cc-first",
      startedAt: 123,
      page: { filter: "exclude", offset: 0, path: "" },
    });
    await run(() => requests[1]!.resolve(result("first", 7076)));
    expect(text(container)).toContain("已排除 7075");
    await click("刷新任务改动");
    expect(text(container)).toContain("已排除 7075");
    expect(text(container)).toContain("已显示 0");
    await render("cc-second");
    expect(text(container)).not.toContain("7076");
    expect(text(container)).not.toContain("first");
    expect(requests[3]?.request.page).toEqual({ filter: "all", offset: 0, path: "" });
    const mounted = result("second", 1);
    mounted.repositories[0]!.repoRoot = "/tasks/second";
    mounted.repositories[0]!.delivery!.sessionRoot = "/other-primary";
    await run(() => requests[3]!.resolve(mounted));
    await run(() => requests[2]!.resolve(result("stale", 7076)));
    expect(text(container)).toContain("/tasks/second");
    expect(text(container)).toContain("与会话工作树不同");
    expect(text(container)).toContain("/other-primary");
    expect(text(container)).not.toContain("stale");
    await click("刷新任务改动");
    await run(() => requests[4]!.reject(new Error("revoked")));
    expect(text(container)).toContain("revoked");
    expect(text(container)).not.toContain("second");
    await run(() =>
      root.render(
        <TaskDeliveryDiff
          parentSessionId="other"
          delivery={{ childSessionId: "child", id: "D".repeat(21) }}
        />,
      ),
    );
    expect(requests[5]?.sessionId).toBe("other");
    expect(requests[5]?.request).toMatchObject({
      kind: "delivery",
      childSessionId: "child",
      deliveryId: "D".repeat(21),
    });
    await run(() => requests[5]!.resolve(result("third", 1)));
    expect(text(container)).toContain("/tasks/third");
    await click("刷新任务改动");
    const large = result("third", 65);
    large.repositories[0]!.diff = "";
    const delivery = large.repositories[0]!.delivery!;
    delivery.page = { offset: 0, shown: 0, matches: 65, deletions: 64 };
    delivery.pageError = "32 MiB";
    await run(() => requests[6]!.resolve(large));
    expect(text(container)).toContain("已显示 0");
    expect(text(container)).toContain("32 MiB");
    await click("逐文件查看");
    expect(requests[7]?.request.page).toMatchObject({ offset: 0, single: true });
    await run(() => requests[7]!.resolve(result("third", 1)));
    await click("仅看删除");
    const empty = result("third", 1);
    empty.repositories[0]!.diff = "";
    empty.repositories[0]!.delivery!.page = { offset: 0, shown: 0, matches: 0, deletions: 0 };
    await run(() => requests[8]!.resolve(empty));
    expect(text(container)).toContain("没有符合筛选条件的文件");
    expect(text(container)).not.toContain("当前范围没有改动");
  } finally {
    await run(() => root.unmount());
    window.codeshell = previous;
  }
});
