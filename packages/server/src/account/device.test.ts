import { afterEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountDevices, accountDevicesRequest, deviceIdentityFile } from "./device.js";
import { CloudAccountHttpError, type CloudAccountRequest } from "./http.js";
import { CloudAccountManager } from "./manager.js";
import { MemoryAccountStore } from "./native-store.js";

const origin = "https://account.example";
const token = () => randomBytes(32).toString("base64url");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const account = { id: randomUUID(), username: "alice" };
const grant = (sessionId: string, accessFor = 600_000) => ({
  accessToken: token(),
  refreshToken: token(),
  sessionId,
  account,
  kind: "account",
  audience: origin,
  accessTokenExpiresAt: Date.now() + accessFor,
  refreshTokenExpiresAt: Date.now() + 86_400_000,
});
const settle = () => new Promise((done) => setTimeout(done, 5));

function fixture(answer: (input: CloudAccountRequest) => unknown) {
  const root = mkdtempSync(join(tmpdir(), "account-device-"));
  roots.push(root);
  const file = join(root, "device.json");
  const requests: CloudAccountRequest[] = [];
  const open = () =>
    new CloudAccountManager({
      store: new MemoryAccountStore() as never,
      device: deviceIdentityFile(file, () => ({ kind: "desktop", name: "Studio Mac" })),
      openExternal: async () => {},
      changed() {},
      request: async (input) => {
        requests.push(input);
        return answer(input);
      },
    });
  return { file, requests, open };
}

test("a computer keeps its identity across sign-out and proves it when renewing", async () => {
  const device = { id: randomUUID(), secret: token() };
  const session = randomUUID();
  const f = fixture((input) => {
    if (input.path.endsWith("/login")) return grant(session, 31_000);
    if (input.path.endsWith("/web/device"))
      return (input.body as { id?: string }).id
        ? { device: { id: device.id } }
        : { device: { id: device.id }, secret: device.secret };
    return { ok: true };
  });
  const signIn = { origin, username: "alice", password: "correct horse battery" };
  const manager = f.open();
  await manager.signIn("login", signIn);
  await settle();
  const named = () => f.requests.filter((r) => r.path.endsWith("/web/device"));
  expect(named()[0]!.body).toEqual({ kind: "desktop", name: "Studio Mac" });
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  expect(readFileSync(f.file, "utf8")).toContain(device.secret);
  await manager.logout();
  await f.open().signIn("login", signIn);
  await settle();
  expect(named()[1]!.body).toEqual({ ...device, kind: "desktop", name: "Studio Mac" });
});

test("a service without devices never fails or delays the sign-in", async () => {
  const f = fixture((input) => {
    if (input.path.endsWith("/login")) return grant(randomUUID());
    if (input.path.endsWith("/web/device")) return new Promise(() => {});
    return { ok: true };
  });
  const manager = f.open();
  const status = await manager.signIn("login", {
    origin,
    username: "alice",
    password: "x".repeat(12),
  });
  expect(status.state).toBe("signed-in");
  const old = fixture((input) => {
    if (input.path.endsWith("/login")) return grant(randomUUID());
    if (input.path.endsWith("/web/device")) throw new CloudAccountHttpError(404, input.path);
    return { ok: true };
  });
  const other = old.open();
  await other.signIn("login", { origin, username: "alice", password: "x".repeat(12) });
  await settle();
  expect(other.status().state).toBe("signed-in");
});

test("removing a device answers with the list the service holds afterwards", async () => {
  const phone = {
    id: randomUUID(),
    kind: "phone",
    name: "iPhone",
    createdAt: 1,
    current: false,
    online: true,
    using: ["Studio Mac"],
  };
  let devices: unknown[] = [phone];
  const f = fixture((input) => {
    if (input.path.endsWith("/login")) return grant(randomUUID());
    if (input.method === "DELETE") devices = [];
    return input.path.includes("/web/devices") ? { devices } : { ok: true };
  });
  const manager = f.open();
  await manager.signIn("login", { origin, username: "alice", password: "x".repeat(12) });
  const identity = { origin, accountId: account.id };
  expect((await manager.manageDevices({ ...identity, action: "list" })).devices).toEqual([
    phone as never,
  ]);
  expect(
    (await manager.manageDevices({ ...identity, action: "remove", id: phone.id })).devices,
  ).toEqual([]);
  await expect(
    manager.manageDevices({ origin, accountId: randomUUID(), action: "list" }),
  ).rejects.toThrow("请先登录");
});

test("requests and answers outside the contract are refused", () => {
  const identity = { origin, accountId: account.id };
  for (const raw of [
    undefined,
    { ...identity, action: "remove", id: "../links" },
    { ...identity, action: "rename", id: randomUUID(), name: " " },
    { ...identity, action: "all" },
  ])
    expect(() => accountDevicesRequest(raw)).toThrow("云账号请求无效");
  expect(() => accountDevices({ devices: [{ id: "x" }] })).toThrow("无效的设备列表");
});
