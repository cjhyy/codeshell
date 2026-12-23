import { expect, test } from "bun:test";
import type { LocalSessionPort, LocalSessionResult } from "@cjhyy/code-shell-core/session-v2";
import { connectLocalSession } from "./local.js";

test("local terminal acceptance is independent of successful or lost completion", async () => {
  let submitted = 0;
  let closed = 0;
  let finish!: () => void;
  const client = connectLocalSession({
    async submit({ task }, accept) {
      submitted++;
      if (task === "lost") throw Error("disconnected");
      if (task === "held") {
        accept();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      return { text: task } as LocalSessionResult;
    },
    close: () => {
      closed++;
    },
  } as LocalSessionPort);
  const held = client.submitInput({ sessionId: "local", task: "held" });
  expect(await held.acceptance).toBe("accepted");
  finish();
  expect((await held.completion).text).toBe("held");
  const lost = client.submitInput({ sessionId: "local", task: "lost" });
  await expect(lost.completion).rejects.toThrow("disconnected");
  expect(await lost.acceptance).toBe("unknown");
  const silent = client.submitInput({ sessionId: "local", task: "silent" });
  expect(await silent.acceptance).toBe("unknown");
  expect((await silent.completion).text).toBe("silent");
  client.close();
  client.close();
  await expect(client.run("extra", "local")).rejects.toThrow();
  expect(closed).toBe(1);
  expect(submitted).toBe(3);
});

test("local commands use the Session control interface and retain unsupported outcomes", async () => {
  const operations: unknown[] = [];
  const port = {
    async control(id, action) {
      operations.push([id, action]);
      if (action.kind === "goalGet") return { kind: "completed", value: { objective: "build" } };
      if (action.kind === "goalDelete") return { kind: "completed", value: false };
      return { kind: "unsupported" };
    },
    close() {},
  } as LocalSessionPort;
  const client = connectLocalSession(port);
  expect(await client.goalGetState("A")).toEqual({ objective: "build" });
  expect(await client.goalDelete("A", { goalId: "g", revision: 4 })).toBe(false);
  await expect(client.cancel("A")).rejects.toThrow("unsupported");
  expect(operations).toEqual([
    ["A", { kind: "goalGet" }],
    ["A", { kind: "goalDelete", expectedGoalId: "g", expectedRevision: 4 }],
    ["A", { kind: "stop" }],
  ]);
  client.close();
});
