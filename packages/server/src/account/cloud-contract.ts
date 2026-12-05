import { createHash } from "node:crypto";
import { isRelayOrigin } from "../remote-relay/protocol.js";
import { parseCloudSandboxFork, validCloudForkRepository } from "./cloud-sandbox-fork.js";
import type {
  CloudManagementHostRequest,
  CloudManagementRequest,
  CloudProject,
  CloudSandboxForkDraft,
  CloudSandboxForkRequest,
} from "./cloud-types.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const cloudToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const invalid = () => new Error("云端管理信息无效，请重新连接。");
export function cloudObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
export function cloudId(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw invalid();
  return value;
}
function text(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > max ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw invalid();
  return value;
}
function time(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}
export function cloudOrigin(value: unknown): string {
  if (!isRelayOrigin(value) || (value as string).length > 2048) throw invalid();
  return value as string;
}
export { parseCloudSandboxFork, validCloudForkRef } from "./cloud-sandbox-fork.js";

function forkText(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0"))
    throw invalid();
  return value.trim();
}

export function cloudSandboxForkDraft(value: unknown): CloudSandboxForkDraft {
  const input = cloudObject(value);
  const allowed = [
    "action",
    "accountOrigin",
    "accountId",
    "cloudOrigin",
    "sessionId",
    "taskId",
    "prompt",
    "context",
  ];
  if (
    input.action !== "forkTask" ||
    Object.keys(input).length !== allowed.length ||
    !Object.keys(input).every((key) => allowed.includes(key)) ||
    typeof input.sessionId !== "string" ||
    !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(input.sessionId) ||
    input.sessionId.includes("..")
  )
    throw invalid();
  return {
    action: "forkTask",
    accountOrigin: cloudOrigin(input.accountOrigin),
    accountId: cloudId(input.accountId),
    cloudOrigin: cloudOrigin(input.cloudOrigin),
    sessionId: input.sessionId,
    taskId: cloudId(input.taskId),
    prompt: forkText(input.prompt, 1000),
    context: forkText(input.context, 2000),
  };
}

function managementIdentity(input: Record<string, unknown>) {
  return {
    accountOrigin: cloudOrigin(input.accountOrigin),
    accountId: cloudId(input.accountId),
    cloudOrigin: cloudOrigin(input.cloudOrigin),
  };
}

export function cloudManagementRequest(value: unknown): CloudManagementRequest {
  const input = cloudObject(value);
  const identity = managementIdentity(input);
  let fields = ["accountOrigin", "accountId", "cloudOrigin", "action"];
  if (input.action === "create") fields = [...fields, "name"];
  else if (["start", "stop", "open"].includes(input.action as string))
    fields = [...fields, "projectId"];
  else if (input.action !== "list" && input.action !== "logout") throw invalid();
  if (Object.keys(input).length !== fields.length || fields.some((key) => !(key in input)))
    throw invalid();
  if (input.action === "create") {
    const name = text(input.name, 80).trim();
    if (!name) throw invalid();
    return { ...identity, action: "create", name };
  }
  if (input.action === "list" || input.action === "logout")
    return { ...identity, action: input.action };
  return {
    ...identity,
    action: input.action as "start" | "stop" | "open",
    projectId: cloudId(input.projectId),
  };
}

export function cloudSandboxForkRequest(value: unknown): CloudSandboxForkRequest {
  const input = cloudObject(value);
  const fields = [
    "accountOrigin",
    "accountId",
    "cloudOrigin",
    "action",
    "taskId",
    "prompt",
    "context",
    "repository",
    "fork",
  ];
  if (
    input.action !== "forkTask" ||
    Object.keys(input).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(input, key)) ||
    !validCloudForkRepository(input.repository)
  )
    throw invalid();
  const params = {
    prompt: forkText(input.prompt, 1000),
    context: forkText(input.context, 2000),
    repository: input.repository,
    fork: parseCloudSandboxFork(input.fork),
  };
  if (Buffer.byteLength(JSON.stringify(params)) > 8000)
    throw new Error("The sandbox handoff is too large. Shorten the task or summary.");
  return {
    ...managementIdentity(input),
    action: "forkTask",
    taskId: cloudId(input.taskId),
    ...params,
  };
}

export function cloudManagementHostRequest(value: unknown): CloudManagementHostRequest {
  const input = cloudObject(value);
  return input.action === "forkTask"
    ? cloudSandboxForkRequest(input)
    : cloudManagementRequest(input);
}

export function cloudProject(value: unknown): CloudProject {
  const row = cloudObject(value);
  if (!["stopped", "starting", "running", "stopping", "error"].includes(row.status as string))
    throw invalid();
  return {
    id: cloudId(row.id),
    name: text(row.name, 80),
    status: row.status as CloudProject["status"],
    generation: time(row.generation),
    createdAt: time(row.createdAt),
    updatedAt: time(row.updatedAt),
    ...(row.error === undefined ? {} : { error: text(row.error, 2048) }),
  };
}
export interface ManagedCloudGrant {
  token: string;
  session: {
    id: string;
    kind: "cloud-management";
    audience: string;
    installationId: string;
    accountOrigin: string;
    accountId: string;
    managementEpoch: string;
    expiresAt: number;
  };
}
export interface CloudManagementTarget {
  version: 2;
  mode: "cloud-account";
  cloudOrigin: string;
  accountOrigin: string;
  installationId: string;
}
export interface CloudManagementTicket {
  ticket: string;
  expiresAt: number;
  cloudOrigin: string;
  accountOrigin: string;
  installationId: string;
}
export function cloudManagementTarget(
  value: unknown,
  input: CloudManagementHostRequest,
): CloudManagementTarget {
  const row = cloudObject(value);
  if (
    row.version !== 2 ||
    row.mode !== "cloud-account" ||
    row.cloudOrigin !== input.cloudOrigin ||
    row.accountOrigin !== input.accountOrigin
  )
    throw invalid();
  return {
    version: 2,
    mode: "cloud-account",
    cloudOrigin: input.cloudOrigin,
    accountOrigin: input.accountOrigin,
    installationId: cloudId(row.installationId),
  };
}
export function cloudManagementTicket(
  value: unknown,
  target: Omit<CloudManagementTarget, "version" | "mode">,
  now: number,
): CloudManagementTicket {
  const row = cloudObject(value);
  if (
    !cloudToken(row.ticket) ||
    row.cloudOrigin !== target.cloudOrigin ||
    row.accountOrigin !== target.accountOrigin ||
    row.installationId !== target.installationId ||
    time(row.expiresAt) <= now ||
    (row.expiresAt as number) > now + 60_000
  )
    throw invalid();
  return { ticket: row.ticket, expiresAt: row.expiresAt as number, ...target };
}
export function managedCloudGrant(
  value: unknown,
  input: CloudManagementHostRequest,
  now: number,
): ManagedCloudGrant {
  const row = cloudObject(value),
    s = cloudObject(row.session);
  if (
    !cloudToken(row.token) ||
    s.kind !== "cloud-management" ||
    s.audience !== input.cloudOrigin ||
    s.accountOrigin !== input.accountOrigin ||
    s.accountId !== input.accountId ||
    time(s.expiresAt) <= now ||
    (s.expiresAt as number) > now + 600_000
  )
    throw invalid();
  return {
    token: row.token,
    session: {
      id: cloudId(s.id),
      kind: "cloud-management",
      audience: input.cloudOrigin,
      installationId: cloudId(s.installationId),
      accountOrigin: input.accountOrigin,
      accountId: input.accountId,
      managementEpoch: cloudId(s.managementEpoch),
      expiresAt: s.expiresAt as number,
    },
  };
}
/** Include the grant incarnation so an old cleanup cannot erase a new login's cookie. */
export function managedCloudPartition(grant: ManagedCloudGrant): string {
  const s = grant.session;
  return `persist:codeshell-account-cloud-${createHash("sha256")
    .update(JSON.stringify([s.audience, s.accountOrigin, s.accountId, s.managementEpoch, s.id]))
    .digest("hex")}`;
}
