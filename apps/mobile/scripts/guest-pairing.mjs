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

export async function pairAsGuest(page, url) {
  await page.route("https://codeshell.site/**", (route) =>
    route.fulfill({
      json: { authenticated: false, cloudTarget: null, registrationAllowed: true },
    }),
  );
  await page.goto(url.href);
  await page.getByRole("button", { name: "跳过登录，扫码直连" }).click();
  assert.equal(await page.getByText("粘贴配对链接", { exact: true }).count(), 0);
  await choosePairingImage(page, url.origin + "/mobile?pairing=" + "A".repeat(43));
}
