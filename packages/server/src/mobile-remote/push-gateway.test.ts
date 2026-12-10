import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MobilePushGateway, sendAccountPush } from "./push-gateway.js";
import { TrustedDeviceStore } from "./trusted-device-store.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mobile-push-"));
  roots.push(dir);
  const path = join(dir, "devices.json");
  const devices = new TrustedDeviceStore(path);
  const phone = devices.addDevice({ name: "Phone", secretHash: "phone-fixture" });
  return { dir, path, devices, phone };
}
const ACCOUNT = "https://accounts.invalid";
const account = { origin: ACCOUNT, token: "account-token" };
/** The host's transport: the real HTTP helper over a fake fetch. */
const through =
  (request: typeof fetch) => (path: Parameters<typeof sendAccountPush>[1], body: object) =>
    sendAccountPush(account, path, body, new AbortController().signal, request);
const registerResult = (handle: string) =>
  new Response(JSON.stringify({ subscription: handle, expiresAt: Date.now() + 60_000 }), {
    status: 201,
  });
test("opt-out wins against a pending token registration, including another Host process", async () => {
  const { devices, path, phone } = fixture();
  const other = new TrustedDeviceStore(path);
  let finish!: (r: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const gateway = new MobilePushGateway(devices, through((() => pending) as typeof fetch));
  const first = gateway.register(phone.id, { platform: "android", token: "only-in-request" });
  other.beginPushChange(phone.id, true);
  finish(registerResult("outdated-handle"));
  expect(await first).toBe(false);
  expect(
    await gateway.register(phone.id, { platform: "android", token: "delayed-token-refresh" }, true),
  ).toBe(false);
  expect(devices.pushEnabled(phone.id)).toBe(false);
  expect((await devices.pushRecipients()).size).toBe(0);
  expect(readFileSync(path, "utf8")).not.toContain("only-in-request");
});
test("revocation stops delivery, stale expiry cannot delete a replacement handle and public device records stay clean", async () => {
  const { path, devices, phone } = fixture();
  let serial = 0;
  const notices: unknown[] = [];
  let started!: () => void;
  const sending = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: (r: Response) => void;
  const wait = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const gateway = new MobilePushGateway(
    devices,
    through((async (url, options) => {
      const body = JSON.parse(String(options?.body));
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer account-token");
      if (url === ACCOUNT + "/api/v1/account/push/subscriptions")
        return registerResult("handle-" + ++serial);
      expect(url).toBe(ACCOUNT + "/api/v1/account/push/notifications");
      notices.push(body);
      started();
      return await wait;
    }) as typeof fetch),
  );
  const native = { platform: "android" as const, token: "fixture-notification-token" };
  expect(await gateway.register(phone.id, native)).toBe(true);
  expect(devices.pushEnabled(phone.id)).toBe(true);
  const first = gateway.notify("approval", "one");
  await sending;
  await gateway.notify("approval", "one");
  expect(await gateway.register(phone.id, native)).toBe(true);
  release(new Response(null, { status: 410 }));
  await first;
  expect((await devices.pushRecipients()).get(phone.id)?.handle).toBe("handle-2");
  expect(JSON.stringify(devices.listDevices())).not.toContain("handle");
  expect(readFileSync(path, "utf8")).not.toContain(native.token);
  devices.revoke(phone.id);
  await gateway.notify("reminder", "two");
  expect(notices).toEqual([{ kind: "approval", subscription: "handle-1" }]);
  expect(await gateway.register(phone.id, native)).toBe(false);
});
test("without a signed-in account nothing is sent; turning off asks the account to forget the address", async () => {
  const { devices, phone } = fixture();
  const calls: unknown[] = [];
  let signedIn = false;
  const gateway = new MobilePushGateway(devices, async (path, body) => {
    if (!signedIn) return undefined;
    calls.push([path, body]);
    return path === "subscriptions"
      ? { status: 201, value: { subscription: "handle-1", expiresAt: Date.now() + 60_000 } }
      : { status: 200 };
  });
  const native = { platform: "ios" as const, token: "ab".repeat(32) };
  expect(await gateway.register(phone.id, native)).toBe(false);
  signedIn = true;
  expect(await gateway.register(phone.id, native)).toBe(true);
  signedIn = false;
  await gateway.notify("mimiReply", "mobile-message-1", phone.id);
  expect(calls).toHaveLength(1);
  signedIn = true;
  expect(await gateway.register(phone.id, null)).toBe(true);
  await Bun.sleep(0);
  expect(calls.at(-1)).toEqual(["remove", { subscription: "handle-1" }]);
  expect((await devices.pushRecipients()).size).toBe(0);
});
