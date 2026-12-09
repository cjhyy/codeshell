// Run against a locally served Expo web export. Use the workspace's browser test dependency.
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
const browser = await chromium.launch({ executablePath: process.env.CODESHELL_TEST_CHROMIUM });
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const unexpected = [];
  let demoStarted = false;
  page.on("pageerror", (error) => unexpected.push(error.message));
  page.on("websocket", (socket) => unexpected.push("WebSocket " + socket.url()));
  await page.route("**/*", (route) => {
    const request = route.request();
    if (new URL(request.url()).origin === "https://codeshell.site")
      return route.fulfill({
        json: { authenticated: false, cloudTarget: null, registrationAllowed: false },
      });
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
    localStorage.setItem("fixture.cs.deviceSecret", "fixture-only");
    window.cameraRequests = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      window.cameraRequests++;
      throw new Error("The offline workspace requested the camera");
    };
  });
  await page.goto(url.href);
  const demo = page.getByRole("button", { name: "体验本地演示" });
  await demo.waitFor();
  const before = await page.evaluate(() => JSON.stringify(localStorage));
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
  await text("确认活动海报").click();
  await page.getByLabel("允许", { exact: true }).click();
  await page.getByText("已批准示例海报。", { exact: false }).waitFor();
  assert.equal(await page.getByLabel("允许", { exact: true }).count(), 0);
  await back();
  await text("整理读书会手记").click();
  await send("继续整理手记");
  await page.getByText("示例手记还有一条待办", { exact: false }).waitFor();
  await back();
  await text("新对话").click();
  await send("中止这次示例");
  await page.getByLabel("停止", { exact: true }).click();
  await text("本次演示任务已停止。").waitFor();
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
  await text("确认活动海报").click();
  await page.getByLabel("拒绝", { exact: true }).click();
  await text("已保留草稿，跳过本次保存。").waitFor();
  await page.getByRole("button", { name: "退出演示" }).click();
  await demo.waitFor();
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage)), before);
  assert.equal(await page.evaluate(() => window.cameraRequests), 0);
  assert.deepEqual(unexpected, []);
  const englishContext = await browser.newContext({ locale: "en-US" });
  const localized = await englishContext.newPage();
  await localized.route("**/*", (route) =>
    new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort(),
  );
  await localized.goto(url.href);
  await localized.getByRole("button", { name: "Skip sign-in and pair by QR code" }).click();
  await localized.getByText("My computers", { exact: true }).waitFor();
  await localized.getByRole("button", { name: "Phone settings" }).click();
  await localized.getByRole("button", { name: "App language" }).click();
  await localized.getByRole("radio", { name: "中文" }).click();
  await localized.getByRole("button", { name: "关闭", exact: true }).click();
  await localized.getByText("我的电脑", { exact: true }).waitFor();
  await localized.reload();
  await localized.getByRole("button", { name: "跳过登录，扫码直连" }).click();
  await localized.getByText("我的电脑", { exact: true }).waitFor();
  await localized.getByRole("button", { name: "手机设置" }).click();
  await localized.getByRole("button", { name: "界面语言" }).click();
  await localized.getByRole("radio", { name: "跟随系统" }).click();
  await localized.getByRole("button", { name: "Close", exact: true }).click();
  await localized.getByText("My computers", { exact: true }).waitFor();
  await englishContext.close();
  console.log(
    "PASS: offline sessions, chat, stop, both approval decisions, reset and pairing isolation.",
  );
} finally {
  await browser.close();
}
