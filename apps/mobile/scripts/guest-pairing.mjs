import assert from "node:assert/strict";
import { createRequire } from "node:module";
const requireDesktop = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
);
const qr = requireDesktop("qrcode");

export async function choosePairingImage(page, value) {
  assert.equal(await page.getByRole("button", { name: "导入二维码图片" }).count(), 0);
  assert.equal(await page.getByText("从相册选取", { exact: true }).count(), 0);
  assert.equal(await page.getByText("从文件选取", { exact: true }).count(), 0);
  // Exercise only the picture importer, without asking for device access.
  await page.evaluate(() => {
    if (globalThis.navigator.mediaDevices)
      globalThis.navigator.mediaDevices.getUserMedia = async () => {
        throw new globalThis.DOMException("Fixture camera unavailable", "NotAllowedError");
      };
  });
  await page.getByRole("button", { name: /^扫码配对/ }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入二维码图片", exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: "pair.png",
    mimeType: "image/png",
    buffer: await qr.toBuffer(value, { width: 400 }),
  });
}

export function guestResponse(route) {
  const path = new URL(route.request().url()).pathname;
  if (path === "/api/v1/account/status")
    return route.fulfill({ json: { registrationAllowed: true, features: {} } });
  if (path === "/api/v1/account/web/session")
    return route.fulfill({
      json: { authenticated: false, refreshRequired: false, cloudTarget: null },
    });
  return route.abort();
}

export async function pairAsGuest(page, url) {
  await page.route("https://codeshell.site/**", guestResponse);
  await page.goto(url.href);
  await page.getByRole("button", { name: "跳过登录，扫码直连" }).click();
  assert.equal(await page.getByText("粘贴配对链接", { exact: true }).count(), 0);
  await choosePairingImage(page, url.origin + "/mobile?pairing=" + "A".repeat(43));
}
