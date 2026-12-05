import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { expect, test } from "bun:test";
import { dispatchGitHubOneShot, parseOneShotGitHubConfig } from "./one-shot-github.js";
import type { OneShotTasks } from "./one-shot.js";

const secret = "fixture shared secret of at least 32 characters";
const config = parseOneShotGitHubConfig(
  {
    secret,
    repositories: [
      {
        repositoryId: 11,
        repository: "owner/repo",
        owner: "account-a",
        actors: [23],
        push: { ref: "refs/heads/main", prompt: "Check changed code" },
      },
    ],
  },
  ["account-a"],
);

function request(event: string, body: unknown, delivery: string, key = secret) {
  const bytes = JSON.stringify(body);
  return Object.assign(Readable.from([bytes]), {
    headers: {
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", key).update(bytes).digest("hex"),
    },
  }) as unknown as IncomingMessage;
}

test("the GitHub trigger authorizes repository and sender, then deduplicates the signed body", async () => {
  const calls: Parameters<OneShotTasks["start"]>[] = [];
  const tasks: Pick<OneShotTasks, "start"> = {
    async start(...args) {
      calls.push(args);
      return { id: args[1], state: "running", startedAt: 1 };
    },
  };
  const message = {
    action: "created",
    repository: { id: 11 },
    sender: { id: 23 },
    issue: { number: 42 },
    comment: { body: "@codeshell Fix this" },
  };
  await expect(
    dispatchGitHubOneShot(request("issue_comment", message, "original", "wrong"), config, tasks),
  ).rejects.toThrow("Invalid GitHub webhook signature");
  await dispatchGitHubOneShot(
    request("issue_comment", { ...message, repository: { id: 19 } }, "changed"),
    config,
    tasks,
  );
  await dispatchGitHubOneShot(
    request("issue_comment", { ...message, sender: { id: 24 } }, "changed"),
    config,
    tasks,
  );
  await dispatchGitHubOneShot(
    request(
      "issue_comment",
      { ...message, comment: { body: "@codeshell-other Do not dispatch" } },
      "changed",
    ),
    config,
    tasks,
  );
  expect(calls).toHaveLength(0);
  const first = await dispatchGitHubOneShot(
    request("issue_comment", message, "original"),
    config,
    tasks,
  );
  const second = await dispatchGitHubOneShot(
    request("issue_comment", message, "replayed"),
    config,
    tasks,
  );
  expect(first?.id).toBe(second?.id);
  expect(calls[0]?.slice(0, 3)).toEqual([
    "account-a",
    first?.id,
    {
      prompt: "Fix this",
      context: '{"event":"issue_comment","number":42}',
      repository: "owner/repo",
    },
  ]);
});

test("only a configured non-deleted push uses the owner-defined prompt", async () => {
  const tasks: Pick<OneShotTasks, "start"> = {
    async start(_owner, id, body) {
      expect(body.prompt).toBe("Check changed code");
      return { id, state: "running", startedAt: 1 };
    },
  };
  const payload = {
    repository: { id: 11 },
    sender: { id: 23 },
    after: "a".repeat(40),
    deleted: false,
  };
  expect(
    await dispatchGitHubOneShot(
      request("push", { ...payload, ref: "refs/heads/other" }, "x"),
      config,
      tasks,
    ),
  ).toBeUndefined();
  expect(
    await dispatchGitHubOneShot(
      request("push", { ...payload, ref: "refs/heads/main" }, "y"),
      config,
      tasks,
    ),
  ).toMatchObject({ state: "running" });
});
