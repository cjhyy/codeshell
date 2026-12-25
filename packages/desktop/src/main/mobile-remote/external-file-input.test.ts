import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  stageFileFromSpool,
  stageImageBytes,
  type InputAttachmentMeta,
} from "@cjhyy/code-shell-server/storage";
import { requireRendererProjectEntryPath } from "../renderer-project-path.js";
import { dispatchSessionInput } from "./dispatch-session-input.js";
import { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import { MobilePermissionModes } from "./permission-modes.js";

const sessionId = "external";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function harness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "external-file-input-")));
  roots.push(root);
  const cwd = join(root, "project");
  mkdirSync(cwd);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sent: any[] = [];
  const control = {
    epoch: 1,
    isEnabled: () => true,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async send(_id: string, input: unknown, _owner: number, _goal: unknown, hooks: any) {
      await hooks.beforeInput();
      hooks.assertInputOwner();
      sent.push(input);
      hooks.accepted();
      return { ok: true, reason: "completed", streamed: true };
    },
  };
  const commands = new MobileExternalRuntimeCommands({
    authenticated: () => true,
    authority: async () => ({
      stamp: "root",
      cwd,
      projectId: "project",
      rootId: "root",
      assertCurrent() {},
    }),
    owner: () => 77,
    control: () => control,
    mirror: { runtimeEpoch: () => 1, getCwd: () => cwd, captureActiveRun: () => undefined },
    isExternal: () => true,
    exists: () => true,
    attachmentPath: requireRendererProjectEntryPath,
  } as never);
  await commands.observe({
    type: "session.select",
    sessionId,
    viewerId: "tab",
    deviceId: "phone",
  });
  const target = await commands.prepare("tab", "phone", sessionId);
  const submit = (attachments: InputAttachmentMeta[], task = "", token: string | undefined = "t") =>
    target.submit({
      id: "run",
      params: {
        task,
        clientMessageId: "input",
        attachments,
        ...(token && { sessionInputToken: token }),
      },
    } as never);
  const file = async (name: string, bytes: Buffer, mime = "application/pdf", owner = sessionId) => {
    const path = join(root, "spool");
    writeFileSync(path, bytes);
    return stageFileFromSpool(
      { cwd, sessionId: owner, name, mime, origin: "mobile" },
      { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    );
  };
  const image = () =>
    stageImageBytes({
      cwd,
      sessionId,
      name: "a.png",
      mime: "image/png",
      bytes: PNG,
      origin: "mobile",
    });
  return { root, cwd, commands, sent, submit, file, image };
}

test("a file over the history limit is sent by path and recorded as unavailable", async () => {
  const h = await harness();
  const size = 20 * 1024 * 1024 + 1;
  const meta = await h.file("季度 report.pdf", Buffer.alloc(size));
  expect(await h.submit([meta])).toEqual({ ok: true });
  expect(h.sent[0]).toMatchObject({
    text: "",
    displayText: "附件",
    transcriptContent: "",
    attachments: [{ path: meta.absPath, kind: "file", name: "季度 report.pdf", size }],
    historyAttachments: { text: "", files: [], unavailable: true },
  });
});

test("each attachment keeps its own kind and an engine never gets a file as an image", async () => {
  const h = await harness();
  const picture = await h.image();
  const heic = await h.file("photo.heic", Buffer.from("x"), "image/heic");
  expect(await h.submit([picture, heic])).toEqual({ ok: true });
  expect(h.sent[0].displayText).toBe("附件");
  expect(h.sent[0].attachments).toEqual([
    { path: picture.absPath, kind: "image", mime: "image/png", name: "a.png", size: picture.size },
    { path: heic.absPath, kind: "file", name: "photo.heic", size: 1 },
  ]);
  expect(h.sent[0].historyAttachments.files).toHaveLength(2);
  await h.submit([picture]);
  expect(h.sent[1].displayText).toBe("图片");
});

test("without a recorded history payload only images are listed as image paths", async () => {
  const h = await harness();
  const picture = await h.image();
  const pdf = await h.file("a.pdf", Buffer.from("x"));
  await h.submit([picture, pdf], "look", "");
  const [before, images] = h.sent[0].transcriptContent.split("<attached-image-paths>");
  expect(images).toContain(picture.absPath);
  expect(images).not.toContain(pdf.absPath);
  expect(before).toContain(`- file: ${pdf.absPath}`);
});

test("a file of another Session or one replaced after staging is refused, never unknown", async () => {
  const h = await harness();
  const other = await h.file("a.pdf", Buffer.from("x"), "application/pdf", "another");
  const mine = await h.file("b.pdf", Buffer.from("y"));
  const outside = join(h.cwd, "b.pdf");
  writeFileSync(outside, "y");
  const gone = await h.file("c.pdf", Buffer.from("z"));
  renameSync(gone.absPath, join(h.root, "moved"));
  for (const meta of [
    other,
    { ...other, sessionId },
    { ...mine, absPath: outside },
    { ...mine, absPath: outside, relPath: "b.pdf", path: "b.pdf" },
    gone,
  ])
    expect(await h.submit([meta])).toMatchObject({ ok: false, answered: true });
  expect(h.sent).toEqual([]);
});

test("a phone's file for an external Session passes from its upload to the runtime", async () => {
  const h = await harness();
  const bytes = Buffer.from("%PDF");
  const path = join(h.root, "upload");
  writeFileSync(path, bytes);
  const settled: string[] = [];
  const modes = new MobilePermissionModes();
  const reply = await dispatchSessionInput(
    {
      remote: {},
      getBridge: () => ({}),
      mobileSessionCwds: new Map(),
      mobilePermissionModes: modes,
      requireModeReceipt: true,
      broadcastDesktopSessionSettings() {},
      broadcastMobileSession() {},
      externalCommands: h.commands,
      uploads: {
        claim: (_device: string, uploadId: string) => ({
          uploadId,
          claimId: "claim",
          clientId: "pdf",
          name: "a.pdf",
          mime: "application/pdf",
          size: bytes.length,
          path,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        }),
        async release() {
          settled.push("release");
        },
        async finalize() {
          settled.push("finalize");
        },
      },
    } as never,
    {
      sessionId,
      clientMessageId: "input",
      viewerId: "tab",
      deviceId: "phone",
      input: {
        text: "read",
        attachments: [
          {
            transport: "upload",
            uploadId: "u",
            clientId: "pdf",
            name: "a.pdf",
            mime: "application/pdf",
            size: bytes.length,
          },
        ],
      },
      selection: { fallbackCwd: () => h.cwd },
      reserved: {
        token: "t",
        uploadOwner: {},
        authority: { cwd: h.cwd, projectId: "project", assertCurrent() {}, release() {} },
      },
    } as never,
  );
  expect(reply).toMatchObject({ status: "accepted" });
  expect(settled).toEqual(["finalize"]);
  expect(h.sent[0].attachments).toMatchObject([{ kind: "file", name: "a.pdf", size: 4 }]);
});
