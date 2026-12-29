// Run against a locally served Expo web export. Use the workspace's browser test dependency.
import { guestResponse } from "./guest-pairing.mjs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const requireDesktop = createRequire(
  new URL("../../../packages/desktop/package.json", import.meta.url),
);
const { chromium } = requireDesktop("playwright");
const url = new URL(process.argv[2]);
assert.ok(
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
  "expected a local Expo export",
);
const width = process.env.MOBILE_COMPOSER_WIDTH === "320" ? 320 : 390;
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const context = await browser.newContext({
    viewport: { width, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const shot = (name) =>
    process.argv[3] &&
    page.screenshot({
      path: join(process.argv[3], width + "-demo-" + name + ".png"),
      animations: "disabled",
    });
  const unexpected = [];
  let demoStarted = false;
  page.on("pageerror", (error) => unexpected.push(error.message));
  page.on("websocket", (socket) => unexpected.push("WebSocket " + socket.url()));
  await page.route("**/*", (route) => {
    const request = route.request();
    if (!demoStarted && new URL(request.url()).origin === "https://codeshell.site")
      return guestResponse(route);
    if (
      new URL(request.url()).origin !== url.origin ||
      (demoStarted && ["fetch", "xhr"].includes(request.resourceType()))
    ) {
      unexpected.push(request.method() + " " + request.url());
      return route.abort();
    }
    return route.continue();
  });
  await page.addInitScript(() => {
    // Include an already-paired device's data without selecting it at startup.
    const prefix =
      "v2_" +
      location.origin.replace(/[^a-z0-9]/gi, (ch) => "_" + ch.charCodeAt(0).toString(16) + "_") +
      ".cs.";
    for (const key of ["deviceSecret", "deviceId", "lastSession", "sessionReadCheckpoints"])
      localStorage.setItem(prefix + key, "fixture-only");
    window.pairingWrites = [];
    for (const method of ["setItem", "removeItem", "clear"]) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (...args) {
        if (method === "clear" || /^(v2_|cs\.|app\.lastHost)/.test(args[0]))
          window.pairingWrites.push([method, args[0]]);
        return original.apply(this, args);
      };
    }
    window.cameraRequests = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      window.cameraRequests++;
      throw new Error("The offline workspace requested the camera");
    };
  });
  await page.goto(url.href);
  const demo = page.getByRole("button", { name: "体验本地演示" });
  await demo.waitFor();
  const languageSettings = page.getByRole("button", { name: /^(手机设置|界面语言)$/ });
  assert.equal(await languageSettings.count(), 0);
  await page.waitForFunction(() =>
    [...document.fonts].some(
      (font) => font.family.toLowerCase().includes("feather") && font.status === "loaded",
    ),
  );
  const before = await page.evaluate(() => JSON.stringify(localStorage));
  assert.equal(await page.getByRole("alert").count(), 0);
  await shot("entry");
  demoStarted = true;
  await context.setOffline(true);
  await demo.click();
  const text = (s) => page.getByText(s, { exact: true });
  const back = () => page.getByLabel("返回会话列表").click();
  const send = async (s) => {
    await page.getByLabel("消息输入框").fill(s);
    await page.getByLabel("发送", { exact: true }).click();
  };
  await text("本地演示 · 示例数据").waitFor();
  assert.equal(await languageSettings.count(), 0);
  await text("确认活动海报").click();
  await shot("approval");
  await page.getByLabel("允许", { exact: true }).click();
  await page.getByText("已批准示例海报。", { exact: false }).waitFor();
  assert.equal(await page.getByLabel("允许", { exact: true }).count(), 0);
  await back();
  await text("整理读书会手记").click();
  await send("继续整理手记");
  await page.getByText("示例手记还有一条待办", { exact: false }).waitFor();
  await shot("sent");
  await back();
  await text("新对话").click();
  await send("中止这次示例");
  await page.getByLabel("停止", { exact: true }).click();
  await text("本次演示任务已停止。").waitFor();
  await shot("stopped");
  await back();
  await text("中止这次示例").click();
  await text("本次演示任务已停止。").waitFor();
  // Wait past the simulated response deadline. A cancelled response must stay cancelled.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(await page.getByText("这条消息已加入本地示例会话。", { exact: false }).count(), 0);
  await page.getByRole("button", { name: "退出演示" }).click();
  await demo.click();
  await text("确认活动海报").waitFor();
  assert.equal(await text("中止这次示例").count(), 0);
  await shot("reset");
  await text("确认活动海报").click();
  await page.getByLabel("拒绝", { exact: true }).click();
  await text("已保留草稿，跳过本次保存。").waitFor();
  await page.getByRole("button", { name: "退出演示" }).click();
  await demo.waitFor();
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage)), before);
  assert.equal(await page.evaluate(() => window.cameraRequests), 0);
  assert.deepEqual(await page.evaluate(() => window.pairingWrites), []);
  assert.deepEqual(unexpected, []);
  const englishContext = await browser.newContext({
    viewport: { width, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const localized = await englishContext.newPage();
  const locale = await englishContext.newCDPSession(localized);
  await locale.send("Emulation.setLocaleOverride", { locale: "en_US" });
  await localized.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  const registrationFailure = localized.waitForEvent(
    "requestfailed",
    (request) => new URL(request.url()).pathname === "/api/v1/account/status",
  );
  await localized.goto(url.href);
  await localized.getByRole("button", { name: "Try the local demo" }).waitFor();
  assert.equal(await localized.getByLabel("Username", { exact: true }).count(), 1);
  assert.equal(await localized.getByLabel("Password", { exact: true }).count(), 1);
  assert.equal(await localized.getByRole("button", { name: "Sign in", exact: true }).count(), 1);
  // The native login screen still accepts existing accounts when registration is unavailable.
  await registrationFailure;
  await localized.getByText("Check registration options again", { exact: true }).waitFor();
  assert.equal(await localized.getByRole("button", { name: "Create a new account" }).count(), 0);
  // Wait for the actual backdrop. A white title against the loading placeholder
  // alone would not show whether it stays legible over the landscape.
  await localized.waitForFunction(() =>
    [...document.images].some(
      (img) => img.src.includes("/dusk.") && img.complete && img.naturalWidth > 0,
    ),
  );
  await localized.evaluate(() => document.fonts.ready);
  if (process.argv[3])
    await localized.screenshot({ path: join(process.argv[3], width + "-demo-english.png") });
  const brand = localized.getByText("CodeShell", { exact: true });
  const color = await brand.evaluate((node) => getComputedStyle(node).color);
  await localized.getByRole("button", { name: "Sign in", exact: true }).click();
  const validation = await localized.getByRole("alert").innerText();
  assert.deepEqual(
    { color, validation },
    {
      color: "rgb(255, 255, 255)",
      validation: "Enter your username and original password.",
    },
  );
  // Returning to the foreground should relabel the local validation message,
  // without resetting credentials, reloading the page or repeating login.
  await localized.getByLabel("Username", { exact: true }).fill("fixture-name");
  await locale.send("Emulation.setLocaleOverride", { locale: "zh_CN" });
  await localized.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await localized.getByRole("button", { name: "登录", exact: true }).waitFor();
  assert.equal(await localized.getByRole("alert").innerText(), "请输入账号用户名和原密码。");
  await locale.send("Emulation.setLocaleOverride", { locale: "en_US" });
  await localized.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(
    await localized.getByLabel("Username", { exact: true }).inputValue(),
    "fixture-name",
  );
  assert.equal(await localized.getByRole("alert").innerText(), validation);
  // The invitation and credentials are synthetic. No registration reaches a service.
  const requests = [];
  await localized.route("https://codeshell.site/**", (route) => {
    const req = route.request();
    if (req.method() !== "GET") {
      requests.push(req.method());
      return route.abort();
    }
    if (new URL(req.url()).pathname === "/api/v1/account/status")
      return route.fulfill({
        json: { registrationAllowed: true, invitationRequired: true, features: {} },
      });
    return guestResponse(route);
  });
  await localized.reload();
  const click = (name) => localized.getByRole("button", { name, exact: true }).click();
  await click("Create a new account");
  await localized.getByLabel("Username", { exact: true }).fill("a!");
  const password = localized.getByLabel("Password", { exact: true });
  await password.fill("demo");
  await click("Create account");
  const alert = localized.getByRole("alert");
  assert.match(await alert.innerText(), /^Use 3–64/);
  await localized.getByLabel("Username", { exact: true }).fill("demo-user");
  await click("Create account");
  assert.match(await alert.innerText(), /^Use at least 12/);
  await password.fill("synthetic-only");
  await localized.getByLabel("Invitation code", { exact: true }).fill("incomplete");
  await click("Create account");
  assert.match(await alert.innerText(), /full invitation code/);
  if (process.argv[3])
    await localized.screenshot({ path: join(process.argv[3], width + "-demo-registration.png") });
  await click("Sign in with an existing account");
  assert.equal(await password.inputValue(), "");
  assert.deepEqual(requests, []);
  await englishContext.setOffline(true);
  await localized.getByRole("button", { name: "Try the local demo" }).click();
  await localized.getByText("Local demo · Sample data", { exact: true }).waitFor();
  await localized.getByRole("button", { name: "Exit demo" }).click();
  await englishContext.setOffline(false);
  await localized.getByRole("button", { name: "Skip sign-in and pair by QR code" }).click();
  await localized.getByText("My computers", { exact: true }).waitFor();
  assert.equal(
    await localized.getByRole("button", { name: /^(Phone settings|App language)$/ }).count(),
    0,
  );
  // A preference saved in workbench settings still applies before pairing.
  await localized.evaluate(() => localStorage.setItem("app.uiLanguage", "zh"));
  await localized.reload();
  await localized.getByRole("button", { name: "跳过登录，扫码直连" }).click();
  await localized.getByText("我的电脑", { exact: true }).waitFor();
  await englishContext.close();
  console.log(
    "PASS: offline sessions, chat, stop, both approval decisions, reset and pairing isolation.",
  );
} finally {
  await browser.close();
}
