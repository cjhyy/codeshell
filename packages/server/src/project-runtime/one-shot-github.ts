import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { ProjectRegistryError } from "./control-error.js";
import type { OneShotTasks } from "./one-shot.js";

export interface GitHubTaskTrigger {
  repositoryId: number;
  repository: string;
  owner: string;
  actors: number[];
  push?: { ref: string; prompt: string };
}
export interface OneShotGitHubConfig {
  secret: string;
  repositories: GitHubTaskTrigger[];
}

export function parseOneShotGitHubConfig(
  value: unknown,
  owners: readonly string[],
): OneShotGitHubConfig {
  const config = value as Partial<OneShotGitHubConfig> | undefined;
  if (
    !config ||
    typeof config.secret !== "string" ||
    config.secret.length < 32 ||
    config.secret.length > 512 ||
    !Array.isArray(config.repositories) ||
    !config.repositories.length ||
    config.repositories.length > 128
  )
    throw new Error("Invalid GitHub task trigger configuration");
  const ids = new Set<number>();
  for (const entry of config.repositories) {
    if (
      !entry ||
      !Number.isSafeInteger(entry.repositoryId) ||
      entry.repositoryId < 1 ||
      ids.has(entry.repositoryId) ||
      !owners.includes(entry.owner) ||
      typeof entry.repository !== "string" ||
      !/^[\w.-]+\/[\w.-]+$/.test(entry.repository) ||
      entry.repository.length > 129 ||
      entry.repository.includes("..") ||
      !Array.isArray(entry.actors) ||
      !entry.actors.length ||
      entry.actors.length > 256 ||
      entry.actors.some((id) => !Number.isSafeInteger(id) || id < 1) ||
      (entry.push !== undefined &&
        (!entry.push ||
          typeof entry.push.ref !== "string" ||
          !/^refs\/heads\/[\w.-][\w./-]{0,180}$/.test(entry.push.ref) ||
          typeof entry.push.prompt !== "string" ||
          !entry.push.prompt.trim() ||
          entry.push.prompt.length > 5000))
    )
      throw new Error("Invalid GitHub task trigger mapping");
    ids.add(entry.repositoryId);
  }
  return { secret: config.secret, repositories: config.repositories };
}

interface GitHubIssue {
  number?: number;
  title?: unknown;
  body?: unknown;
}

interface GitHubEvent {
  repository?: { id?: number };
  sender?: { id?: number };
  ref?: unknown;
  after?: unknown;
  deleted?: unknown;
  action?: unknown;
  issue?: GitHubIssue;
  pull_request?: GitHubIssue;
  comment?: { body?: unknown };
}

export async function dispatchGitHubOneShot(
  request: IncomingMessage,
  config: OneShotGitHubConfig,
  tasks: Pick<OneShotTasks, "start">,
): Promise<{ id: string; state: string } | undefined> {
  const signature = request.headers["x-hub-signature-256"];
  const event = request.headers["x-github-event"];
  if (typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature))
    throw new ProjectRegistryError(401, "Invalid GitHub webhook signature");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1024 * 1024) throw new ProjectRegistryError(413, "GitHub webhook is too large");
    chunks.push(buffer);
  }
  const body = Buffer.concat(chunks);
  const actual = createHmac("sha256", config.secret).update(body).digest();
  if (!timingSafeEqual(actual, Buffer.from(signature.slice(7), "hex")))
    throw new ProjectRegistryError(401, "Invalid GitHub webhook signature");

  let payload: GitHubEvent | null;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    throw new ProjectRegistryError(400, "Invalid GitHub webhook JSON");
  }
  const route = config.repositories.find(
    ({ repositoryId }) => repositoryId === payload?.repository?.id,
  );
  if (
    !payload ||
    !route ||
    typeof payload.sender?.id !== "number" ||
    !route.actors.includes(payload.sender.id)
  )
    return undefined;

  let prompt: string | undefined;
  let context: string | undefined;
  if (
    event === "push" &&
    route.push &&
    payload.ref === route.push.ref &&
    payload.deleted === false &&
    typeof payload.after === "string" &&
    /^[a-f0-9]{40}$/.test(payload.after)
  ) {
    prompt = route.push.prompt;
    context = JSON.stringify({ event: "push", ref: payload.ref, commit: payload.after });
  } else if (
    (event === "issues" && payload.action === "opened") ||
    (event === "issue_comment" && payload.action === "created") ||
    (event === "pull_request" && payload.action === "opened")
  ) {
    const issue = payload.issue ?? payload.pull_request;
    const message = event === "issue_comment" ? payload.comment?.body : issue?.body;
    if (typeof message === "string" && issue && Number.isSafeInteger(issue.number)) {
      const request = /^\s*@codeshell(?=\s|$)([\s\S]*)$/i.exec(message)?.[1]?.trim();
      if (request && request.length <= 5000) {
        prompt = request;
        context = JSON.stringify({
          event,
          number: issue.number,
          title: typeof issue.title === "string" ? issue.title.slice(0, 180) : undefined,
        });
      }
    }
  }
  if (!prompt) return undefined;
  // The signature authenticates the payload but does not bind the delivery ID header.
  // Derive idempotence from the signed bytes so another delivery cannot duplicate the task.
  const hash = createHash("sha256").update(body).digest("hex");
  const id = [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join("-");
  return tasks.start(
    route.owner,
    id,
    { prompt, context, repository: route.repository },
    async () => {},
  );
}
