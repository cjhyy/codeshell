import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MobilePushGateway } from "./push-gateway.js";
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
  const gateway = new MobilePushGateway(
    devices,
    "https://push.invalid",
    "fixture",
    (() => pending) as typeof fetch,
  );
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
  const gateway = new MobilePushGateway(devices, "https://push.invalid", "fixture", (async (
    url,
    options,
  ) => {
    const body = JSON.parse(String(options?.body));
    if (url === "https://push.invalid/v1/subscriptions")
      return registerResult("handle-" + ++serial);
    expect(url).toBe("https://push.invalid/v1/notifications");
    notices.push(body);
    started();
    return await wait;
  }) as typeof fetch);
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
test("only the Host reads its private credential file and enables an HTTPS gateway", () => {
  const { dir, devices } = fixture();
  const file = join(dir, "credential");
  writeFileSync(file, "desktop." + "x".repeat(43), { mode: 0o600 });
  const env = {
    CODE_SHELL_PUSH_GATEWAY: "https://push.example.invalid",
    CODE_SHELL_PUSH_CREDENTIAL_FILE: file,
  };
  expect(MobilePushGateway.configured(devices, env)).toBeDefined();
  expect(
    MobilePushGateway.configured(devices, {
      ...env,
      CODE_SHELL_PUSH_GATEWAY: "http://push.example.invalid",
    }),
  ).toBeUndefined();
  expect(
    MobilePushGateway.configured(devices, { ...env, CODE_SHELL_PUSH_CREDENTIAL_FILE: "" }),
  ).toBeUndefined();
});
