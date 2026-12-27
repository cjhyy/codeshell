import { describe, expect, test } from "bun:test";
import {
  PanelAppAgentTaskService,
  type PanelAgentTaskOwner,
  type PanelAgentTaskRuntime,
} from "./panel-app-agent-task-service.js";

function owner(): PanelAgentTaskOwner {
  return {
    guestId: 7,
    ownerWebContentsId: 9,
    appId: "video-download",
    appTitle: "Video Download",
    projectPath: "/repo",
    cwd: "/repo",
    bucket: "repo::session",
    availableSkills: ["video-download:video-download-setup"],
    permissions: ["agent.task", "process"],
  };
}

describe("PanelAppAgentTaskService", () => {
  test("runs an isolated bounded task and publishes its result", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const events: Array<{ status: string; text?: string }> = [];
    const runtime: PanelAgentTaskRuntime = {
      run: async (input) => {
        calls.push(input as unknown as Record<string, unknown>);
        return {
          text: "ready",
          reason: "completed",
          usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
        };
      },
      cancel: async () => undefined,
      close: async () => undefined,
      rebind: () => undefined,
    };
    let id = 0;
    const service = new PanelAppAgentTaskService(
      runtime,
      (_owner, task) => events.push({ status: task.status, text: task.result?.text }),
      () => 100 + id,
      () => String(++id),
    );

    const started = service.start(owner(), {
      prompt: "initialize",
      label: "Initialize downloader",
      key: "setup",
      model: "fast-model",
      skill: "video-download:video-download-setup",
      toolNames: ["Panel", "Bash"],
      maxTurns: 12,
    });
    expect(started.status).toBe("running");
    await new Promise((resolve) => setTimeout(resolve, 0));

    const completed = service.get(owner(), started.id);
    expect(completed.status).toBe("completed");
    expect(completed.result?.text).toBe("ready");
    expect(calls[0]).toMatchObject({
      sessionId: "panel-task-2",
      model: "fast-model",
      toolNames: ["Panel", "Bash", "Skill"],
      skillNames: ["video-download:video-download-setup"],
      maxTurns: 12,
      maxContextTokens: 32768,
    });
    expect(events.map((event) => event.status)).toEqual(["queued", "running", "completed"]);
    expect(completed.model).toBe("fast-model");
  });

  test("related setup Skills are explicitly allowlisted without granting other app Skills", async () => {
    const calls: PanelAgentTaskRuntime extends { run(input: infer I): unknown } ? I[] : never = [];
    const runtime: PanelAgentTaskRuntime = {
      run: async (input) => {
        calls.push(input);
        return { text: "ready" };
      },
      cancel: async () => {},
      close: async () => {},
      rebind: () => {},
    };
    const service = new PanelAppAgentTaskService(runtime, () => {});
    const context = {
      ...owner(),
      availableSkills: ["video-studio:video-production", "video-studio:tts-setup"],
    };
    service.start(context, {
      prompt: "安装指定引擎",
      label: "配音准备",
      skill: "video-studio:video-production",
      skills: ["video-studio:tts-setup"],
      toolNames: ["Panel"],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls[0]!.skillNames).toEqual(context.availableSkills);
    expect(calls[0]!.toolNames).toEqual(["Panel", "Skill"]);
    for (const skills of [["other:secret"], "video-studio:tts-setup", [null]])
      expect(() => service.start(context, { prompt: "x", label: "x", skills })).toThrow(/bundled/);
  });

  test("deduplicates an active key and rejects another app's Skill", async () => {
    let finish = (): void => undefined;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const runtime: PanelAgentTaskRuntime = {
      run: async () => {
        await blocked;
        return { text: "done" };
      },
      cancel: async () => undefined,
      close: async () => undefined,
      rebind: () => undefined,
    };
    const service = new PanelAppAgentTaskService(runtime, () => undefined);
    const first = service.start(owner(), { prompt: "a", label: "A", key: "setup" });
    const second = service.start(owner(), { prompt: "b", label: "B", key: "setup" });
    expect(second.id).toBe(first.id);
    expect(() =>
      service.start(owner(), {
        prompt: "x",
        label: "X",
        skill: "other:secret",
      }),
    ).toThrow(/not bundled/);
    expect(() => service.start(owner(), { prompt: "x", label: "X", model: "bad\nmodel" })).toThrow(
      /connection id/,
    );
    finish();
  });

  test("cancels a running task and rebinds it to the current panel bucket", async () => {
    let rejectRun = (_error: Error): void => undefined;
    const running = new Promise<never>((_resolve, reject) => {
      rejectRun = reject;
    });
    const cancelled: string[] = [];
    const rebound: string[] = [];
    const runtime: PanelAgentTaskRuntime = {
      run: async () => running,
      cancel: async (sessionId) => {
        cancelled.push(sessionId);
        rejectRun(new Error("cancelled"));
      },
      close: async () => undefined,
      rebind: (_sessionId, nextOwner) => rebound.push(nextOwner.bucket),
    };
    const service = new PanelAppAgentTaskService(
      runtime,
      () => undefined,
      Date.now,
      () => "fixed",
    );
    const started = service.start(owner(), { prompt: "work", label: "Work" });
    const nextOwner = { ...owner(), bucket: "repo::next" };
    service.rebind(nextOwner);
    await service.cancel(nextOwner, started.id);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(rebound).toEqual(["repo::next"]);
    expect(cancelled).toEqual(["panel-task-fixed"]);
    expect(service.get(nextOwner, started.id).status).toBe("cancelled");
  });

  test("publishes bounded progress and marks a model error as failed", async () => {
    const events: Array<{ status: string; activity: number; error?: string }> = [];
    const runtime: PanelAgentTaskRuntime = {
      run: async (input) => {
        input.onProgress({
          kind: "model",
          status: "running",
          message: "AI is planning the next step",
        });
        input.onProgress({
          kind: "tool",
          status: "running",
          message: "Running Bash",
          toolName: "Bash",
        });
        input.onProgress({
          kind: "error",
          status: "failed",
          message: "Authentication failed — the API key was rejected.",
        });
        return {
          text: "",
          reason: "model_error",
          error: "Authentication failed — the API key was rejected.",
        };
      },
      cancel: async () => undefined,
      close: async () => undefined,
      rebind: () => undefined,
    };
    const service = new PanelAppAgentTaskService(runtime, (_owner, task) => {
      events.push({
        status: task.status,
        activity: task.activity?.length ?? 0,
        ...(task.error ? { error: task.error } : {}),
      });
    });

    const started = service.start(owner(), { prompt: "initialize", label: "Initialize" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const failed = service.get(owner(), started.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("API key was rejected");
    expect(failed.activity).toHaveLength(3);
    expect(failed.activity?.[1]).toMatchObject({
      kind: "tool",
      status: "running",
      toolName: "Bash",
    });
    expect(events.at(-1)).toMatchObject({ status: "failed", activity: 3 });
  });
});
