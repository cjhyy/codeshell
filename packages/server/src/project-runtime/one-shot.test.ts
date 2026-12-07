import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { validCloudForkRef } from "../account/cloud-sandbox-fork.js";
import { OneShotTasks, type OneShotTaskConfig } from "./one-shot.js";

const taskId = "0bfb2f13-9559-43b6-85f5-8553b5a271c4";
const image = "sha256:" + "a".repeat(64);
const owner = "owner-a";

test("one-shot runs reserve one container and cancel its exact ID", async () => {
  const data = await mkdtemp(join(tmpdir(), "one-shot-project-"));
  const calls: string[][] = [];
  let container = false;
  const containerId = "a".repeat(64);
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const command: NonNullable<OneShotTaskConfig["command"]> = async (args, signal, input) => {
    calls.push(args);
    if (args[0] === "create") {
      container = true;
      return containerId;
    }
    if (args[0] === "start") {
      expect(JSON.parse(input!)).toEqual({ id: taskId, prompt: "do a task" });
      started();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (args[0] === "ps") return container ? "a".repeat(12) : "";
    if (args[0] === "rm") {
      expect(args.at(-1)).toBe(containerId);
      container = false;
      return "";
    }
    throw new Error("Unexpected Docker operation");
  };
  const service = new OneShotTasks(data, "fixture", { owners: [owner, "owner-b"], image, command });
  try {
    expect(
      (await service.start(owner, taskId, { prompt: "do a task" }, async () => {})).state,
    ).toBe("running");
    await running;
    expect(
      (await service.start(owner, taskId, { prompt: "do a task" }, async () => {})).state,
    ).toBe("running");
    await expect(
      service.start(owner, taskId, { prompt: "different" }, async () => {}),
    ).rejects.toThrow("another request");
    await expect(service.cancel("owner-b", taskId)).rejects.toThrow("Task not found");
    expect(calls.filter(([action]) => action === "create")).toHaveLength(1);
    expect(calls[0]).toContain("--read-only");
    expect(calls[0]).toContain("none");
    expect(calls[0]).not.toContain("/var/run/docker.sock");
    expect((await service.cancel(owner, taskId)).state).toBe("cancelled");
    expect(calls.find(([action]) => action === "start")).toEqual(["start", "-ai", containerId]);
    expect(container).toBe(false);
    expect((await service.get(owner, taskId)).finishedAt).toBeGreaterThan(0);
  } finally {
    await service.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("one-shot keeps the result after container deletion", async () => {
  const data = await mkdtemp(join(tmpdir(), "one-shot-project-"));
  let container = false;
  const command: NonNullable<OneShotTaskConfig["command"]> = async (args) => {
    switch (args[0]) {
      case "create":
        container = true;
        return "a".repeat(64);
      case "start":
        return '{"type":"result","text":"done"}';
      case "inspect":
        return "0\n";
      case "ps":
        return container ? "a".repeat(12) : "";
      case "rm":
        container = false;
        return "";
      default:
        throw new Error("Unexpected Docker operation");
    }
  };
  const service = new OneShotTasks(data, "fixture", { owners: [owner], image, command });
  try {
    await service.start(owner, taskId, { prompt: "do a task" }, async () => {});
    let result = await service.get(owner, taskId);
    for (let attempt = 0; attempt < 30 && result.state === "running"; attempt++) {
      await Bun.sleep(5);
      result = await service.get(owner, taskId);
    }
    expect(result).toMatchObject({
      state: "succeeded",
      journal: '{"type":"result","text":"done"}',
    });
    expect(container).toBe(false);
    expect((await service.list(owner))[0]?.journal).toBeUndefined();
  } finally {
    await service.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("an accepted sandbox fork survives revocation of the initiating Desktop session", async () => {
  const data = await mkdtemp(join(tmpdir(), "one-shot-fork-"));
  let start!: () => void;
  const running = new Promise<void>((resolve) => {
    start = resolve;
  });
  const fork = {
    ref: "refs/heads/topic",
    commit: "a".repeat(40),
    sourceRange: { sessionId: "native", fromEventId: "start", toEventId: "end" },
    sourceEventCount: 2,
  };
  const service = new OneShotTasks(data, "fixture", {
    owners: [owner],
    image,
    async issueModelLease(request) {
      expect(request.source).toEqual({ ref: fork.ref, commit: fork.commit });
      return {
        name: "fixture",
        token: "secret",
        baseUrl: "https://models.invalid/v1",
        git: {
          url: "https://git.invalid/owner/project",
          base: fork.ref,
          authorization: "Bearer fixture",
        },
      };
    },
    async command(args, signal, payload) {
      if (args[0] === "create") return "a".repeat(64);
      if (args[0] === "start") {
        expect(JSON.parse(payload!).fork).toEqual(fork);
        start();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return "";
    },
  });
  try {
    const submission = {
      prompt: "Continue",
      context: "Handoff",
      repository: "owner/project",
      fork,
    };
    await service.start(owner, taskId, submission, async () => {}, "desktop-login");
    await running;
    service.revokeSession("desktop-login");
    expect((await service.get(owner, taskId)).state).toBe("running");
    await expect(
      service.start(
        owner,
        taskId,
        { ...submission, fork: { ...fork, commit: "b".repeat(40) } },
        async () => {},
      ),
    ).rejects.toThrow("another request");
    expect((await service.cancel(owner, taskId)).state).toBe("cancelled");
  } finally {
    await service.close();
    await rm(data, { recursive: true, force: true });
  }
});

test("a sandbox fork never targets main or master", () => {
  expect(validCloudForkRef("refs/heads/topic")).toBe(true);
  expect(validCloudForkRef("refs/heads/main")).toBe(false);
  expect(validCloudForkRef("refs/heads/master")).toBe(false);
  expect(validCloudForkRef("refs/heads/team/main")).toBe(true);
});
