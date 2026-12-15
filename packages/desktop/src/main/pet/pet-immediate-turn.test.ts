import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPetLongTask, type PetLongTask } from "@cjhyy/code-shell-pet";
import { PetHostActionReceiptStore } from "./pet-host-action-receipts.js";
import { PetImmediateTurn } from "./pet-immediate-turn.js";
import {
  petDelegationTaskId,
  petDelegationClientMessageId,
  petDelegationSessionId,
} from "./pet-work-delegation-host.js";
import type { PetAutoDelegation } from "./pet-dispatch-service.js";

test("manager retries recover exact launches, journal refusals and keep later calls independent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mimi-immediate-"));
  const tasks = new Map<string, PetLongTask>();
  const starts: string[] = [];
  const corrections: (string | undefined)[] = [];
  let current = true;
  const filename = join(directory, "receipts.json");
  const setup = (
    externalManager = false,
    route = "desktop",
    messageId = externalManager ? "external-input" : "desktop-input",
  ) =>
    PetImmediateTurn.open({
      externalManager,
      sessionId: "manager",
      messageId,
      route,
      cwd: "/manager",
      workspaces: new Map([["one", "/one"]]),
      disclosed: [],
      reusable: new Map(),
      current: () => current,
      attachments: async () => [],
      refreshWorkspace: async () => true,
      refreshSession: async () => false,
      native: async () => true,
      control: async (task, action) => {
        if (action === "correct") {
          corrections.push(task.runId);
          return { status: "correction_queued", detail: "", allowedActions: ["inspect"] };
        }
        return {
          status: "stopped",
          detail: "worker stopped original",
          allowedActions: ["inspect"],
        };
      },
      receipts: new PetHostActionReceiptStore(filename),
      readTask: async (id) => tasks.get(id),
      start: async (request: PetAutoDelegation) => {
        const id = request.clientMessageId;
        const task = {
          ...createPetLongTask({
            id: petDelegationTaskId(id),
            originClientMessageId: id,
            requestClientMessageId: request.requestClientMessageId,
            objective: request.task,
            workspacePath: request.workspacePath,
            clientMessageId: petDelegationClientMessageId(id),
            sessionId: petDelegationSessionId(id),
            at: 1,
          }),
          status: "running" as const,
          startedAt: 2,
          runId: "run-" + id,
        };
        tasks.set(task.id, task);
        starts.push(id);
        return { taskId: task.id, sessionId: task.sessionId, cwd: "/one" };
      },
    });
  try {
    const turn = await setup();
    const first = {
      token: turn.token,
      callId: "first",
      delegation: { workspaceId: "one", objective: "review the document" },
    };
    await expect(turn.request("other", first)).rejects.toThrow("different turn");
    const [a, b] = await Promise.all([
      turn.request("manager", first),
      turn.request("manager", first),
    ]);
    expect(a).toEqual(b);
    const stop = {
      token: turn.token,
      callId: "stop-call",
      control: {
        selector: a.selector,
        workspaceId: "one",
        action: "cancel",
        text: "withdraw work",
      },
    };
    expect(await turn.control("manager", stop)).toMatchObject({ status: "stopped" });
    const later = await setup(false, "desktop", "next-user-input");
    const shared = { active: [{ taskId: a.taskId }] };
    const [prior] = await later.previousWork(shared);
    expect(prior?.selector).toBeDefined();
    expect(prior?.selector).not.toBe(a.selector);
    await expect(later.control("manager", { ...stop, token: later.token })).rejects.toThrow(
      "outside this turn",
    );
    expect(
      await later.control("manager", {
        ...stop,
        token: later.token,
        control: { ...stop.control, selector: prior!.selector },
      }),
    ).toMatchObject({ status: "stopped" });
    const elsewhere = await setup(false, "im:other:user", "next-user-input");
    expect(await elsewhere.previousWork(shared)).toEqual([]);
    const oldTask = tasks.get(a.taskId)!;
    // The launch has been acknowledged but the Host hasn't bound session_started yet.
    tasks.set(a.taskId, { ...oldTask, runId: undefined });
    const [binding] = await later.previousWork(shared);
    const correction = {
      token: later.token,
      callId: "edit-before-run",
      control: { ...stop.control, selector: binding!.selector, action: "correct", text: "revise" },
    };
    const early = await later.control("manager", correction);
    expect(binding!.allowedActions).toEqual(["inspect", "append", "cancel"]);
    expect(early).toMatchObject({ status: "unavailable", allowedActions: binding!.allowedActions });
    tasks.set(a.taskId, { ...oldTask, runId: "other-run" });
    expect(
      await later.control("manager", {
        ...correction,
        callId: "edit-after-replacement",
        control: { ...correction.control, selector: prior!.selector },
      }),
    ).toMatchObject({ status: "stale" });
    tasks.set(a.taskId, oldTask);
    expect(
      await later.control("manager", {
        ...correction,
        control: { ...correction.control, action: "inspect" },
      }),
    ).toMatchObject({ allowedActions: ["inspect", "append", "correct", "cancel"] });
    expect(await later.control("manager", { ...correction, callId: "edit-bound" })).toMatchObject({
      status: "correction_queued",
    });
    expect(corrections).toEqual([oldTask.runId]);
    tasks.set(a.taskId, { ...oldTask, attempt: 2, runId: "successor" });
    expect(await turn.control("manager", { ...stop, callId: "new-stop" })).toMatchObject({
      status: "stale",
    });
    expect(await turn.control("manager", stop)).toMatchObject({ status: "stopped" });
    tasks.set(a.taskId, oldTask);
    const second = await turn.request("manager", { ...first, callId: "second" });
    expect(second.taskId).not.toBe(a.taskId);
    const bad = {
      ...first,
      callId: "refused",
      delegation: { workspaceId: "unlisted", objective: "check" },
    };
    await expect(turn.request("manager", bad)).rejects.toThrow("target");
    const recovered = await setup();
    expect((await recovered.outcomes()).map((task) => task.taskId)).toEqual([
      a.taskId,
      second.taskId,
    ]);
    await expect(recovered.request("manager", { ...bad, token: recovered.token })).rejects.toThrow(
      "target",
    );
    await expect(
      recovered.request("manager", {
        ...first,
        token: recovered.token,
        delegation: bad.delegation,
      }),
    ).rejects.toThrow("different arguments");
    expect((await recovered.request("manager", { ...first, token: recovered.token })).taskId).toBe(
      a.taskId,
    );
    await expect(
      recovered.request("manager", {
        ...first,
        token: recovered.token,
        callId: "missing-original-id",
      }),
    ).rejects.toThrow("dispatch history");
    const external = await setup(true);
    const remote = {
      ...first,
      token: external.token,
      callId: "mcp-one",
      ticket: external.tickets![0],
    };
    expect((await external.request("manager", remote)).taskId).toBe(
      (await external.request("manager", { ...remote, callId: "mcp-two" })).taskId,
    );
    await expect(external.request("manager", { ...remote, ticket: "unknown" })).rejects.toThrow(
      "operation_ticket",
    );
    await expect(
      external.request("manager", {
        ...remote,
        delegation: { ...first.delegation, objective: "other" },
      }),
    ).rejects.toThrow("different arguments");
    current = false;
    await expect(turn.request("manager", first)).rejects.toThrow("no longer owns");
    expect(starts).toHaveLength(3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a turn that closes right after the start claim journals a refusal instead of a stuck claim", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mimi-immediate-close-"));
  let current = true;
  const starts: string[] = [];
  class ClosingReceipts extends PetHostActionReceiptStore {
    override async claim(...args: Parameters<PetHostActionReceiptStore["claim"]>) {
      const claim = await super.claim(...args);
      current = false;
      return claim;
    }
  }
  const filename = join(directory, "receipts.json");
  const setup = (receipts: PetHostActionReceiptStore) =>
    PetImmediateTurn.open({
      externalManager: false,
      sessionId: "manager",
      messageId: "desktop-input",
      route: "desktop",
      cwd: "/manager",
      workspaces: new Map([["one", "/one"]]),
      disclosed: [],
      reusable: new Map(),
      current: () => current,
      attachments: async () => [],
      refreshWorkspace: async () => true,
      refreshSession: async () => false,
      native: async () => true,
      control: async () => ({ status: "stopped", detail: "", allowedActions: ["inspect"] }),
      receipts,
      readTask: async () => undefined,
      start: async (request: PetAutoDelegation) => {
        starts.push(request.clientMessageId);
        throw Error("must not start after the turn closed");
      },
    });
  try {
    const turn = await setup(new ClosingReceipts(filename));
    const call = {
      token: turn.token,
      callId: "first",
      delegation: { workspaceId: "one", objective: "review the document" },
    };
    await expect(turn.request("manager", call)).rejects.toThrow("no longer owns");
    current = true;
    // The retried manager input sees the recorded refusal, not an endless
    // "awaiting confirmation" for a launch that never happened.
    const retry = await setup(new PetHostActionReceiptStore(filename));
    await expect(retry.request("manager", { ...call, token: retry.token })).rejects.toThrow(
      "no longer owns",
    );
    expect(starts).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["registered", "claimed", "admitted", "recorded"])(
  "recovers the original delegation after process exit at %s",
  async (boundary) => {
    const directory = await mkdtemp(join(tmpdir(), "mimi-delegation-restart-"));
    const fixture = fileURLToPath(
      new URL("../../../scripts/fixtures/mimi-delegation-restart.ts", import.meta.url),
    );
    try {
      for (const [mode, expected] of [
        ["terminate", 86],
        ["replay", 0],
      ] as const) {
        const child = spawnSync(process.execPath, [fixture, directory, boundary, mode], {
          encoding: "utf8",
          timeout: 10000,
        });
        if (child.error) throw child.error;
        expect({ status: child.status, error: child.stderr }).toEqual({
          status: expected,
          error: "",
        });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  25000,
);
