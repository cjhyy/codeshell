/* global window */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { choosePairingImage } from "../../../apps/mobile/scripts/guest-pairing.mjs";

const qr = createRequire(import.meta.url)("qrcode");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const route = "/api/v1/session-attachments/content";
const fileParams = (item, file) => ({ ...item.detail, attachmentId: file.attachmentId });
const controlText = "Control PDF " + "q".repeat(30_000 - "Control PDF ".length);
const fragmentedText = "Fragmented PDF " + "q".repeat(36_000 - "Fragmented PDF ".length);
export const attachmentPrompts = [
  "The first image attachment",
  "The second image attachment",
  "The PDF attachment",
  controlText,
  fragmentedText,
];
const preview = (text) => text.slice(0, 2048);

function emptyPdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += index + 1 + " 0 obj\n" + body + "\nendobj\n";
    return offset;
  });
  const start = pdf.length;
  pdf += "xref\n0 4\n0000000000 65535 f \n";
  for (const offset of offsets) pdf += String(offset).padStart(10, "0") + " 00000 n \n";
  pdf += "trailer\n<< /Root 1 0 R /Size 4 >>\nstartxref\n" + start + "\n%%EOF\n";
  return Buffer.from(pdf);
}

export async function verifySessionAttachments({
  page,
  newPhone,
  desk,
  phoneOrigin,
  cwd,
  auth,
  scope,
  title,
  readDesktop,
  verifyWrite,
  samples,
  crossSession,
  thumbnails = false,
  beforeRevoke,
}) {
  const files = samples ?? [
    {
      prompt: attachmentPrompts[0],
      name: "same.png",
      mimeType: "image/png",
      buffer: await qr.toBuffer("red fixture", { width: 128, color: { dark: "#c1121f" } }),
    },
    {
      prompt: attachmentPrompts[1],
      name: "same.png",
      mimeType: "image/png",
      buffer: await qr.toBuffer("blue fixture", { width: 128, color: { dark: "#003049" } }),
    },
    {
      prompt: attachmentPrompts[2],
      name: "sample.pdf",
      mimeType: "application/pdf",
      buffer: emptyPdf(),
    },
    {
      prompt: controlText,
      name: "control.pdf",
      mimeType: "application/pdf",
      buffer: emptyPdf(),
    },
    {
      prompt: fragmentedText,
      name: "fragmented.pdf",
      mimeType: "application/pdf",
      buffer: emptyPdf(),
    },
  ];
  const send = async ({ prompt, ...file }) => {
    await page.getByPlaceholder("给 CodeShell 发消息", { exact: true }).fill(prompt);
    await page.getByRole("button", { name: "添加附件", exact: true }).click();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "选择文件", exact: true }).click();
    await (await chooser).setFiles(file);
    await page.getByRole("button", { name: "移除 " + file.name, exact: true }).waitFor();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText(preview(prompt), { exact: true }).waitFor();
    // Wait for the actual normal run to settle before the next send.
    await page.getByRole("button", { name: "添加附件", exact: true }).waitFor();
    await page.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
  };
  for (const file of files) await send(file);
  console.log("STEP", "verify phone-composer inputs and stored attachment Items");
  let output;
  for (let attempt = 0; attempt < 40; attempt++) {
    output = await readDesktop();
    if (files.every(({ prompt }) => output.items.some((item) => item.preview === preview(prompt))))
      break;
    await delay(250);
  }
  const entries = await Promise.all(
    files.map(async (file) => {
      const item = output.items.find((item) => item.preview === preview(file.prompt));
      assert.equal(
        item?.kind,
        "session_user_message",
        `Missing Item for ${file.prompt} in ${JSON.stringify(output.items.map(({ kind, preview }) => [kind, preview]))}`,
      );
      assert.equal(item.attachments?.length, 1);
      const [attachment] = item.attachments;
      assert.equal(attachment.name, file.name);
      assert.equal(attachment.mime, file.mimeType);
      assert.equal(attachment.size, file.buffer.byteLength);
      const write = await verifyWrite(file.prompt, item, digest(file.buffer));
      return { ...file, ref: fileParams(item, attachment), write };
    }),
  );
  assert.equal(new Set(entries.map(({ ref }) => ref.itemId)).size, files.length);
  assert.equal(new Set(entries.map(({ ref }) => ref.attachmentId)).size, files.length);

  const select = async (phone) => {
    await phone.getByRole("button", { name: "V2 offline work", exact: true }).click();
    await phone.getByText(title, { exact: true }).first().click();
    await phone.getByText(preview(files.at(-1).prompt), { exact: true }).waitFor();
  };
  const open = async (phone, { prompt, name, mimeType, buffer, ref }) => {
    const image = mimeType === "image/png";
    const label = image ? "查看图片 " + name : "打开附件 · " + name;
    const row = phone
      .getByText(preview(prompt), { exact: true })
      .locator(`xpath=ancestor::div[.//*[@aria-label='${label}']][1]`);
    if (image && thumbnails) {
      await row.getByRole("button", { name: label, exact: true }).scrollIntoViewIfNeeded();
      await row.getByRole("img", { name, exact: true }).waitFor();
    }
    const [response, download] = await Promise.all([
      phone.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === route &&
          !url.searchParams.has("variant") &&
          url.searchParams.get("attachmentId") === ref.attachmentId
        );
      }),
      image ? undefined : phone.waitForEvent("download"),
      row.getByRole("button", { name: label, exact: true }).click(),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(response.headers()["cache-control"], "no-store");
    assert.deepEqual(Object.fromEntries(new URL(response.url()).searchParams), ref);
    assert.equal(digest(await response.body()), digest(buffer));
    if (image) {
      const modal = phone.getByRole("img", { name, exact: true }).last();
      await modal.waitFor();
      let rendered;
      for (let attempt = 0; attempt < 30; attempt++) {
        const src = await modal.getAttribute("src");
        rendered = src?.startsWith("data:")
          ? digest(Buffer.from(src.split(",")[1], "base64"))
          : undefined;
        if (rendered === digest(buffer)) break;
        await delay(100);
      }
      assert.equal(
        rendered,
        digest(buffer),
        "the full-screen image shows the verified original pixels",
      );
      await phone.getByRole("button", { name: "关闭图片", exact: true }).click();
    } else {
      const saved = download;
      assert.equal(saved.suggestedFilename(), name);
      assert.equal(digest(await readFile(await saved.path())), digest(buffer));
      await saved.delete();
    }
  };
  for (const item of entries) await open(page, item);
  await page.getByRole("tab", { name: "会话", exact: true }).click();
  await page.getByText(preview(files.at(-1).prompt), { exact: true }).waitFor({ state: "hidden" });
  await select(page);
  for (const item of entries) await open(page, item);
  console.log("STEP", "first phone reopened every attachment from history");

  const second = await newPhone();
  const auth2 = new Promise((resolve) =>
    second.on("websocket", (socket) => {
      socket.on("framereceived", ({ payload }) => {
        try {
          const event = JSON.parse(String(payload));
          if (event.type === "auth.ok") resolve(event);
        } catch {}
      });
    }),
  );
  await second.goto(phoneOrigin);
  await second.getByRole("button", { name: "跳过登录，扫码直连" }).click();
  const pairing = await desk.evaluate(() => window.codeshell.mobileRemote.pairingUrl());
  await choosePairingImage(second, pairing.pairingUrl);
  await select(second);
  const other = await auth2;
  assert.notEqual(other.device.id, auth.device.id);
  for (const item of entries) await open(second, item);

  const get = async (phone, ref) => {
    const cookies = phone ? await phone.context().cookies(phoneOrigin) : [];
    return fetch(phoneOrigin + route + "?" + new URLSearchParams(ref), {
      headers: { cookie: cookies.map(({ name, value }) => name + "=" + value).join("; ") },
    });
  };
  for (const entry of entries) {
    const response = await get(second, entry.ref);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), entry.mimeType);
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(entry.buffer));
  }
  const a = entries[0].ref;
  const b = entries[1].ref;
  const variants = thumbnails ? [{}, { variant: "thumbnail" }] : [{}];
  const thumbnailDigests = [];
  if (thumbnails) {
    for (const { ref, buffer } of entries) {
      const response = await get(second, { ...ref, variant: "thumbnail" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("content-type"), "image/png");
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.ok(bytes.readUInt32BE(16) <= 160 && bytes.readUInt32BE(20) <= 160);
      assert.notEqual(digest(bytes), digest(buffer));
      thumbnailDigests.push(digest(bytes));
      assert.equal(
        digest(
          Buffer.from(await (await get(page, { ...ref, variant: "thumbnail" })).arrayBuffer()),
        ),
        digest(bytes),
      );
    }
    assert.equal(new Set(thumbnailDigests).size, entries.length);
  }
  for (const variant of variants) {
    assert.equal((await get(undefined, { ...a, ...variant })).status, 401);
    assert.equal(
      (await get(second, { ...a, ...variant, attachmentId: b.attachmentId })).status,
      410,
    );
    assert.equal((await get(second, { ...a, ...variant, itemId: b.itemId })).status, 410);
    assert.equal((await get(second, { ...a, ...variant, after: b.after })).status, 410);
    if (crossSession)
      assert.equal((await get(second, { ...a, ...variant, sessionId: crossSession })).status, 410);
    assert.equal(
      (await get(second, { ...a, ...variant, sessionId: scope.sessionId + "-other" })).status,
      403,
    );
    assert.equal(
      (await get(second, { ...a, ...variant, projectId: scope.projectId + "-other" })).status,
      403,
    );
  }
  await beforeRevoke?.(entries, (ref) => get(second, ref));
  await desk.evaluate((id) => window.codeshell.mobileRemote.revokeDevice(id), auth.device.id);
  for (const entry of entries) {
    assert.equal((await get(page, entry.ref)).status, 401);
    if (thumbnails)
      assert.equal((await get(page, { ...entry.ref, variant: "thumbnail" })).status, 401);
    const response = await get(second, entry.ref);
    assert.equal(response.status, 200);
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(entry.buffer));
  }
  await desk.evaluate((path) => window.codeshell.setTrust(path, "untrusted"), cwd);
  for (const entry of entries)
    for (const variant of variants)
      assert.equal((await get(second, { ...entry.ref, ...variant })).status, 403);
  await second
    .getByText("工作会话授权已结束，请核对电脑、设备与项目授权。", { exact: true })
    .waitFor();
  await second.close();
  return {
    pairedDevices: 2,
    ...(thumbnails ? { thumbnailDigests } : {}),
    checks: [
      "phone composer",
      "Item identity",
      "reopen",
      "second phone",
      "direct HTTP",
      "device and project revocation",
    ],
    files: entries.map(({ ref, name, buffer, write }) => ({
      itemId: ref.itemId,
      attachmentId: ref.attachmentId,
      name,
      sha256: digest(buffer),
      write,
    })),
  };
}
