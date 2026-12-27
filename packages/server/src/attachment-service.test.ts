import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { bundleInSubprocess } from "../../../tests/helpers/bundle-in-subprocess.js";
import {
  DRAFT_ATTACHMENT_TTL_MS,
  MAX_STAGED_IMAGE_BYTES,
  SENT_ATTACHMENT_TTL_MS,
  cleanupAttachments,
  listRecentAttachments,
  markAttachmentsSent,
  stageImageBytes,
  stageImageDataUrl,
  stageFileBytes,
} from "./attachment-service.js";
import { probeImageBytes } from "./image-byte-probe.js";

export const IMAGE_FIXTURES = {
  "image/png": Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
  "image/jpeg": Buffer.from(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABD/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAEDAQE/EB//xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oACAECAQE/EB//xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oACAEBAAE/EB//2Q==",
    "base64",
  ),
  "image/gif": Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"),
  "image/webp": Buffer.from("UklGRhoAAABXRUJQVlA4TA4AAAAvAAAAAAcQEf0PRET/Aw==", "base64"),
} as const;

const PNG_URL = `data:image/png;base64,${IMAGE_FIXTURES["image/png"].toString("base64")}`;

describe("attachment-service", () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await realpath(mkdtempSync(join(tmpdir(), "cs-attachments-")));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  test("revoked stage, mark and cleanup operations leave attachment state intact", async () => {
    const input = { cwd, sessionId: "reviewed", dataUrl: PNG_URL, origin: "paste" as const };
    const revoked = () => {
      throw new Error("document revoked");
    };
    await expect(stageImageDataUrl(input, revoked)).rejects.toThrow("document revoked");
    expect(existsSync(join(cwd, ".code-shell"))).toBe(false);
    const staged = await stageImageDataUrl(input);
    await expect(markAttachmentsSent(cwd, input.sessionId, [staged], revoked)).rejects.toThrow(
      "document revoked",
    );
    expect(await listRecentAttachments(input)).toEqual([]);
    await markAttachmentsSent(cwd, input.sessionId, [staged]);
    await expect(cleanupAttachments(input, revoked)).rejects.toThrow("document revoked");
    expect(readFileSync(staged.absPath)).toEqual(IMAGE_FIXTURES["image/png"]);
    expect((await listRecentAttachments(input)).map((entry) => entry.id)).toEqual([staged.id]);
  });

  test("project cleanup removes copies a crash left half written, and nothing newer", async () => {
    const staged = await stageImageDataUrl({
      cwd,
      sessionId: "crashed",
      dataUrl: PNG_URL,
      origin: "mobile",
    });
    const dir = dirname(staged.absPath);
    const abandoned = join(dir, ".0a7e0d3c-5f0e-4a52-9a53-0d5b2a7d1c11.tmp");
    const running = join(dir, ".1b7e0d3c-5f0e-4a52-9a53-0d5b2a7d1c22.tmp");
    for (const path of [abandoned, running, join(dir, "notes.tmp")]) writeFileSync(path, "part");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(abandoned, old, old);
    utimesSync(join(dir, "notes.tmp"), old, old);
    const { removed } = await cleanupAttachments({ cwd });
    expect(removed).toEqual([abandoned]);
    expect(readdirSync(dir).sort()).toEqual(
      [basename(running), basename(staged.absPath), "manifest.jsonl", "notes.tmp"].sort(),
    );
  });

  test("writes a png data URL under .code-shell/attachments/<sessionId>", async () => {
    const meta = await stageImageDataUrl({
      cwd,
      sessionId: "sid-1",
      name: "截图.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });

    expect(meta.sessionId).toBe("sid-1");
    expect(meta.origin).toBe("paste");
    expect(meta.mime).toBe("image/png");
    expect(meta.size).toBeGreaterThan(0);
    expect(meta.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(meta.relPath).toStartWith(".code-shell/attachments/sid-1/");
    expect(meta.path).toBe(meta.relPath);
    expect(meta.absPath).toBe(join(cwd, meta.relPath!));
    expect(existsSync(meta.absPath)).toBe(true);
    expect(
      relative(cwd, meta.absPath).startsWith(join(".code-shell", "attachments", "sid-1")),
    ).toBe(true);
  });

  test("reuses the same file for the same hash in one session", async () => {
    const first = await stageImageDataUrl({
      cwd,
      sessionId: "sid-1",
      name: "a.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });
    const second = await stageImageDataUrl({
      cwd,
      sessionId: "sid-1",
      name: "b.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "os-drop",
    });

    expect(second.absPath).toBe(first.absPath);
    expect(second.relPath).toBe(first.relPath);
    expect(second.id).not.toBe(first.id);
  });

  for (const kind of ["image", "file"] as const) {
    const ext = kind === "image" ? ".jpg" : ".bin";
    const expected = kind === "image" ? IMAGE_FIXTURES["image/jpeg"] : Buffer.alloc(64 * 1024 + 1);
    const stage = (name: string) => {
      const input = { cwd, sessionId: "dedup", name: name + ext, origin: "picker" as const };
      return kind === "image"
        ? stageImageBytes({
            ...input,
            mime: "image/jpeg",
            bytes: Buffer.concat([expected, Buffer.from([0])]),
          })
        : stageFileBytes({ ...input, bytes: expected });
    };

    for (const [scenario, name, grow] of [
      ["same name", "first", false],
      ["different name", "second", false],
      ["different size", "first", true],
    ] as const) {
      test(`${kind} staging skips rewritten files and reuses a valid copy (${scenario})`, async () => {
        const first = await stage("first");
        const changed = grow ? Buffer.concat([expected, Buffer.from([1])]) : Buffer.from(expected);
        if (!grow) changed[changed.length - 1] ^= 0xff;
        writeFileSync(first.absPath, changed);

        const retry = await stage(name);
        const stored = readFileSync(retry.absPath);
        expect(createHash("sha256").update(stored).digest("hex")).toBe(retry.sha256);
        expect(stored).toEqual(expected);
        expect(retry.absPath).not.toBe(first.absPath);
        expect(basename(retry.absPath)).toStartWith(`${retry.sha256.slice(0, 16)}-`);
        expect(retry.absPath).toEndWith(ext);
        expect(retry.id).toStartWith(`att_${retry.sha256.slice(0, 16)}_`);

        const again = await stage("third");
        expect(again.absPath).toBe(retry.absPath);
        expect(new Set([first.id, retry.id, again.id]).size).toBe(3);
        expect(readFileSync(first.absPath)).toEqual(changed);
      });
    }
  }

  test("ordinary tool image uploads preserve rewrites and reuse the verified copy", async () => {
    const input = {
      cwd,
      sessionId: "pet-work-target",
      name: "wechat screenshot.png",
      origin: "tool" as const,
      mime: "image/png",
      bytes: IMAGE_FIXTURES["image/png"],
    };
    const first = await stageImageBytes(input);
    const changed = Buffer.from(input.bytes);
    changed[changed.length - 1] ^= 1;
    writeFileSync(first.absPath, changed);

    const retry = await stageImageBytes(input);
    expect(retry.absPath).not.toBe(first.absPath);
    expect(readFileSync(retry.absPath)).toEqual(input.bytes);
    const again = await stageImageBytes(input);
    expect(again.absPath).toBe(retry.absPath);
    expect(again.id).not.toBe(retry.id);
    expect(readFileSync(first.absPath)).toEqual(changed);
  });

  test("concurrent same-name uploads preserve an occupied path and leave one good copy", async () => {
    const input = {
      cwd,
      sessionId: "concurrent",
      name: "same.txt",
      origin: "picker" as const,
      bytes: Buffer.from("original"),
    };
    const first = await stageFileBytes(input);
    writeFileSync(first.absPath, "modified");
    const copies = await Promise.all(Array.from({ length: 6 }, () => stageFileBytes(input)));
    expect(new Set(copies.map((copy) => copy.id)).size).toBe(copies.length);
    expect(new Set(copies.map((copy) => copy.absPath)).size).toBe(1);
    const path = copies[0]!.absPath;
    expect(readFileSync(path)).toEqual(input.bytes);
    expect(readFileSync(first.absPath, "utf8")).toBe("modified");
    expect(readdirSync(dirname(path)).sort()).toEqual(
      [basename(first.absPath), basename(path), "manifest.jsonl"].sort(),
    );
  });

  // Patch built-ins only in a disposable Node process, never in the shared Bun shard.
  function runWithLinkError(scenario: string) {
    bundleInSubprocess([join(import.meta.dir, "attachment-service.ts")], cwd, {
      naming: "[name].mjs",
    });
    const script = `
      import assert from "node:assert/strict";
      import { writeFileSync } from "node:fs";
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { basename, dirname } from "node:path";

      let code = "ENOTSUP";
      let beforeLink;
      fs.link = async (_, target) => {
        beforeLink?.(target);
        throw Object.assign(new Error(code), { code });
      };
      syncBuiltinESMExports();
      const { stageFileBytes, stageImageBytes } = await import("./attachment-service.mjs");
      const input = { cwd: process.cwd(), sessionId: "fallback", origin: "picker" };
      ${scenario}
    `;
    const result = Bun.spawnSync(["node", "--input-type=module", "-e", script], {
      cwd,
      timeout: 10_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }

  for (const kind of ["image", "file"]) {
    test(`${kind} staging without hard links preserves rewrites and reuses verified bytes`, () => {
      runWithLinkError(`
        const image = ${kind === "image"};
        const expected = image
          ? Buffer.from("${IMAGE_FIXTURES["image/jpeg"].toString("base64")}", "base64")
          : Buffer.alloc(64 * 1024 + 1);
        const bytes = image ? Buffer.concat([expected, Buffer.of(0)]) : expected;
        const stage = (name) => image
          ? stageImageBytes({ ...input, name, mime: "image/jpeg", bytes })
          : stageFileBytes({ ...input, name, bytes });
        const first = await stage("first");
        assert.deepEqual(await fs.readFile(first.absPath), expected);
        const changed = Buffer.from(expected);
        changed[changed.length - 1] ^= 0xff;
        await fs.writeFile(first.absPath, changed);
        const retry = await stage("first");
        assert.notEqual(retry.absPath, first.absPath);
        assert.deepEqual(await fs.readFile(retry.absPath), expected);
        const again = await stage("second");
        assert.equal(again.absPath, retry.absPath);
        assert.notEqual(again.id, retry.id);
        assert.deepEqual(await fs.readFile(first.absPath), changed);
        assert.deepEqual(
          (await fs.readdir(dirname(first.absPath))).sort(),
          [basename(first.absPath), basename(retry.absPath), "manifest.jsonl"].sort(),
        );
      `);
    });
  }

  for (const linkError of ["EEXIST", "ENOTSUP"]) {
    test(`strict image staging verifies a path occupied after the scan (link ${linkError})`, () => {
      runWithLinkError(`
        const jpeg = Buffer.from("${IMAGE_FIXTURES["image/jpeg"].toString("base64")}", "base64");
        const bytes = Buffer.concat([jpeg, Buffer.of(0)]);
        let occupied;
        const stage = (sessionId, competingBytes) => {
          beforeLink = (target) => {
            beforeLink = undefined;
            occupied = target;
            writeFileSync(target, competingBytes, { flag: "wx" });
            throw Object.assign(new Error("link failed"), { code: "${linkError}" });
          };
          return stageImageBytes(
            { ...input, sessionId, mime: "image/jpeg", bytes },
            { onPrefixMismatch: "reject" },
          );
        };
        const match = await stage("matching", jpeg);
        assert.equal(match.absPath, occupied);
        const changed = Buffer.from(jpeg);
        changed[changed.length - 1] ^= 1;
        await assert.rejects(stage("conflict", changed), {
          message: "existing attachment does not match staged content",
        });
        assert.deepEqual(await fs.readdir(dirname(occupied)), [basename(occupied)]);
        assert.deepEqual(await fs.readFile(occupied), changed);
      `);
    });
  }

  test("concurrent uploads without hard links recheck a path occupied after the scan", () => {
    runWithLinkError(`
      code = "EOPNOTSUPP";
      const bytes = Buffer.alloc(1024 * 1024);
      const changed = Buffer.from(bytes);
      changed[changed.length - 1] = 1;
      let occupied;
      beforeLink = (target) => {
        if (occupied) return;
        occupied = target;
        writeFileSync(target, changed, { flag: "wx" });
      };
      const stage = () => stageFileBytes({ ...input, name: "same.bin", bytes });
      const copies = await Promise.all(Array.from({ length: 6 }, stage));
      const path = copies[0].absPath;
      assert.notEqual(path, occupied);
      assert.equal(new Set(copies.map((copy) => copy.absPath)).size, 1);
      assert.deepEqual(await fs.readFile(occupied), changed);
      assert.deepEqual(await fs.readFile(path), bytes);
      assert.deepEqual(
        (await fs.readdir(dirname(path))).sort(),
        [basename(occupied), basename(path), "manifest.jsonl"].sort(),
      );
    `);
  });

  test("a long name cut inside an emoji still names the file on disk", () => {
    // Only Node reads half an emoji back as another path; Bun would hide this.
    runWithLinkError(`
      const name = "a".repeat(79) + String.fromCodePoint(0x1f600) + ".pdf";
      const staged = await stageFileBytes({ ...input, name, bytes: Buffer.from("x") });
      assert.equal(staged.absPath, await fs.realpath(staged.absPath));
      assert.ok(staged.absPath.endsWith("-" + "a".repeat(79) + ".pdf"));
    `);
  });

  test("hard link permission and disk errors propagate and leave no temporary files", () => {
    runWithLinkError(`
      for (code of ["EACCES", "EPERM", "ENOSPC"]) {
        await assert.rejects(stageFileBytes({ ...input, bytes: Buffer.of(1) }), { code });
        assert.deepEqual(await fs.readdir(".code-shell/attachments/fallback"), []);
      }
    `);
  });

  test("a failed copy without hard links leaves another writer's file intact", () => {
    runWithLinkError(`
      code = "ENOSYS";
      const copyFile = fs.copyFile;
      let occupied;
      fs.copyFile = async (_, target) => {
        occupied = target;
        writeFileSync(target, "other", { flag: "wx" });
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      };
      syncBuiltinESMExports();
      const stage = () => stageFileBytes({ ...input, name: "same", bytes: Buffer.from("local") });
      await assert.rejects(stage(), { code: "ENOSPC" });
      assert.deepEqual(await fs.readdir(dirname(occupied)), [basename(occupied)]);
      fs.copyFile = copyFile;
      syncBuiltinESMExports();
      const retry = await stage();
      assert.equal(await fs.readFile(retry.absPath, "utf8"), "local");
      assert.equal(await fs.readFile(occupied, "utf8"), "other");
    `);
  });

  test("a valid copy does not mask a non-file with the same prefix", async () => {
    const input = {
      cwd,
      sessionId: "mixed",
      name: "a.txt",
      origin: "picker" as const,
      bytes: Buffer.from("sample"),
    };
    const first = await stageFileBytes(input);
    mkdirSync(join(dirname(first.absPath), `${first.sha256.slice(0, 16)}-z.txt`));
    await expect(stageFileBytes(input)).rejects.toThrow("regular file");
    expect(readFileSync(first.absPath)).toEqual(input.bytes);
  });

  test("stages mobile raw bytes and source files through the canonical attachment path", async () => {
    const bytes = Buffer.from(PNG_URL.slice(PNG_URL.indexOf(",") + 1), "base64");
    const spool = join(cwd, "mobile-upload.bin");
    writeFileSync(spool, bytes);
    const fromBytes = await stageImageBytes({
      cwd,
      sessionId: "sid-mobile",
      name: "phone.png",
      mime: "image/png",
      bytes,
      origin: "mobile",
    });
    const fromFile = await stageImageBytes({
      cwd,
      sessionId: "sid-mobile",
      name: "phone-copy.png",
      mime: "image/png",
      sourceFile: spool,
      origin: "mobile",
    });

    expect(fromBytes.origin).toBe("mobile");
    expect(fromFile.absPath).toBe(fromBytes.absPath);
    expect(fromFile.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(fromFile.relPath).toStartWith(".code-shell/attachments/sid-mobile/");
    expect(existsSync(spool)).toBe(true);
  });

  test("stages IM files under the Pet session attachment root", async () => {
    const meta = await stageFileBytes({
      cwd,
      sessionId: "pet-session",
      name: "../../notes.txt",
      mime: "text/plain",
      bytes: Buffer.from("hello"),
      origin: "im-gateway",
    });
    expect(meta).toMatchObject({
      kind: "file",
      origin: "im-gateway",
      mime: "text/plain",
      size: 5,
      originalName: "notes.txt",
    });
    expect(relative(cwd, meta.absPath)).toStartWith(
      join(".code-shell", "attachments", "pet-session"),
    );
    expect(readFileSync(meta.absPath, "utf-8")).toBe("hello");
  });

  test("accepts structurally valid PNG, JPEG, GIF, and WebP bytes", async () => {
    for (const [mime, bytes] of Object.entries(IMAGE_FIXTURES)) {
      const meta = await stageImageBytes({
        cwd,
        sessionId: `valid-${mime.slice(mime.indexOf("/") + 1)}`,
        name: `fixture.${mime.slice(mime.indexOf("/") + 1)}`,
        mime,
        bytes,
        origin: "mobile",
      });
      expect(meta.mime).toBe(mime);
      expect(meta.size).toBe(bytes.length);
    }
  });

  test("strips bytes after JPEG EOI before staging while keeping strict probing", async () => {
    const jpeg = IMAGE_FIXTURES["image/jpeg"];
    const trailers = [
      Buffer.from([0x00]),
      Buffer.alloc(16),
      jpeg,
      Buffer.from("00000018667479706d703432", "hex"),
    ];
    const expectedSha256 = createHash("sha256").update(jpeg).digest("hex");

    for (const [index, trailer] of trailers.entries()) {
      const bytes = Buffer.concat([jpeg, trailer]);
      expect(() => probeImageBytes("image/jpeg", bytes)).toThrow(
        "invalid JPEG image structure: trailing bytes after EOI",
      );

      const meta = await stageImageBytes({
        cwd,
        sessionId: `jpeg-trailer-${index}`,
        name: "photo.jpg",
        mime: "image/jpeg",
        bytes,
        origin: "im-gateway",
      });

      expect(meta.size).toBe(jpeg.length);
      expect(meta.sha256).toBe(expectedSha256);
      expect(readFileSync(meta.absPath)).toEqual(jpeg);
    }
  });

  test("does not strip trailing bytes from non-JPEG image formats", async () => {
    for (const mime of ["image/png", "image/gif", "image/webp"] as const) {
      await expect(
        stageImageBytes({
          cwd,
          sessionId: `trailing-${mime.slice(mime.indexOf("/") + 1)}`,
          mime,
          bytes: Buffer.concat([IMAGE_FIXTURES[mime], Buffer.from([0x00])]),
          origin: "im-gateway",
        }),
      ).rejects.toThrow(/invalid|mismatch/i);
    }
  });

  test("rejects truncated or malformed image structures for every allowed MIME", async () => {
    for (const [mime, bytes] of Object.entries(IMAGE_FIXTURES)) {
      await expect(
        stageImageBytes({
          cwd,
          sessionId: "truncated",
          name: "truncated.bin",
          mime,
          bytes: bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 2))),
          origin: "mobile",
        }),
      ).rejects.toThrow(/invalid|truncated|structure/i);
    }
    await expect(
      stageImageBytes({
        cwd,
        sessionId: "malformed",
        name: "magic-only.png",
        mime: "image/png",
        bytes: Buffer.from("89504e470d0a1a0a", "hex"),
        origin: "mobile",
      }),
    ).rejects.toThrow(/invalid|truncated|structure/i);
  });

  test("rejects declared MIME that does not match the actual image bytes", async () => {
    await expect(
      stageImageBytes({
        cwd,
        sessionId: "confused",
        name: "not-a-jpeg.jpg",
        mime: "image/jpeg",
        bytes: IMAGE_FIXTURES["image/png"],
        origin: "mobile",
      }),
    ).rejects.toThrow(/MIME|signature/i);
    await expect(
      stageImageDataUrl({
        cwd,
        sessionId: "confused-inline",
        name: "not-a-png.png",
        mime: "image/png",
        dataUrl: `data:image/png;base64,${IMAGE_FIXTURES["image/gif"].toString("base64")}`,
        origin: "mobile",
      }),
    ).rejects.toThrow(/MIME|signature/i);
  });

  test("rejects unsafe session ids", async () => {
    await expect(
      stageImageDataUrl({
        cwd,
        sessionId: "../x",
        name: "a.png",
        mime: "image/png",
        dataUrl: PNG_URL,
        origin: "paste",
      }),
    ).rejects.toThrow("invalid session id");

    await expect(
      stageImageDataUrl({
        cwd,
        sessionId: "bad\nid",
        name: "a.png",
        mime: "image/png",
        dataUrl: PNG_URL,
        origin: "paste",
      }),
    ).rejects.toThrow("invalid session id");
  });

  test("rejects unsupported data URL MIME", async () => {
    await expect(
      stageImageDataUrl({
        cwd,
        sessionId: "sid-1",
        name: "a.bin",
        mime: "application/octet-stream",
        dataUrl: "data:application/octet-stream;base64,AAAA",
        origin: "paste",
      }),
    ).rejects.toThrow("unsupported image data URL MIME");
  });

  test("rejects decoded image data URLs above the main-process size cap", async () => {
    const tooLargeBase64 = "A".repeat(Math.ceil((MAX_STAGED_IMAGE_BYTES + 1) / 3) * 4);

    await expect(
      stageImageDataUrl({
        cwd,
        sessionId: "sid-1",
        name: "huge.png",
        mime: "image/png",
        dataUrl: `data:image/png;base64,${tooLargeBase64}`,
        origin: "paste",
      }),
    ).rejects.toThrow("decoded size limit");
  });

  test("rejects a pre-existing symlink attachments root", async () => {
    const outside = mkdtempSync(join(tmpdir(), "cs-attachments-outside-"));
    try {
      mkdirSync(join(cwd, ".code-shell"), { recursive: true });
      symlinkSync(outside, join(cwd, ".code-shell", "attachments"), "dir");

      await expect(
        stageImageDataUrl({
          cwd,
          sessionId: "sid-1",
          name: "a.png",
          mime: "image/png",
          dataUrl: PNG_URL,
          origin: "paste",
        }),
      ).rejects.toThrow("symlink");

      expect(existsSync(join(outside, "sid-1"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects a pre-existing symlink attachment session directory", async () => {
    const outside = mkdtempSync(join(tmpdir(), "cs-attachments-outside-"));
    try {
      mkdirSync(join(cwd, ".code-shell", "attachments"), { recursive: true });
      symlinkSync(outside, join(cwd, ".code-shell", "attachments", "sid-1"), "dir");

      await expect(
        stageImageDataUrl({
          cwd,
          sessionId: "sid-1",
          name: "a.png",
          mime: "image/png",
          dataUrl: PNG_URL,
          origin: "paste",
        }),
      ).rejects.toThrow("symlink");

      expect(existsSync(join(outside, "manifest.jsonl"))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects a pre-existing symlink file matching the attachment hash", async () => {
    const outside = mkdtempSync(join(tmpdir(), "cs-attachments-outside-"));
    try {
      const sessionDir = join(cwd, ".code-shell", "attachments", "sid-1");
      mkdirSync(sessionDir, { recursive: true });
      const bytes = IMAGE_FIXTURES["image/png"];
      const sha16 = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
      const outsideFile = join(outside, "secret.png");
      writeFileSync(outsideFile, "keep", "utf-8");
      symlinkSync(outsideFile, join(sessionDir, `${sha16}-evil.png`));

      await expect(
        stageImageDataUrl({
          cwd,
          sessionId: "sid-1",
          name: "a.png",
          mime: "image/png",
          dataUrl: PNG_URL,
          origin: "paste",
        }),
      ).rejects.toThrow("symlink");

      expect(readFileSync(outsideFile, "utf-8")).toBe("keep");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("rejects a non-file entry matching the attachment hash", async () => {
    const sessionDir = join(cwd, ".code-shell", "attachments", "sid-1");
    mkdirSync(sessionDir, { recursive: true });
    const sha16 = createHash("sha256")
      .update(IMAGE_FIXTURES["image/png"])
      .digest("hex")
      .slice(0, 16);
    mkdirSync(join(sessionDir, `${sha16}-directory.png`));

    await expect(
      stageImageDataUrl({
        cwd,
        sessionId: "sid-1",
        name: "a.png",
        mime: "image/png",
        dataUrl: PNG_URL,
        origin: "paste",
      }),
    ).rejects.toThrow(/regular file/i);
  });

  test("rejects oversized attachment metadata before writing a manifest", async () => {
    await expect(
      stageFileBytes({
        cwd,
        sessionId: "sid-large-meta",
        name: "x".repeat(1_025),
        mime: "text/plain",
        bytes: Buffer.from("small"),
        origin: "picker",
      }),
    ).rejects.toThrow(/metadata/i);
    expect(existsSync(join(cwd, ".code-shell", "attachments", "sid-large-meta"))).toBe(false);
  });

  describe("in a git repository", () => {
    const OLD_RULE = "*\n!.gitignore\n";
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], {
        cwd,
        encoding: "utf8",
      });
    const untracked = () =>
      git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
    const write = (name: string, content: string) => {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), content);
    };
    const stage = () =>
      stageImageDataUrl({ cwd, sessionId: "sid-1", dataUrl: PNG_URL, origin: "paste" });

    beforeEach(() => {
      git("init", "-q");
    });

    test("keeps attachments out of it and touches no rule of the project", async () => {
      write(".code-shell/.gitignore", "settings.local.json\n");
      write(".code-shell/skills/review/SKILL.md", "# Review\n");

      await markAttachmentsSent(cwd, "sid-1", [await stage()]);

      expect(untracked()).toEqual([
        "?? .code-shell/.gitignore",
        "?? .code-shell/skills/review/SKILL.md",
      ]);
      expect(readFileSync(join(cwd, ".code-shell/.gitignore"), "utf8")).toBe(
        "settings.local.json\n",
      );
      const rule = join(cwd, ".code-shell/attachments/.gitignore");
      writeFileSync(rule, "*\n# mine\n");
      await stage();
      expect(readFileSync(rule, "utf8")).toBe("*\n# mine\n");
    });

    test("keeps an edit made while staging the narrower rule", async () => {
      write(".code-shell/.gitignore", OLD_RULE);
      const rule = join(cwd, ".code-shell/.gitignore");
      const original = fsPromises.writeFile;
      let edited = false;
      const spy = spyOn(fsPromises, "writeFile").mockImplementation(async (file, data, options) => {
        await original(file, data, options);
        if (String(file).startsWith(rule + ".")) {
          writeFileSync(rule, "# edited by user\n");
          edited = true;
        }
      });
      try {
        await stage();
        expect(edited).toBe(true);
        expect(readFileSync(rule, "utf8")).toBe("# edited by user\n");
      } finally {
        spy.mockRestore();
      }
    });

    test("narrows the rule that used to hide the whole directory", async () => {
      write(".code-shell/.gitignore", OLD_RULE);
      write(".code-shell/skills/review/SKILL.md", "# Review\n");
      write(".code-shell/credentials.json", "{}\n");
      write(".code-shell/settings.local.json", "{}\n");
      expect(untracked()).toEqual(["?? .code-shell/.gitignore"]);

      await stage();

      expect(untracked()).toEqual([
        "?? .code-shell/.gitignore",
        "?? .code-shell/skills/review/SKILL.md",
      ]);
      expect(readdirSync(join(cwd, ".code-shell")).sort()).toEqual([
        ".gitignore",
        "attachments",
        "credentials.json",
        "settings.local.json",
        "skills",
      ]);
    });

    test("narrows it to what the settings would add on their own", async () => {
      const rule = join(cwd, ".code-shell/.gitignore");
      write(".code-shell/.gitignore", OLD_RULE);
      await stage();
      const narrowed = readFileSync(rule, "utf8");

      rmSync(rule);
      new SettingsManager(cwd).saveLocalSetting("model", "fixture", cwd);

      expect(readFileSync(rule, "utf8")).toBe(narrowed);
    });

    test.each<[string, () => void]>([
      ["was edited", () => write(".code-shell/.gitignore", `${OLD_RULE}!skills/\n`)],
      ["is tracked", () => git("add", ".code-shell/.gitignore")],
    ])("leaves that rule alone when it %s", async (_reason, prepare) => {
      write(".code-shell/.gitignore", OLD_RULE);
      prepare();
      const rule = readFileSync(join(cwd, ".code-shell/.gitignore"), "utf8");

      await stage();

      expect(readFileSync(join(cwd, ".code-shell/.gitignore"), "utf8")).toBe(rule);
    });
  });

  test("listRecentAttachments returns sent manifest entries only", async () => {
    const meta = await stageImageDataUrl({
      cwd,
      sessionId: "sid-1",
      name: "a.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });

    expect(await listRecentAttachments({ cwd })).toEqual([]);
    await markAttachmentsSent(cwd, "sid-1", [meta]);
    const recent = await listRecentAttachments({ cwd });
    expect(recent).toHaveLength(1);
    expect(recent[0]!.id).toBe(meta.id);
  });

  test("cleanup removes expired draft and sent files by TTL", async () => {
    const draft = await stageImageDataUrl({
      cwd,
      sessionId: "sid-draft",
      name: "a.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });
    const sent = await stageImageDataUrl({
      cwd,
      sessionId: "sid-sent",
      name: "b.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });
    await markAttachmentsSent(cwd, "sid-sent", [sent]);

    const tooEarly = await cleanupAttachments({
      cwd,
      now: draft.createdAt + DRAFT_ATTACHMENT_TTL_MS - 1,
    });
    expect(tooEarly.removed).toEqual([]);

    const draftCleanup = await cleanupAttachments({
      cwd,
      now: draft.createdAt + DRAFT_ATTACHMENT_TTL_MS + 1,
    });
    expect(draftCleanup.removed).toContain(draft.absPath);
    expect(existsSync(draft.absPath)).toBe(false);
    expect(existsSync(sent.absPath)).toBe(true);

    const sentCleanup = await cleanupAttachments({
      cwd,
      now: Date.now() + SENT_ATTACHMENT_TTL_MS + 1,
    });
    expect(sentCleanup.removed).toContain(sent.absPath);
    expect(existsSync(sent.absPath)).toBe(false);
  });

  test("session cleanup removes only the target session", async () => {
    const one = await stageImageDataUrl({
      cwd,
      sessionId: "one",
      name: "a.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });
    const two = await stageImageDataUrl({
      cwd,
      sessionId: "two",
      name: "b.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });

    // A stale or forged manifest must not cause a different session's file to be removed.
    writeFileSync(
      join(dirname(one.absPath), "manifest.jsonl"),
      JSON.stringify({ ...two, sessionId: "one", event: "sent" }) + "\n",
      { flag: "a" },
    );
    const result = await cleanupAttachments({ cwd, sessionId: "one" });
    expect(result.sessionsRemoved).toEqual(["one"]);
    expect(existsSync(dirname(one.absPath))).toBe(false);
    expect(existsSync(two.absPath)).toBe(true);
  });

  test("cleanup ignores manifest paths outside the attachments root", async () => {
    const meta = await stageImageDataUrl({
      cwd,
      sessionId: "sid-1",
      name: "a.png",
      mime: "image/png",
      dataUrl: PNG_URL,
      origin: "paste",
    });
    const outside = join(cwd, "outside-secret.txt");
    writeFileSync(outside, "keep", "utf-8");
    const manifest = join(cwd, ".code-shell", "attachments", "sid-1", "manifest.jsonl");
    writeFileSync(
      manifest,
      JSON.stringify({
        event: "staged",
        id: "evil",
        sessionId: "sid-1",
        kind: "file",
        origin: "picker",
        path: "outside-secret.txt",
        absPath: outside,
        relPath: "outside-secret.txt",
        size: 4,
        sha256: "0".repeat(64),
        createdAt: 1,
      }) + "\n",
      { flag: "a" },
    );

    const result = await cleanupAttachments({ cwd, now: Date.now() + DRAFT_ATTACHMENT_TTL_MS + 1 });
    expect(result.removed).not.toContain(outside);
    expect(existsSync(outside)).toBe(true);
    expect(result.removed).toContain(meta.absPath);
  });
});
