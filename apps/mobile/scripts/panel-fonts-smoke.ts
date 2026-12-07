// Run with Bun. CODESHELL_TEST_CHROMIUM can point to an installed Chromium.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { iosWebFonts } from "../src/ios-web-fonts";

const { chromium } = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
)("playwright");
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const page = await browser.newPage();
  await page.route("**/*", (route) => {
    switch (new URL(route.request().url()).pathname) {
      case "/":
        return route.fulfill({
          contentType: "text/html",
          body: '<iframe sandbox="allow-scripts" src="/panel"></iframe>',
        });
      case "/panel":
        return route.fulfill({
          contentType: "text/html",
          body: '<link rel="stylesheet" href="/panel.css"><button>电脑</button><code>云端</code><i>icon</i>',
        });
      case "/panel.css":
        return route.fulfill({
          contentType: "text/css",
          body: ":root{font-family:Inter,ui-sans-serif,system-ui}button{font:inherit}code{font-family:ui-monospace}i,.custom{font-family:PanelIcons}",
        });
      default:
        return route.abort();
    }
  });
  // Model the faulty glyph pair in the startup probe while using the real
  // browser for frame isolation, external CSS, inheritance and style changes.
  await page.addInitScript({
    content: `
    const originalFill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (value, ...args) {
      return originalFill.call(this, this.font.includes("PingFang") ? value === "电" ? "A" : "B" : "?", ...args);
    };
    ${iosWebFonts}
  `,
  });
  await page.goto("http://panel.test/");
  const frame = page.frames().find((item) => item.url().endsWith("/panel"));
  assert.ok(frame);
  assert.equal(
    await frame.evaluate(() => {
      try {
        void document.styleSheets[0].cssRules;
        return false;
      } catch {
        return true;
      }
    }),
    true,
  );
  await frame.waitForFunction(() =>
    getComputedStyle(document.querySelector("button")!).fontFamily.includes("PingFang SC"),
  );
  assert.match(
    await frame.locator("code").evaluate((el) => getComputedStyle(el).fontFamily),
    /Menlo/,
  );
  assert.equal(
    await frame.locator("i").evaluate((el) => getComputedStyle(el).fontFamily),
    "PanelIcons",
  );
  await frame.evaluate(() => {
    document.body.appendChild(document.createElement("code")).id = "later";
  });
  await frame.waitForFunction(() =>
    getComputedStyle(document.getElementById("later")!).fontFamily.includes("Menlo"),
  );
  await frame.locator("#later").evaluate((el) => el.classList.add("custom"));
  await frame.waitForFunction(
    () => getComputedStyle(document.getElementById("later")!).fontFamily === "PanelIcons",
  );
  console.log("PASS: opaque panel CSS, inherited Han text, dynamic code and custom fonts.");
} finally {
  await browser.close();
}
