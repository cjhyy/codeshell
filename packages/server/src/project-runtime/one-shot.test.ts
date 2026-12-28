import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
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

// A controlled `docker` executable on PATH. `start -ai` forks a separate
// "container" process like the real engine, so killing the control CLI alone
// leaves it running until `rm -fv`. No Docker daemon or image is involved.
// Shell expansions are written as %{...} so the template does not interpolate them.
const fakeDocker = String.raw`#!/bin/sh
d="$FAKE_DOCKER_DIR"
printf '%s\n' "$*" >> "$d/calls"
cmd="$1"; shift
last=""; for a in "$@"; do last="$a"; done
case "$cmd" in
create)
  name=""
  while [ $# -gt 0 ]; do [ "$1" = "--name" ] && name="$2"; shift; done
  n=$(( $(cat "$d/counter" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$d/counter"
  id=$(printf '%064x' "$n")
  echo "$name" > "$d/c-$id"
  echo "$id";;
start)
  input=$(cat)
  case "$input" in
    *'"prompt":"wait'*) sleep 300 & echo "$!" > "$d/pid-$last.tmp"; mv "$d/pid-$last.tmp" "$d/pid-$last"; wait;;
    *'"prompt":"fail'*) echo '{"type":"error","text":"failed"}'; echo 3 > "$d/exit-$last"; exit 3;;
    *) echo "{\"type\":\"result\",\"container\":\"$last\"}"; echo 0 > "$d/exit-$last";;
  esac;;
inspect) cat "$d/exit-$last";;
ps)
  name=""; fmt=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --filter) case "$2" in name=*) name=$(printf '%s' "$2" | sed 's/^name=^\///; s/\$$//');; esac; shift;;
      --format) fmt="$2"; shift;;
    esac
    shift
  done
  for f in "$d"/c-*; do
    [ -e "$f" ] || continue
    id=%{f##*/c-}; n=$(cat "$f")
    if [ -z "$name" ] || [ "$n" = "$name" ]; then
      if [ "$fmt" = "{{.Names}}" ]; then echo "$n"; else printf '%s\n' "$id" | cut -c1-12; fi
    fi
  done;;
rm)
  for f in "$d"/c-"$last"*; do
    [ -e "$f" ] || continue
    id=%{f##*/c-}
    [ -f "$d/pid-$id" ] && kill -9 "$(cat "$d/pid-$id")" 2>/dev/null
    rm -f "$f" "$d/pid-$id"
  done;;
esac
`.replaceAll("%{", "${");

async function withFakeDocker(
  run: (fixture: {
    data: string;
    state: string;
    calls: () => Promise<string[]>;
    containers: () => Promise<string[]>;
    containerPid: () => Promise<number>;
    /** Live fake `docker` CLI processes (the controller's own children). */
    controlProcesses: () => string[];
  }) => Promise<void>,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "one-shot-fake-docker-")));
  const bin = join(root, "bin");
  const state = join(root, "state");
  await mkdir(bin);
  await mkdir(state);
  await writeFile(join(bin, "docker"), fakeDocker, { mode: 0o700 });
  const previous = { path: process.env.PATH, dir: process.env.FAKE_DOCKER_DIR };
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  process.env.FAKE_DOCKER_DIR = state;
  const pids: number[] = [];
  try {
    await run({
      data: join(root, "receipts"),
      state,
      calls: async () =>
        (await readFile(join(state, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean),
      containers: async () => (await readdir(state)).filter((name) => name.startsWith("c-")),
      controlProcesses: () =>
        spawnSync("ps", ["-axo", "command"], { encoding: "utf8" })
          .stdout.split("\n")
          .filter((line) => line.includes(join(bin, "docker"))),
      async containerPid() {
        for (let attempt = 0; attempt < 400; attempt++) {
          const file = (await readdir(state)).find((name) => /^pid-[a-f0-9]{64}$/.test(name));
          if (file) {
            const pid = Number(await readFile(join(state, file), "utf8"));
            pids.push(pid);
            return pid;
          }
          await Bun.sleep(5);
        }
        throw new Error("fake container did not start");
      },
    });
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already reaped by the controller */
      }
    }
    process.env.PATH = previous.path;
    if (previous.dir === undefined) delete process.env.FAKE_DOCKER_DIR;
    else process.env.FAKE_DOCKER_DIR = previous.dir;
    await rm(root, { recursive: true, force: true });
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function expectContainerStopped(pid: number) {
  // The fake CLI sends SIGKILL to a separate process. A signal can still be
  // pending when rm returns, and an orphan can retain its PID until init reaps it.
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!alive(pid)) return;
    const state = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
    if (state.status === 0 && state.stdout.trim().startsWith("Z")) return;
    await Bun.sleep(10);
  }
  expect(alive(pid)).toBe(false);
}

async function settled(service: OneShotTasks, who: string, id: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const receipt = await service.get(who, id);
    if (receipt.state !== "running") return receipt;
    await Bun.sleep(5);
  }
  throw new Error("task did not settle");
}

test("cancelling a running task kills its container process once, even when cancelled twice", async () => {
  await withFakeDocker(async ({ data, calls, containers, containerPid, controlProcesses }) => {
    const service = new OneShotTasks(data, "fixture", { owners: [owner], image });
    try {
      await service.start(owner, taskId, { prompt: "wait" }, async () => {});
      const pid = await containerPid();
      expect(alive(pid)).toBe(true);
      expect(controlProcesses()).toHaveLength(1);
      const [first, second] = await Promise.all([
        service.cancel(owner, taskId),
        service.cancel(owner, taskId),
      ]);
      expect(first.state).toBe("cancelled");
      expect(second).toEqual(first);
      expect(first.cleanupPending).toBeUndefined();
      await expectContainerStopped(pid);
      expect(await containers()).toEqual([]);
      expect(controlProcesses()).toEqual([]);
      expect(await service.cancel(owner, taskId)).toEqual(first);
      expect((await calls()).filter((call) => call.startsWith("rm "))).toHaveLength(1);
      expect((await calls()).filter((call) => call.startsWith("create "))).toHaveLength(1);
    } finally {
      await service.close();
    }
  });
});

test("a failing task and a waiting task of another owner never cross", async () => {
  const other = "1c0fd2a5-7f4f-4c7e-9a43-0d6a5d1d7a01";
  await withFakeDocker(async ({ data, containers, containerPid }) => {
    const service = new OneShotTasks(data, "fixture", { owners: [owner, "owner-b"], image });
    try {
      await service.start(owner, taskId, { prompt: "wait" }, async () => {});
      const pid = await containerPid();
      await service.start("owner-b", other, { prompt: "fail now" }, async () => {});
      const failed = await settled(service, "owner-b", other);
      expect(failed.state).toBe("failed");
      expect(failed.journal).toContain('"type":"error"');
      expect(failed.cleanupPending).toBeUndefined();
      // The other owner's task is untouched by the failure and its cleanup.
      expect((await service.get(owner, taskId)).state).toBe("running");
      expect(alive(pid)).toBe(true);
      await expect(service.cancel("owner-b", taskId)).rejects.toThrow("Task not found");
      await expect(service.get(owner, other)).rejects.toThrow("Task not found");
      expect((await service.cancel(owner, taskId)).state).toBe("cancelled");
      await expectContainerStopped(pid);
      expect(await containers()).toEqual([]);
    } finally {
      await service.close();
    }
  });
});

test("a successful run keeps its journal and stopping the service cancels and reaps the rest", async () => {
  const other = "1c0fd2a5-7f4f-4c7e-9a43-0d6a5d1d7a01";
  await withFakeDocker(async ({ data, containers, containerPid }) => {
    const service = new OneShotTasks(data, "fixture", { owners: [owner, "owner-b"], image });
    await service.start("owner-b", other, { prompt: "done" }, async () => {});
    const done = await settled(service, "owner-b", other);
    expect(done.state).toBe("succeeded");
    expect(JSON.parse(done.journal!).type).toBe("result");
    await service.start(owner, taskId, { prompt: "wait" }, async () => {});
    const pid = await containerPid();
    await service.close();
    expect((await service.get(owner, taskId)).state).toBe("cancelled");
    await expectContainerStopped(pid);
    expect(await containers()).toEqual([]);
    // A restarted controller finds nothing to reap and keeps finished results.
    const restarted = new OneShotTasks(data, "fixture", { owners: [owner, "owner-b"], image });
    await restarted.recover();
    expect((await restarted.get("owner-b", other)).journal).toBe(done.journal);
  });
});

test("cancelling while the model lease is pending never creates a container", async () => {
  await withFakeDocker(async ({ data, calls }) => {
    let leased!: () => void;
    const pending = new Promise<void>((resolve) => {
      leased = resolve;
    });
    const service = new OneShotTasks(data, "fixture", {
      owners: [owner],
      image,
      async issueModelLease(_identity, signal) {
        leased();
        await new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
        throw new Error("unreachable");
      },
    });
    try {
      await service.start(owner, taskId, { prompt: "wait" }, async () => {});
      await pending;
      expect((await service.cancel(owner, taskId)).state).toBe("cancelled");
      expect(await calls()).toEqual([]);
    } finally {
      await service.close();
    }
  });
});
