import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialFileCommand, type CredentialFileSnapshot } from "./credential-files.js";

test("pending retirement count is a fixed user-only projection over opaque legacy records", () => {
  const root = mkdtempSync(join(tmpdir(), "link-retirement-count-"));
  try {
    const user = join(root, "user");
    const count = (payload: unknown = {}, permit?: Int32Array) =>
      credentialFileCommand(user, "credentials/pendingRetirements", payload, permit);
    expect(count()).toBe(0);
    expect(existsSync(user)).toBe(false);
    mkdirSync(user);
    const path = join(user, "credentials.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        credentials: [
          { type: "oauth", secret: "enc:fixture-token" },
          { type: "remote-link-retirement", secret: "enc:opaque" },
          { type: "remote-link-retirement", version: 2, unknown: true },
        ],
      }),
    );
    const before = readFileSync(path);
    expect(count()).toBe(2);
    expect(readFileSync(path)).toEqual(before);
    expect(() => count({ scope: "project", cwd: root })).toThrow(/Invalid/);
    expect(() => count({ scope: "user" })).toThrow(/Invalid/);
    expect(() => count({}, new Int32Array(new SharedArrayBuffer(4)).fill(-1))).toThrow(/revoked/);
    writeFileSync(path, "invalid");
    expect(() => count()).toThrow(/Invalid credential store/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("user and project alias the same credential directory without taking its lock twice", () => {
  const root = mkdtempSync(join(tmpdir(), "link-aliased-credential-"));
  try {
    const user = join(root, ".code-shell");
    const before = credentialFileCommand(user, "credentials/read", {
      scope: "user",
    }) as CredentialFileSnapshot;
    const file = {
      version: 1,
      credentials: [{ type: "token", id: "fixture", label: "fixture", secret: "enc:fixture" }],
    };
    expect(
      credentialFileCommand(user, "credentials/commit", {
        scope: "user",
        expectedRevision: before.revision,
        file,
        projectGuard: { cwd: root, revision: before.revision },
      }),
    ).toBe(true);
    expect(
      (credentialFileCommand(user, "credentials/read", { scope: "user" }) as CredentialFileSnapshot)
        .file,
    ).toEqual(file);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "credentials in a folder this user cannot write are still read",
  () => {
    const root = mkdtempSync(join(tmpdir(), "credential-read-only-"));
    const directory = join(root, ".code-shell");
    const file = {
      version: 1,
      credentials: [{ type: "token", id: "fixture", label: "fixture", secret: "fixture-value" }],
    };
    mkdirSync(directory);
    writeFileSync(join(directory, "credentials.json"), JSON.stringify(file));
    chmodSync(directory, 0o555);
    chmodSync(root, 0o555);
    try {
      expect(
        credentialFileCommand(undefined, "credentials/read", { scope: "project", cwd: root }),
      ).toMatchObject({ file });
      expect(readdirSync(root)).toEqual([".code-shell"]);
    } finally {
      chmodSync(root, 0o755);
      chmodSync(directory, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a read that fails says which file or folder is at fault", () => {
  const root = mkdtempSync(join(tmpdir(), "credential-unreadable-"));
  const directory = join(root, ".code-shell");
  const path = join(directory, "credentials.json");
  const read = () =>
    credentialFileCommand(undefined, "credentials/read", { scope: "project", cwd: root });
  try {
    mkdirSync(directory);
    writeFileSync(path, "<<<<<<< ours");
    expect(read).toThrow(path);
    writeFileSync(path, JSON.stringify({ credentials: [] }));
    expect(read).toThrow(path);
    rmSync(path);
    symlinkSync(join(root, "elsewhere.json"), path);
    expect(read).toThrow(path);
    rmSync(directory, { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), directory);
    expect(read).toThrow(directory);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
