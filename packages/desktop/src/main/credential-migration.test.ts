import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CredentialStore,
  PlaintextCipher,
  setDefaultCredentialCipher,
  type EncryptionCipher,
} from "@cjhyy/code-shell-core";
import { migrateCredentialStore, migrateKnownCredentialStores } from "./credential-migration.js";
import { buildCredentialSnapshot } from "./credential-access-service.js";

class FakeSafeCipher implements EncryptionCipher {
  encrypt(plaintext: string): string {
    return `enc:safeStorage:${Buffer.from(plaintext, "utf8").toString("base64")}`;
  }
  decrypt(stored: string): string {
    if (stored.startsWith("enc:safeStorage:")) {
      return Buffer.from(stored.slice("enc:safeStorage:".length), "base64").toString("utf8");
    }
    if (stored.startsWith("plain:")) return stored.slice("plain:".length);
    if (stored.startsWith("enc:")) throw new Error("foreign ciphertext");
    return stored;
  }
  canDecrypt(stored: string): boolean {
    return !stored.startsWith("enc:") || stored.startsWith("enc:safeStorage:");
  }
}

class FallbackPlainCipher extends FakeSafeCipher {
  override encrypt(plaintext: string): string {
    return `plain:${plaintext}`;
  }
}

describe("credential migration", () => {
  let home: string;
  let cwd: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "cs-migrate-home-"));
    cwd = mkdtempSync(join(tmpdir(), "cs-migrate-cwd-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    setDefaultCredentialCipher(new PlaintextCipher());
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  test("rewrites legacy bare/plain secrets through the active safeStorage cipher", async () => {
    setDefaultCredentialCipher(new FakeSafeCipher());
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell", "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          { id: "legacy", type: "token", label: "Legacy", secret: "bare-secret" },
          { id: "plain", type: "token", label: "Plain", secret: "plain:plain-secret" },
        ],
      }),
    );

    await migrateCredentialStore(cwd);

    const raw = readFileSync(join(home, ".code-shell", "credentials.json"), "utf8");
    expect(raw).toContain("enc:safeStorage:");
    expect(raw).not.toContain("bare-secret");
    expect(raw).not.toContain("plain-secret");
  });

  test("safeStorage unavailable fallback writes plain tagged secrets without failing", async () => {
    setDefaultCredentialCipher(new FallbackPlainCipher());
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell", "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [{ id: "legacy", type: "token", label: "Legacy", secret: "bare-secret" }],
      }),
    );

    await migrateCredentialStore(cwd);

    const raw = readFileSync(join(home, ".code-shell", "credentials.json"), "utf8");
    expect(raw).toContain("plain:bare-secret");
  });

  test("does not rewrite already safeStorage-encrypted entries or during snapshot", async () => {
    setDefaultCredentialCipher(new FakeSafeCipher());
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    const credentialsPath = join(home, ".code-shell", "credentials.json");
    writeFileSync(
      credentialsPath,
      JSON.stringify(
        {
          version: 1,
          credentials: [
            {
              id: "encrypted",
              type: "token",
              label: "Encrypted",
              secret: "enc:safeStorage:YWxyZWFkeS1lbmNyeXB0ZWQ=",
            },
          ],
        },
        null,
        2,
      ),
    );
    const beforeSnapshot = readFileSync(credentialsPath, "utf8");

    buildCredentialSnapshot([cwd], 1);
    expect(readFileSync(credentialsPath, "utf8")).toBe(beforeSnapshot);

    const result = await migrateCredentialStore(cwd);
    expect(result.credentials).toBe(0);
    expect(readFileSync(credentialsPath, "utf8")).toBe(beforeSnapshot);
  });

  test("serializes concurrent migrations without corrupting the credentials file", async () => {
    setDefaultCredentialCipher(new FakeSafeCipher());
    mkdirSync(join(home, ".code-shell"), { recursive: true });
    writeFileSync(
      join(home, ".code-shell", "credentials.json"),
      JSON.stringify({
        version: 1,
        credentials: [
          { id: "a", type: "token", label: "A", secret: "secret-a" },
          { id: "b", type: "token", label: "B", secret: "plain:secret-b" },
        ],
      }),
    );

    const runs = Array.from({ length: 8 }, () => migrateCredentialStore(cwd));
    const snapshot = buildCredentialSnapshot([cwd], 2);
    expect(snapshot.revision).toBe(2);
    const results = await Promise.all(runs);

    expect(results.reduce((sum, item) => sum + item.credentials, 0)).toBe(2);
    const raw = readFileSync(join(home, ".code-shell", "credentials.json"), "utf8");
    const parsed = JSON.parse(raw) as { credentials: Array<{ id: string; secret: string }> };
    expect(parsed.credentials.map((cred) => cred.id)).toEqual(["a", "b"]);
    expect(parsed.credentials.every((cred) => cred.secret.startsWith("enc:safeStorage:"))).toBe(
      true,
    );
    expect(raw).not.toContain("secret-a");
    expect(raw).not.toContain("secret-b");
    const listed = new CredentialStore(cwd).list("full");
    expect(listed.map((cred) => ({ id: cred.id, secret: cred.secret }))).toEqual([
      { id: "a", secret: "secret-a" },
      { id: "b", secret: "secret-b" },
    ]);
  });

  test("async key operations run outside the file lock and retry against a concurrent editor", async () => {
    const root = join(home, ".code-shell"),
      file = join(root, "credentials.json");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        credentials: [{ id: "a", type: "token", label: "A", secret: "initial" }],
      }),
    );
    const legacy = new FakeSafeCipher();
    let first = true;
    setDefaultCredentialCipher(
      Object.assign(legacy, {
        asynchronous: {
          storagePrefix: "enc:safeStorage:",
          async decrypt(value: string) {
            expect(existsSync(root + ".lock")).toBe(false);
            return legacy.decrypt(value);
          },
          async encrypt(value: string) {
            expect(existsSync(root + ".lock")).toBe(false);
            if (first) {
              first = false;
              const other = new CredentialStore(undefined, new PlaintextCipher());
              other.save("user", { id: "b", type: "token", label: "B", secret: "concurrent" });
            }
            return legacy.encrypt(value);
          },
        },
      }),
    );
    expect((await migrateCredentialStore()).credentials).toBe(2);
    const updated = JSON.parse(readFileSync(file, "utf8"));
    expect(updated.credentials.map((v: { secret: string }) => legacy.decrypt(v.secret))).toEqual([
      "initial",
      "concurrent",
    ]);
  });

  test("refuses a linked legacy store without reading or replacing its target", async () => {
    setDefaultCredentialCipher(new FakeSafeCipher());
    const parent = join(home, ".code-shell");
    const file = join(parent, "credentials.json");
    const outside = join(home, "outside.json");
    mkdirSync(parent, { recursive: true });
    writeFileSync(
      outside,
      JSON.stringify({
        version: 1,
        credentials: [{ id: "outside", type: "token", label: "Outside", secret: "bare" }],
      }),
    );
    symlinkSync(outside, file);

    await expect(migrateCredentialStore()).rejects.toThrow(/bounded regular file/);
    expect(JSON.parse(readFileSync(outside, "utf8")).credentials[0].secret).toBe("bare");
  });

  function projectFile(folder: string, content: string): string {
    mkdirSync(join(folder, ".code-shell"), { recursive: true });
    const path = join(folder, ".code-shell", "credentials.json");
    writeFileSync(path, content);
    return path;
  }
  const plaintext = JSON.stringify({
    version: 1,
    credentials: [{ id: "legacy", type: "token", label: "Legacy", secret: "bare-secret" }],
  });

  test("a project that cannot be read does not leave the next one in plaintext", async () => {
    setDefaultCredentialCipher(new FakeSafeCipher());
    const damaged = join(cwd, "damaged");
    const next = join(cwd, "next");
    const damagedFile = projectFile(damaged, "<<<<<<< ours");
    const nextFile = projectFile(next, plaintext);

    expect((await migrateKnownCredentialStores([damaged, next])).credentials).toBe(1);
    expect(readFileSync(nextFile, "utf8")).not.toContain("bare-secret");
    expect(readFileSync(damagedFile, "utf8")).toBe("<<<<<<< ours");
  });

  test("a store that cannot be re-encrypted is left as it is for the read that follows", async () => {
    const legacy = new FakeSafeCipher();
    setDefaultCredentialCipher(
      Object.assign(legacy, {
        asynchronous: {
          storagePrefix: "enc:safeStorage:",
          decrypt: async (value: string) => legacy.decrypt(value),
          encrypt: async () => {
            throw new Error("keychain is locked");
          },
        },
      }),
    );
    const path = projectFile(cwd, plaintext);
    expect((await migrateCredentialStore(cwd)).credentials).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(plaintext);

    if (process.platform === "win32" || process.getuid?.() === 0) return;
    setDefaultCredentialCipher(new FakeSafeCipher());
    chmodSync(join(cwd, ".code-shell"), 0o555);
    chmodSync(cwd, 0o555);
    try {
      expect((await migrateCredentialStore(cwd)).credentials).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(plaintext);
    } finally {
      chmodSync(cwd, 0o755);
      chmodSync(join(cwd, ".code-shell"), 0o755);
    }
  });
});
