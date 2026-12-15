import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { open } from "node:fs/promises";
import { readBoundedFileSync } from "../panels/bounded-file-read.js";
import { parseOneShotGitHubConfig } from "./one-shot-github.js";
import { parseOneShotRepositoryLease } from "./one-shot-git.js";
import { parseOneShotSchedules } from "./one-shot-scheduler.js";
import type { OneShotTaskConfig } from "./one-shot.js";

function readOwnerConfig(path: string, description: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 96_000)
      throw new Error(`Invalid ${description} configuration file`);
    // The size and content come from this descriptor; a file that grows is rejected.
    const bytes = readBoundedFileSync(fd, 96_000);
    if (!bytes) throw new Error(`Invalid ${description} configuration file`);
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/** The Cloud service and standalone CLI use the same opt-in configuration. */
export function oneShotTasksFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): OneShotTaskConfig | undefined {
  const { CODE_SHELL_ONE_SHOT_IMAGE: image, CODE_SHELL_ONE_SHOT_NETWORK: network } = env;
  if (!image) return undefined;
  const owners = (env.CODE_SHELL_ONE_SHOT_OWNERS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!owners.length) throw new Error("One-shot tasks require explicit account owners");
  const broker = env.CODE_SHELL_ONE_SHOT_BROKER;
  const secretPath = env.CODE_SHELL_ONE_SHOT_BROKER_SECRET_FILE;
  const githubFile = env.CODE_SHELL_ONE_SHOT_GITHUB_CONFIG_FILE;
  const scheduleFile = env.CODE_SHELL_ONE_SHOT_SCHEDULES_FILE;
  const schedules = scheduleFile
    ? parseOneShotSchedules(readOwnerConfig(scheduleFile, "one-shot schedules"), owners)
    : undefined;
  if (!broker && !secretPath && !githubFile && !schedules) return { image, network, owners };
  if (!broker || !secretPath || !network)
    throw new Error(
      "A one-shot broker requires its endpoint, owner-only credential file and egress network",
    );
  const endpoint = new URL(broker);
  if (
    endpoint.protocol !== "https:" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error("The one-shot broker endpoint must be a fixed HTTPS URL");

  const github = githubFile
    ? parseOneShotGitHubConfig(readOwnerConfig(githubFile, "GitHub task trigger"), owners)
    : undefined;

  return {
    image,
    network,
    owners,
    github,
    schedules,
    async issueModelLease(identity, signal) {
      const handle = await open(secretPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let credential: string;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.mode & 0o077 || stat.size > 4096)
          throw new Error("Invalid one-shot broker credential file");
        const bytes = Buffer.alloc(4097);
        const { bytesRead } = await handle.read(bytes);
        credential = bytes.subarray(0, bytesRead).toString("utf8").trim();
        if (!credential || credential.length > 4096 || /[\r\n\0]/.test(credential))
          throw new Error("Invalid one-shot broker credential");
      } finally {
        await handle.close();
      }
      const response = await fetch(endpoint, {
        method: "POST",
        signal,
        redirect: "error",
        headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...identity,
          branch: identity.repository ? "codeshell/tasks/" + identity.id : undefined,
          ttlSeconds: 900,
          maxOutputTokens: 4096,
          maxTurns: 12,
        }),
      });
      if (!response.ok || !response.body) throw new Error("Could not obtain a task model lease");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let used = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          used += value.byteLength;
          if (used > 8192) throw new Error("Oversized task model lease");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      const lease = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (
        !lease ||
        typeof lease.name !== "string" ||
        !lease.name ||
        lease.name.length > 128 ||
        typeof lease.baseUrl !== "string" ||
        lease.baseUrl.length > 2048 ||
        typeof lease.token !== "string" ||
        !lease.token ||
        lease.token.length > 4096 ||
        /[\r\n\0]/.test(lease.token)
      )
        throw new Error("Invalid task model lease");
      const baseUrl = new URL(lease.baseUrl);
      if (
        baseUrl.protocol !== "https:" ||
        baseUrl.username ||
        baseUrl.password ||
        baseUrl.search ||
        baseUrl.hash
      )
        throw new Error("Invalid task model lease endpoint");
      return {
        name: lease.name,
        token: lease.token,
        baseUrl: baseUrl.href,
        ...(identity.repository ? { git: parseOneShotRepositoryLease(lease.git) } : {}),
      };
    },
  };
}
