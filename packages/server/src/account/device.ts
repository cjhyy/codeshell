import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { isRelayOrigin } from "../remote-relay/protocol.js";
import type { CloudAccountTransport } from "./http.js";
import type {
  CloudAccountDevice,
  CloudAccountDevicesRequest,
  CloudAccountDevicesResult,
} from "./types.js";

/** Proves which device a sign-in belongs to. On its own it cannot sign in. */
export interface DeviceCredential {
  id: string;
  secret: string;
}
export interface AccountDeviceIdentity {
  describe: () => { kind: "desktop" | "cli"; name: string; model?: string; appVersion?: string };
  read(origin: string, accountId: string): DeviceCredential | undefined;
  write(origin: string, accountId: string, value: DeviceCredential): void;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const opaque = /^[A-Za-z0-9_-]{43}$/;
const credential = (value: unknown): value is DeviceCredential => {
  const item = value as DeviceCredential | undefined;
  return uuid.test(item?.id ?? "") && opaque.test(item?.secret ?? "");
};

/** One private file for this installation; it outlives sign-out so the next sign-in is the same device. */
export function deviceIdentityFile(
  file: string,
  describe: AccountDeviceIdentity["describe"],
): AccountDeviceIdentity {
  const load = (): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(readFileSync(file, "utf8"));
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError)
        return {};
      throw error;
    }
  };
  const key = (origin: string, accountId: string) => `${origin} ${accountId}`;
  return {
    describe,
    read(origin, accountId) {
      const value = load()[key(origin, accountId)];
      return credential(value) ? { id: value.id, secret: value.secret } : undefined;
    },
    write(origin, accountId, value) {
      const next = { ...load(), [key(origin, accountId)]: value };
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const pending = `${file}.${randomUUID()}.tmp`;
      writeFileSync(pending, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      chmodSync(pending, 0o600);
      renameSync(pending, file);
    },
  };
}

/** Best effort: a service or disk that refuses leaves an ordinary sign-in without a name. */
export async function identifyDevice(
  identity: AccountDeviceIdentity,
  request: CloudAccountTransport,
  account: { origin: string; accountId: string; token: string; signal: AbortSignal },
): Promise<boolean> {
  try {
    const known = identity.read(account.origin, account.accountId);
    const value = (await request({
      origin: account.origin,
      path: "/api/v1/account/web/device",
      token: account.token,
      signal: account.signal,
      body: { ...known, ...identity.describe() },
    })) as { device?: { id?: unknown }; secret?: unknown };
    const next = { id: value?.device?.id, secret: value?.secret };
    if (credential(next)) identity.write(account.origin, account.accountId, next);
    return uuid.test(String(value?.device?.id));
  } catch {
    return false;
  }
}

const invalid = () => new Error("云服务返回了无效的设备列表。");
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200;
const time = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const kinds = ["phone", "browser", "desktop", "cli", "legacy"];

export function accountDevicesRequest(raw: unknown): CloudAccountDevicesRequest {
  const input = raw as CloudAccountDevicesRequest | undefined;
  if (!input || !isRelayOrigin(input.origin) || !uuid.test(input.accountId))
    throw new Error("云账号请求无效。");
  const identity = { origin: input.origin, accountId: input.accountId };
  if (input.action === "list") return { ...identity, action: "list" };
  if (!uuid.test(input.id)) throw new Error("云账号请求无效。");
  if (input.action === "remove") return { ...identity, action: "remove", id: input.id };
  if (input.action === "rename" && text(input.name) && input.name.trim())
    return { ...identity, action: "rename", id: input.id, name: input.name.trim() };
  throw new Error("云账号请求无效。");
}

export function accountDevices(value: unknown): CloudAccountDevice[] {
  const list = (value as { devices?: unknown } | undefined)?.devices;
  if (!Array.isArray(list) || list.length > 512) throw invalid();
  return list.map((raw: CloudAccountDevice) => {
    if (
      !raw ||
      !uuid.test(raw.id) ||
      !kinds.includes(raw.kind) ||
      !text(raw.name) ||
      (raw.model !== undefined && !text(raw.model)) ||
      !time(raw.createdAt) ||
      (raw.lastSeenAt !== undefined && !time(raw.lastSeenAt)) ||
      typeof raw.current !== "boolean" ||
      typeof raw.online !== "boolean" ||
      !Array.isArray(raw.using) ||
      !raw.using.every(text)
    )
      throw invalid();
    return {
      id: raw.id,
      kind: raw.kind,
      name: raw.name,
      ...(raw.model === undefined ? {} : { model: raw.model }),
      createdAt: raw.createdAt,
      ...(raw.lastSeenAt === undefined ? {} : { lastSeenAt: raw.lastSeenAt }),
      current: raw.current,
      online: raw.online,
      using: [...raw.using],
    };
  });
}

/** Every change answers with the list the service holds afterwards. */
export async function runDevicesRequest(
  input: CloudAccountDevicesRequest,
  request: CloudAccountTransport,
  token: string,
  signal: AbortSignal,
): Promise<CloudAccountDevicesResult> {
  const base = "/api/v1/account/web/devices";
  if (input.action === "rename")
    await request({
      origin: input.origin,
      path: `${base}/${input.id}`,
      method: "PATCH",
      body: { name: input.name },
      token,
      signal,
    });
  if (input.action === "remove")
    await request({
      origin: input.origin,
      path: `${base}/${input.id}`,
      method: "DELETE",
      token,
      signal,
    });
  return {
    devices: accountDevices(
      await request({ origin: input.origin, path: base, method: "GET", token, signal }),
    ),
  };
}
