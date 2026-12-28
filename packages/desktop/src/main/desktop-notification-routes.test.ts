import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type { CronJob, CronJobLifecycleEvent } from "@cjhyy/code-shell-core/internal";

import {
  notifyAutomationBrowserHandoff,
  notifyBackgroundResult,
  notifyMissingAutomationResumeTarget,
  notifyMissedAutomation,
  notifyStateTrouble,
  type DesktopNotificationSink,
} from "./desktop-notification-routes.js";
import type { DesktopNotificationInput } from "./desktop-notifier.js";

function fixture(): { sink: DesktopNotificationSink; calls: DesktopNotificationInput[] } {
  const calls: DesktopNotificationInput[] = [];
  return {
    calls,
    sink: {
      async notify(input) {
        calls.push(input);
        return "shown";
      },
    },
  };
}

function cronJob(): CronJob {
  return {
    id: "cron-1",
    name: "Review roadmap",
    runCount: 2,
  } as CronJob;
}

const backgroundResult = (
  payload: Record<string, unknown> = {},
  sessionId = "owner",
): Parameters<typeof notifyBackgroundResult>[1] => ({
  kind: "result",
  id: "result-1",
  from: { sessionId: "worker" },
  to: { sessionId },
  payload: {
    workId: "work-1",
    workKind: "shell",
    status: "failed",
    description: "Raw agent-facing description should not appear",
    finishedAt: 100,
    ...payload,
  },
});

function notifyResult(
  sink: DesktopNotificationSink,
  payload: Record<string, unknown>,
  sessionId?: string,
): void {
  notifyBackgroundResult(sink, backgroundResult(payload, sessionId));
}

describe("desktop notification routes", () => {
  it("names a damaged data file and what became of it, once per launch", async () => {
    const { sink, calls } = fixture();
    const file = "/data/pet/rules.json";
    const copy = `${file}.corrupt-1`;
    await notifyStateTrouble(sink, { file, copy, kind: "stopped" }, "zh");
    await notifyStateTrouble(sink, { file, copy, kind: "stopped" }, "zh");
    await notifyStateTrouble(sink, { file, copy, kind: "restarted" }, "en");
    await notifyStateTrouble(sink, { file, kind: "full" }, "en");
    await notifyStateTrouble(sink, { file, kind: "skipped" }, "zh");
    expect(calls.every((call) => call.urgent)).toBe(true);
    expect(calls.map(({ title, body }) => [title, body])).toEqual([
      [
        "数据文件已损坏：rules.json",
        `${file} 没有被改动，旁边留了一份副本。用到它的功能先停下，修好或移走它就会恢复。`,
      ],
      expect.anything(),
      [
        "Damaged data file: rules.json",
        `Its content is kept in ${copy}. It started over from empty.`,
      ],
      ["Mimi's task list is full", expect.stringContaining("Cancel tasks you no longer need")],
      ["有记录没有显示：rules.json", expect.stringContaining("也没有被删掉")],
    ]);
    expect(new Set(calls.map((call) => call.key)).size).toBe(4);
  });

  it("reports background work although scheduled tasks and Mimi's rules cannot start", async () => {
    // The production function, without booting Electron.
    const text = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const parsed = ts.createSourceFile("index.ts", text, ts.ScriptTarget.Latest, true);
    const start = parsed.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === "startDesktopAutomations",
    )!;
    const { outputText } = ts.transpileModule(start.getText(parsed), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    });
    const { sink, calls } = fixture();
    const listeners: Array<(envelope: unknown) => void> = [];
    const unused = () => ({});
    await runInNewContext(`${outputText}\nstartDesktopAutomations(Promise.resolve({}))`, {
      console: { error() {} },
      desktopHost: { automationListeners: new Set() },
      externalRuntime: {},
      admitRunThroughHost: unused,
      createDesktopAutomationExternal: unused,
      createAutomationResumeTurn: unused,
      cron: { start: async () => {} },
      mimiRuntime: { startRules: () => Promise.reject(new Error("cron.json is damaged")) },
      agentNotificationBus: {
        subscribe: (listener: (typeof listeners)[number]) => listeners.push(listener),
      },
      desktopNotifications: { notifyBackgroundResult },
      desktopNotifier: sink,
      taskInboxDisposers: [],
      taskInboxService: { scheduleRefresh() {}, start() {} },
    });
    for (const listener of listeners) listener(backgroundResult());
    expect(calls).toHaveLength(1);
  });

  it("opens the original scheduled session from its urgent browser handoff notice", async () => {
    const { sink, calls } = fixture();
    await notifyAutomationBrowserHandoff(sink, "scheduled-session", "receipt");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      key: "automation-browser-receipt",
      sessionId: "scheduled-session",
      urgent: true,
    });
  });

  it("marks a missing automation resume target urgent", async () => {
    const { sink, calls } = fixture();
    await notifyMissingAutomationResumeTarget(sink, cronJob());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.urgent).toBe(true);
    expect(calls[0]?.key).toHaveLength(64);
  });

  it("only turns missed lifecycle events into urgent desktop notices", async () => {
    const { sink, calls } = fixture();
    const job = cronJob();
    const event = { type: "job_missed", job } as CronJobLifecycleEvent;
    notifyMissedAutomation(
      sink,
      { deliveryKey: "missed-1", type: "automation.missed", text: "missed" },
      event,
    );
    await Promise.resolve();
    expect(calls).toEqual([
      { key: "missed-1", title: "定时任务已错过", body: "missed", urgent: true },
    ]);
  });

  it("maps background terminal status without notifying progress", async () => {
    const { sink, calls } = fixture();
    notifyBackgroundResult(sink, {
      kind: "progress",
      id: "progress-1",
      from: { sessionId: "child" },
      to: { sessionId: "parent" },
      payload: {
        workId: "work-1",
        workKind: "agent",
        status: "completed",
        description: "ignored",
        finishedAt: 100,
      },
    });
    notifyBackgroundResult(sink, {
      kind: "result",
      id: "result-1",
      from: { sessionId: "child" },
      to: { sessionId: "parent" },
      payload: {
        workId: "work-1",
        workKind: "agent",
        status: "cancelled",
        name: "整理学习笔记",
        description: "stopped",
        finishedAt: 100,
      },
    });
    await Promise.resolve();
    expect(calls).toEqual([
      {
        key: expect.stringMatching(/^[a-f0-9]{64}$/),
        title: "后台任务已取消",
        body: "整理学习笔记 · 任务已取消",
        sessionId: "parent",
      },
    ]);
  });

  it("identifies signal termination without claiming deliberate cancellation", async () => {
    const { sink, calls } = fixture();
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      notifyResult(sink, {
        command: "/usr/bin/node /project/server.js --token secret-value",
        signal,
        error: `Background shell work-1 exited with signal ${signal}. Use BashOutput("work-1") to inspect.`,
      });
    }
    await Promise.resolve();
    expect(calls.map((call) => call.title)).toEqual(["后台命令已终止", "后台命令已终止"]);
    expect(calls[0]?.body).toBe("node server.js · 收到 SIGTERM 信号，进程已终止");
    expect(calls[1]?.body).toBe("node server.js · 收到 SIGKILL 信号，进程已终止");
    expect(calls.every((call) => !/取消|主动|重启/u.test(call.body))).toBe(true);
  });

  it("includes a nonzero exit code and useful redacted error details", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, {
      command: "node server.js",
      exitCode: 2,
      error: "listen EADDRINUSE; api_key=private-value",
    });
    await Promise.resolve();
    expect(calls[0]).toEqual({
      key: expect.any(String),
      title: "后台命令失败",
      body: "node server.js · 退出码 2 · listen EADDRINUSE; api_key=[REDACTED]",
      sessionId: "owner",
    });
  });

  it("distinguishes the background work kinds and uses their names", async () => {
    const { sink, calls } = fixture();
    for (const workKind of ["agent", "video", "cc"]) {
      notifyResult(sink, { workKind, name: "整理学习笔记", status: "completed" });
    }
    await Promise.resolve();
    expect(calls.map((call) => call.title)).toEqual([
      "后台任务完成",
      "视频任务完成",
      "外部代理任务完成",
    ]);
    expect(calls.every((call) => call.body === "整理学习笔记 · 点击查看结果")).toBe(true);
  });

  it("names an untitled external task by its description instead of its job id", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, {
      workKind: "cc",
      workId: "cc-1a2b3c",
      description: "DriveAgent(claude): fix the flaky login test token=private-value",
      status: "completed",
    });
    notifyResult(sink, {
      workKind: "cc",
      name: "修登录测试",
      description: "ignored when a title exists",
      status: "completed",
    });
    await Promise.resolve();
    expect(calls.map((call) => call.body)).toEqual([
      "DriveAgent(claude): fix the flaky login test token=[REDACTED] · 点击查看结果",
      "修登录测试 · 点击查看结果",
    ]);
  });

  it("does not announce a run with denied operations as completed", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, {
      workKind: "cc",
      name: "修登录测试",
      status: "completed",
      permissionDenials: 3,
    });
    notifyResult(sink, {
      workKind: "cc",
      name: "提交修复",
      status: "failed",
      permissionDenials: 3,
      error: "[permissions] Stopped early: 3 consecutive operations were denied (Bash ×3)",
    });
    await Promise.resolve();
    expect(calls[0]).toMatchObject({
      title: "外部代理任务未全部完成",
      body: "修登录测试 · 有 3 个操作被权限拒绝，点击查看",
    });
    expect(calls[1]!.title).toBe("外部代理任务失败");
    expect(calls[1]!.body).toStartWith(
      "提交修复 · 被权限拦住，3 个操作被拒 · [permissions] Stopped early",
    );
  });

  it("tells operations the sandbox blocked apart from ones that were denied", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, { workKind: "cc", name: "写说明", status: "completed", sandboxBlocked: 2 });
    notifyResult(sink, {
      workKind: "cc",
      name: "写说明并提交",
      status: "completed",
      permissionDenials: 1,
      sandboxBlocked: 2,
    });
    await Promise.resolve();
    expect(calls[0]).toMatchObject({
      title: "外部代理任务未全部完成",
      body: "写说明 · 有 2 个操作被沙箱拦住，点击查看",
    });
    expect(calls[1]!.body).toBe(
      "写说明并提交 · 有 1 个操作被权限拒绝、2 个操作被沙箱拦住，点击查看",
    );
  });

  it("keeps shell identities useful without exposing command arguments", async () => {
    const { sink, calls } = fixture();
    for (const command of [
      "TOKEN='private environment value' /usr/bin/node '/Users/me/private path/server.js' --token private-token",
      "env PASSWORD=private-password python3 /tmp/worker.py --password private-argument",
      "curl -u user:private-password https://user:private-url-password@example.com",
      "python3 -c 'print(\"private code\")'",
      "bun run study-server --token private-token",
    ]) {
      notifyResult(sink, { command, exitCode: 1 });
    }
    await Promise.resolve();
    expect(calls.map((call) => call.body)).toEqual([
      "node server.js · 退出码 1",
      "python3 worker.py · 退出码 1",
      "curl · 退出码 1",
      "python3 · 退出码 1",
      "bun run study-server · 退出码 1",
    ]);
    expect(calls.every((call) => !call.body.includes("private"))).toBe(true);
  });

  it("identifies a server launched after a simple directory change", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, {
      command:
        "cd '/Users/admin/Documents/个人学习/代码学习/my-mini-gpt' && /opt/homebrew/bin/python3 learning_server.py --host 127.0.0.1 --port 8123",
      signal: "SIGTERM",
    });
    await Promise.resolve();
    expect(calls[0]?.body).toBe("python3 learning_server.py · 收到 SIGTERM 信号，进程已终止");
    expect(calls[0]?.body).not.toContain("my-mini-gpt");
    expect(calls[0]?.body).not.toContain("127.0.0.1");
  });

  it("bounds names and errors while keeping the failure cause visible", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, {
      workKind: "agent",
      name: "学习".repeat(100),
      error: "错误".repeat(200),
      exitCode: 1,
    });
    await Promise.resolve();
    expect(Array.from(calls[0]!.body).length).toBeLessThanOrEqual(180);
    expect(calls[0]!.body).toContain("退出码 1");
    expect(calls[0]!.body).toContain("…");
  });

  it("reads a long error once, however many secret words it holds", async () => {
    const { sink, calls } = fixture();
    for (const error of ["--atoken".repeat(25_000), "-".repeat(200_000), "token".repeat(40_000)]) {
      const started = performance.now();
      notifyResult(sink, { workKind: "agent", name: "Build", error });
      expect(performance.now() - started).toBeLessThan(1_000);
    }
    await Promise.resolve();
    expect(calls).toHaveLength(3);
  });

  it("redacts quoted secrets and command text embedded in errors", async () => {
    const { sink, calls } = fixture();
    const command = "node server.js --unknown-private-option private-value";
    notifyResult(sink, {
      command,
      exitCode: 2,
      error: `Failed: ${command}; password="private words"; --token 'private token'`,
    });
    await Promise.resolve();
    expect(calls[0]?.body).toBe(
      "node server.js · 退出码 2 · Failed: node server.js; password=[REDACTED] --token [REDACTED]",
    );
    expect(calls[0]?.body).not.toContain("private");
  });

  it("does not infer a signal from legacy English descriptions", async () => {
    const { sink, calls } = fixture();
    notifyResult(sink, {
      command: "node server.js",
      description: "Background shell exited (signal SIGTERM): node server.js",
    });
    await Promise.resolve();
    expect(calls[0]?.title).toBe("后台命令失败");
    expect(calls[0]?.body).toBe("node server.js · 执行失败，点击查看详情");
  });

  it("does not forward unsafe conversation targets", async () => {
    const { sink, calls } = fixture();
    for (const sessionId of ["../other", "s/other", "s\nother", "x".repeat(257)]) {
      notifyResult(sink, { command: "node server.js", exitCode: 1 }, sessionId);
    }
    await Promise.resolve();
    expect(calls).toEqual([]);
  });

  it("uses one semantic receipt key across duplicate envelope ids", async () => {
    const { sink, calls } = fixture();
    const payload = {
      workId: "work-stable",
      workKind: "shell",
      status: "completed",
      description: "done",
      finishedAt: 123,
    };
    notifyBackgroundResult(sink, {
      kind: "result",
      id: "first-envelope",
      from: { sessionId: "worker" },
      to: { sessionId: "owner" },
      payload: { ...payload, name: "updated label", error: "updated details", exitCode: 1 },
    });
    notifyBackgroundResult(sink, {
      kind: "result",
      id: "replayed-envelope",
      from: { sessionId: "worker" },
      to: { sessionId: "owner" },
      payload,
    });
    await Promise.resolve();

    expect(calls).toHaveLength(2);
    expect(calls[0]?.key).toBe(calls[1]?.key);
  });
});
