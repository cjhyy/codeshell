import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, randomUUID, createCipheriv, createDecipheriv } from "node:crypto";
import { AsyncEncryptedGrantStore } from "@cjhyy/code-shell-core/internal/storage";
import {
  DeviceRelayStore,
  relayGrantCustody,
  validRegistration,
  type RelaySecretCipher,
} from "./device-relay-store.js";
import { validateRelayEnrollment } from "./device-relay-enrollment.js";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function setup(available = true) {
  const root = mkdtempSync(join(tmpdir(), "desktop-relay-store-"));
  roots.push(root);
  const key = randomBytes(32);
  const cipher: RelaySecretCipher = {
    available: () => available,
    encrypt(value) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([c.update(value), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), encrypted]);
    },
    decrypt(value) {
      const c = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      c.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([c.update(value.subarray(28)), c.final()]).toString();
    },
  };
  const path = join(root, "relay.enc");
  const registration = {
    relayOrigin: "https://directory.example",
    publicOrigin: "https://computer.devices.example",
    hostId: randomUUID(),
    environmentId: randomUUID(),
    credential: randomBytes(32).toString("base64url"),
    credentialEpoch: 1,
    protocolVersion: 1 as const,
    name: "电脑",
  };
  return { root, path, registration, cipher, store: new DeviceRelayStore(path, cipher) };
}
test("separate registration persists only ciphertext and restores the exact credential", () => {
  const { path, registration, cipher, store } = setup();
  store.preflight();
  store.save(registration);
  expect(readFileSync(path).includes(Buffer.from(registration.credential))).toBe(false);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(new DeviceRelayStore(path, cipher).load()).toEqual(registration);
  store.forget();
  expect(store.load()).toBeUndefined();
});
test("unavailable secure storage cannot consume a ticket or save plaintext", () => {
  const { path, store, registration } = setup(false);
  expect(() => store.preflight()).toThrow("系统安全存储不可用");
  expect(() => store.save(registration)).toThrow();
  expect(() => statSync(path)).toThrow();
});
test("corrupt, oversized and symbolic-link registration fail closed", () => {
  const { root, path, store } = setup();
  writeFileSync(path, "not ciphertext");
  expect(() => store.load()).toThrow();
  writeFileSync(path, Buffer.alloc(20_000));
  expect(() => store.load()).toThrow();
  rmSync(path);
  writeFileSync(join(root, "target"), "secret");
  symlinkSync(join(root, "target"), path);
  expect(() => store.load()).toThrow();
  store.forget();
  expect(readFileSync(join(root, "target"), "utf8")).toBe("secret");
});
test("enrollment accepts only canonical HTTPS origins and bounded tickets/names", () => {
  const input = {
    relayOrigin: "https://directory.example",
    ticket: randomBytes(32).toString("base64url"),
    name: "电脑",
  };
  expect(() => validateRelayEnrollment(input)).not.toThrow();
  for (const relayOrigin of [
    "http://directory.example",
    "https://user:secret@directory.example",
    "https://directory.example/path",
    "https://directory.example?ticket=secret",
  ])
    expect(() => validateRelayEnrollment({ ...input, relayOrigin })).toThrow();
  expect(() => validateRelayEnrollment({ ...input, ticket: "short" })).toThrow();
  expect(() => validateRelayEnrollment({ ...input, name: "\ncomputer" })).toThrow();
});

test("asynchronous keyring restores a legacy grant and delayed encryption cannot undo forget", async () => {
  const { path, registration, cipher, store } = setup();
  store.save(registration);
  let begin!: () => void, finish!: () => void;
  const entered = new Promise<void>((r) => {
    begin = r;
  });
  const pause = new Promise<void>((r) => {
    finish = r;
  });
  let blocked = false;
  const asyncStore = new AsyncEncryptedGrantStore(
    path,
    {
      available: async () => true,
      encrypt: async (value) => {
        if (blocked) {
          begin();
          await pause;
        }
        return cipher.encrypt(value);
      },
      decrypt: async (bytes) => cipher.decrypt(bytes),
    },
    validRegistration,
  );
  expect(await asyncStore.load()).toEqual(registration);
  await asyncStore.preflight();
  await asyncStore.save({ ...registration, name: "updated" });
  expect(store.load()?.name).toBe("updated");
  blocked = true;
  const pending = asyncStore.save(registration);
  await entered;
  asyncStore.forget();
  finish();
  await expect(pending).rejects.toThrow("已变更");
  expect(store.load()).toBeUndefined();
  await expect(
    asyncStore.save(registration, () => {
      throw new Error("retired");
    }),
  ).rejects.toThrow("retired");
  expect(store.load()).toBeUndefined();
});

test("relay custody discards unrelated fields on OS encryption and legacy-file reads", async () => {
  const { path, cipher, registration, store } = setup();
  const custody = relayGrantCustody(path, {
    available: async () => true,
    encrypt: async (text) => cipher.encrypt(text),
    decrypt: async (bytes) => cipher.decrypt(bytes),
  });
  const extra = { ...registration, unrelated: { payload: "fixture" } };
  store.save(extra);
  expect(await custody.readSaved()).not.toHaveProperty("unrelated");
  const bytes = await custody.seal(extra);
  expect(cipher.decrypt(Buffer.from(bytes))).not.toContain("fixture");
  expect(JSON.parse(cipher.decrypt(Buffer.from(bytes)))).toEqual(registration);
});

test("relay custody keeps an account's continuity and passcode verifier and drops unreadable ones", async () => {
  const { path, cipher, registration, store } = setup();
  const custody = relayGrantCustody(path, {
    available: async () => true,
    encrypt: async (text) => cipher.encrypt(text),
    decrypt: async (bytes) => cipher.decrypt(bytes),
  });
  const account = {
    ...registration,
    accountId: randomUUID(),
    refreshToken: randomBytes(32).toString("base64url"),
    credentialExpiresAt: Date.now() + 600_000,
    relayContinuity: randomBytes(32).toString("base64url"),
    computerPasscode: {
      version: randomBytes(16).toString("hex"),
      salt: randomBytes(16).toString("hex"),
      hash: randomBytes(32).toString("hex"),
    },
  };
  store.save(account);
  expect(await custody.readSaved()).toEqual(account);
  // A malformed optional value never costs the registration itself.
  store.save({
    ...account,
    relayContinuity: "short",
    computerPasscode: { ...account.computerPasscode, hash: "zz" },
  });
  const read = await custody.readSaved();
  expect(read?.credential).toBe(account.credential);
  expect(read).not.toHaveProperty("relayContinuity");
  expect(read).not.toHaveProperty("computerPasscode");
  // Legacy (non-account) registrations never carry account continuity.
  const legacy = await custody.seal({ ...registration, relayContinuity: account.relayContinuity });
  expect(JSON.parse(cipher.decrypt(Buffer.from(legacy)))).toEqual(registration);
});
