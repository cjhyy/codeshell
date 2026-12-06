/* Actual source upload, native inspection/render and authenticated browser delivery. */
/* global document, window, HTMLMediaElement */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

function audioFixture() {
  const rate = 22050,
    samples = rate;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++)
    bytes.writeInt16LE(Math.round(8192 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return bytes;
}

/** Exercise the installed source-monitor UI and observe its actual media element. */
export async function verifyCloudSourcePlayback({
  frame,
  assetId,
  kind,
  until,
  setStep = () => {},
  step = "video-source-playback",
}) {
  await frame.evaluate(() => {
    const original = HTMLMediaElement.prototype.play;
    window.__cloudSourcePlayback = { original, media: undefined };
    HTMLMediaElement.prototype.play = function (...args) {
      window.__cloudSourcePlayback.media = this;
      return original.apply(this, args);
    };
  });
  try {
    setStep(`${step}-select`);
    await frame.locator('#studio .rail [data-tab="media"]').click();
    const asset = `[data-preview-asset="${assetId}"]`;
    await frame.locator(`${asset} .asset-thumbnail`).click();
    await frame.locator(`${asset}.is-previewing`).waitFor({ state: "visible" });
    setStep(`${step}-activate`);
    await frame.locator('.transport [data-action="play"]').click();
    setStep(`${step}-observe`);
    await until(() =>
      frame.evaluate((kind) => {
        const media = window.__cloudSourcePlayback.media;
        return (
          !!media &&
          media.tagName.toLowerCase() === kind &&
          media.readyState >= 2 &&
          media.currentTime > 0.1 &&
          Number.isFinite(media.duration) &&
          media.duration > 0 &&
          new URL(media.currentSrc).pathname.includes("/_codeshell_resources/") &&
          !media.error &&
          (kind !== "video" || (media.videoWidth > 0 && media.videoHeight > 0))
        );
      }, kind),
    );
    if (kind === "video") {
      assert.ok(
        await frame.locator("#preview").evaluate((canvas) => {
          const pixels = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
          return pixels.data.length > 0 && canvas.toDataURL("image/png").length > 100;
        }),
        "The source monitor canvas must remain readable in the opaque iframe",
      );
    }
    console.log(
      `PASS: installed cloud source monitor decodes and plays actual ${kind} through its scoped grant`,
    );
  } finally {
    await frame.evaluate(() => {
      const state = window.__cloudSourcePlayback;
      if (state) {
        state.media?.pause();
        HTMLMediaElement.prototype.play = state.original;
        delete window.__cloudSourcePlayback;
      }
    });
    await frame.locator('#studio .rail [data-tab="media"]').click();
  }
}

export async function reopenCloudVideoPanel(page) {
  await page.getByRole("button", { name: "返回面板", exact: true }).click();
  await page
    .locator(".panels-card")
    .filter({ has: page.locator("small", { hasText: /^video-studio$/ }) })
    .getByRole("button", { name: "打开面板", exact: true })
    .click();
  const iframe = page.locator("iframe.panel-host-frame");
  await iframe.waitFor();
  const frame = await (await iframe.elementHandle()).contentFrame();
  await frame.locator("#editor-workspace").waitFor({ timeout: 150000 });
  return {
    frame,
    call: (method, params = {}) =>
      frame.evaluate(({ method, params }) => window.codeshellPanel.call(method, params), {
        method,
        params,
      }),
  };
}

export async function openCloudVideoResult({ page, frame, rendered, setStep }) {
  const result = rendered.result?.result ?? rendered.result;
  const assetId = result.video.id;
  assert.match(assetId, /^asset-[a-f0-9]{64}$/);
  const preview = page.locator('section.panel-host-preview[aria-label="文件预览"]').filter({
    has: page.locator(`video[src$="/resources/${assetId}"],video[src*="/resources/${assetId}?"]`),
  });
  const openResult = async (prefix) => {
    if (await preview.isVisible()) return;
    setStep(`${prefix}-activate`);
    const button = frame
      .locator(`[data-job-id="${rendered.id}"]`)
      .getByRole("button", { name: "预览与保存", exact: true });
    let finished = false;
    let activationError;
    // The iframe click can time out after its handler opens the parent route.
    // Treat the exact video appearing as the proof on either binding, without
    // first waiting for the child-frame action to finish.
    void button.click({ timeout: 30_000, noWaitAfter: true }).then(
      () => {
        if (!finished) setStep(`${prefix}-visible`);
      },
      (error) => {
        activationError = error;
      },
    );
    try {
      await preview.waitFor({ state: "visible", timeout: 30_000 });
    } catch (error) {
      if (!(await preview.isVisible())) throw activationError ?? error;
    } finally {
      finished = true;
    }
  };
  try {
    await openResult("video-media-preview");
  } catch (error) {
    if (error?.name !== "TimeoutError") throw error;
    setStep("video-media-preview-reopen");
    const reopened = await reopenCloudVideoPanel(page);
    frame = reopened.frame;
    setStep("video-media-preview-recover-job");
    const recovered = await reopened.call("tasks.get", { id: rendered.id });
    assert.equal(recovered.id, rendered.id);
    assert.equal(recovered.status, "succeeded");
    assert.deepEqual(recovered.result, rendered.result);
    await frame.locator(".editor-export-jobs-trigger").click({ timeout: 30_000 });
    await openResult("video-media-preview-recovered");
    console.log("PASS: reopened the same verified cloud Video render using a fresh Panel binding");
  }
  return { frame, preview };
}

export async function verifyCloudVideoMedia({ page, frame, call, readDocument, until, setStep }) {
  const original = audioFixture();
  await frame.locator("[data-editor-media-input]").setInputFiles({
    name: "cloud-source.wav",
    mimeType: "audio/wav",
    buffer: original,
  });
  const asset = await until(async () => {
    const errors = await frame.locator(".editor-import-status li").allTextContents();
    const pending = await frame
      .locator('.editor-import-status:visible [role="status"]')
      .allTextContents();
    errors.push(...pending.filter((message) => message.startsWith("素材尚未加入工程：")));
    if (errors.length) throw new Error(errors.join("\n"));
    const value = await readDocument();
    return value.document.assets.find((item) => item.name === "cloud-source.wav");
  });
  assert.equal(asset.kind, "audio");
  assert.equal(asset.fingerprint, createHash("sha256").update(original).digest("hex"));
  assert.match(asset.resourceId, /^asset-[a-f0-9]{64}$/);
  const chunks = [];
  for (let offset = 0; offset < original.length; ) {
    const part = await call("resources.read", { assetId: asset.resourceId, offset, length: 32768 });
    const bytes = Buffer.from(part.dataBase64, "base64");
    assert.equal(part.offset, offset);
    assert.equal(part.totalBytes, original.length);
    assert.ok(bytes.length > 0);
    chunks.push(bytes);
    offset += bytes.length;
  }
  assert.deepEqual(Buffer.concat(chunks), original);
  console.log(
    "PASS: cloud Video imports actual WAV bytes and persists native-inspected source metadata",
  );
  await verifyCloudSourcePlayback({
    frame,
    assetId: asset.id,
    kind: "audio",
    until,
    setStep,
    step: "video-media-audio-playback",
  });
  setStep("video-media-render");
  await frame.locator(`[data-add-asset="${asset.id}"]`).click();
  await frame.locator('[data-action="export"]').first().click();
  const dialog = frame.locator("#editor-workspace .ew-dialog[open]");
  await dialog.locator('input[name="width"]').fill("320");
  await dialog.locator('input[name="height"]').fill("180");
  assert.deepEqual(
    await dialog
      .locator("form")
      .evaluate((form) =>
        [...form.elements]
          .filter((item) => item.willValidate && !item.validity.valid)
          .map((item) => ({ name: item.name, message: item.validationMessage })),
      ),
    [],
  );
  const oldIds = new Set((await call("tasks.list")).map((job) => job.id));
  await dialog.getByRole("button", { name: "开始导出", exact: true }).click();
  // The installed Panel already polls its jobs. Keep this independent observer
  // below the remaining Host budget and stop re-reading completed preparation.
  let renderId;
  const rendered = await until(async () => {
    const error = await frame.evaluate(() => document.querySelector(".ew-form-error")?.textContent);
    if (error) throw new Error(`Cloud export submission: ${error}`);
    const jobs = renderId
      ? [{ id: renderId, entry: { name: "editor-runtime" } }]
      : await call("tasks.list");
    for (const item of jobs) {
      if (oldIds.has(item.id) || item.entry?.name !== "editor-runtime") continue;
      const job = await call("tasks.get", { id: item.id });
      if (["failed", "cancelled", "interrupted"].includes(job.status))
        throw new Error(`Cloud export ${job.input?.request?.action}: ${JSON.stringify(job.error)}`);
      if (job.input?.request?.action === "render") {
        renderId = job.id;
        if (job.status === "succeeded") return job;
      } else if (job.status === "succeeded") oldIds.add(job.id);
    }
    return false;
  }, 5000);
  const result = rendered.result?.result ?? rendered.result;
  assert.equal(result.verified, true);
  assert.match(result.video.id, /^asset-[a-f0-9]{64}$/);
  const opened = await openCloudVideoResult({ page, frame, rendered, setStep });
  const { preview } = opened;
  frame = opened.frame;
  setStep("video-media-delivery");
  await until(() =>
    preview
      .locator("video")
      .evaluate(
        (video) => video.readyState >= 1 && video.videoWidth === 320 && video.videoHeight === 180,
      ),
  );
  setStep("video-media-save");
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 30_000 }),
    preview
      .locator("a[download]")
      .filter({ hasText: /^保存到此设备$/ })
      .click({ timeout: 30_000 }),
  ]);
  const saved = await readFile(await download.path());
  assert.equal(`asset-${createHash("sha256").update(saved).digest("hex")}`, result.video.id);
  console.log(
    "PASS: cloud Video renders actual MP4, decodes the preview and saves exact verified output bytes",
  );
  setStep("video-media-import-render");
  // Re-import the actual output, then play it in the editor (not the outer workbench viewer).
  await page.getByRole("button", { name: "关闭预览", exact: true }).click();
  await frame.locator("[data-editor-media-input]").setInputFiles({
    name: "cloud-rendered-source.mp4",
    mimeType: "video/mp4",
    buffer: saved,
  });
  const imported = await until(async () => {
    const errors = await frame.locator(".editor-import-status li").allTextContents();
    if (errors.length) throw new Error(errors.join("\n"));
    return (await readDocument()).document.assets.find(
      (item) => item.name === "cloud-rendered-source.mp4",
    );
  });
  assert.equal(imported.resourceId, result.video.id);
  await verifyCloudSourcePlayback({ frame, assetId: imported.id, kind: "video", until });
  return {
    source: asset.resourceId,
    sourceAsset: asset.id,
    videoAsset: imported.id,
    jobId: rendered.id,
    taskInput: rendered.input,
    taskResult: rendered.result,
    video: result.video.id,
  };
}
