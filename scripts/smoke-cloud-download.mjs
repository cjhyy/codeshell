/* Actual installed Download in a Docker project, through the production Web workbench. */
/* global window, document */
import assert from "node:assert/strict";
import { assertDockerBrowserGuard } from "./docker-candidate-browser-guard.mjs";
import { startDetachedCandidateNode } from "./docker-candidate-fixture-child.mjs";
import { mkdir, readdir, readFile, writeFile, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { panelLifecycleFailure } from "./smoke-project-diagnostics.mjs";
const { chromium } = createRequire(new URL("../packages/desktop/package.json", import.meta.url))(
  "playwright",
);

// Fixed fixture entry bytes are exported for the controller's immutable entryHashes.
const fixtureUrl = "http://127.0.0.1:18793/first.mp4";
const fixtureStarted = "/workspace/fixture/requested";
const fixtureReleased = "/workspace/fixture/release";
export const downloadFixtureServerSource = `
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const bytes = readFileSync("/workspace/fixture/source.mp4");
createServer((req, res) => {
  if (!["/first.mp4", "/second.mp4"].includes(req.url)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "video/mp4", "content-length": bytes.length });
  if (req.method === "HEAD") return res.end();
  res.flushHeaders();
  if (req.url === "/second.mp4") {
    const timer = setTimeout(() => res.end(bytes), 5000);
    res.on("close", () => clearTimeout(timer));
    return;
  }
  writeFileSync(${JSON.stringify(fixtureStarted)}, "requested");
  const end = Date.now() + 75000;
  const timer = setInterval(() => {
    if (existsSync(${JSON.stringify(fixtureReleased)})) res.end(bytes);
    else if (Date.now() >= end) res.destroy();
  }, 50);
  res.on("close", () => clearInterval(timer));
}).listen(18793, "127.0.0.1", () => writeFileSync("/workspace/fixture/ready", "ready"));`;

// The public-link form submits to the reviewed Panel service rather than tasks.start.
// Read only the corresponding synthetic receipt from the isolated project container.
export const downloadFixtureReceiptSource = [
  'const {readdirSync, readFileSync} = require("node:fs");',
  'const directory = "/workspace/.mimi-download-cli/jobs";',
  "const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;",
  "let records; try { records = readdirSync(directory, {withFileTypes: true}); }",
  'catch (error) { if (error.code !== "ENOENT") throw error; records = []; }',
  "const matches = [];",
  "for (const entry of records) {",
  "if (!entry.isDirectory() || !uuid.test(entry.name)) continue;",
  'let job; try { job = JSON.parse(readFileSync(`${directory}/${entry.name}/task.json`, "utf8")); }',
  'catch (error) { if (error.code === "ENOENT") continue; throw error; }',
  `if (job.id !== entry.name || job.source !== "panel" || job.url !== ${JSON.stringify(fixtureUrl)}) continue;`,
  "matches.push({id: job.id, status: job.status, attempt: job.attempt,",
  "files: job.files.map(({path, sha256}) => ({path, sha256}))});",
  "}",
  "process.stdout.write(JSON.stringify(matches));",
].join(" ");

/** The candidate driver accepts one-line Node arguments and binary fixture stdin. */
export function downloadFixtureInstaller(sha256) {
  assert.match(sha256, /^[a-f0-9]{64}$/);
  const source = [
    'const fs = require("node:fs"), crypto = require("node:crypto");',
    'const parts = []; process.stdin.on("data", part => parts.push(part));',
    'process.stdin.on("end", () => {',
    "const bytes = Buffer.concat(parts);",
    'if (crypto.createHash("sha256").update(bytes).digest("hex") !== process.argv[1])',
    'throw new Error("Downloader hash mismatch");',
    'fs.mkdirSync("/data/panel-bin", { recursive: true });',
    'fs.writeFileSync("/data/panel-bin/yt-dlp", bytes, { flag: "wx", mode: 0o755 });',
    "});",
  ].join(" ");
  return ["node", "-e", source, sha256];
}

async function until(read, message, timeout = 90000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 300));
  }
  throw new Error(message);
}

export async function verifyCloudDownload({
  browserGuard,
  docker,
  json,
  request,
  serverUrl,
  projectId,
  otherProjectId,
  container,
  packagePath,
  scratch,
  password,
  evidenceDir,
  containerCore = "/opt/codeshell/packages/core/dist/index.js",
  alreadyInstalled = false,
  fixturePath,
}) {
  assertDockerBrowserGuard(browserGuard);
  await mkdir(evidenceDir, { recursive: true });
  const files = [];
  async function collect(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) await collect(join(directory, entry.name), relative + "/");
      else {
        assert.ok(entry.isFile(), "Fixture package must not contain symlinks");
        files.push([relative, await readFile(join(directory, entry.name), "base64")]);
      }
    }
  }
  if (!alreadyInstalled) await collect(resolve(packagePath));
  if (fixturePath) {
    const metadata = JSON.parse(await readFile(join(fixturePath, "fixture.json"), "utf8"));
    const executable = join(fixturePath, "yt-dlp");
    const info = await lstat(executable);
    assert.ok(info.isFile() && info.size > 0 && info.size < 20 * 1024 * 1024);
    const bytes = await readFile(executable);
    assert.match(metadata.version, /^20\d{2}\.\d{2}\.\d{2}$/);
    assert.match(metadata.sha256, /^[a-f0-9]{64}$/);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), metadata.sha256);
    // Write as the existing non-root container user; do not depend on Docker's
    // archive API across tmpfs mounts or change the production runtime image.
    try {
      await docker(["exec", "-i", container, ...downloadFixtureInstaller(metadata.sha256)], {
        input: bytes,
      });
      const version = (
        await docker(["exec", container, "/data/panel-bin/yt-dlp", "--ignore-config", "--version"])
      ).trim();
      assert.equal(version, metadata.version);
    } catch (error) {
      throw panelLifecycleFailure(error, "video-download", "download-provider-install");
    }
    await writeFile(
      join(evidenceDir, "cloud-download-provider.json"),
      JSON.stringify(metadata, null, 2),
    );
  }
  await docker(["exec", "-i", container, "node", "--input-type=module"], {
    input: `
    import { mkdirSync, writeFileSync, openSync } from "node:fs";
    import { execFile } from "node:child_process";
    import { promisify } from "node:util";
    const exec = promisify(execFile);
    const { previewLocalPanelApp, installReviewedLocalPanelApp } = await import(${JSON.stringify(containerCore)});
    const source = { kind: "dir", path: "/tmp/cloud-download-panel" };
    const { dirname, join } = await import("node:path");
    for (const [relative, bytes] of ${JSON.stringify(files)}) {
      const file = join(source.path, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(bytes, "base64"));
    }
    if (!${JSON.stringify(alreadyInstalled)}) {
      const review = await previewLocalPanelApp(source);
      await installReviewedLocalPanelApp(source, review.reviewToken, new Date().toISOString());
    }
    mkdirSync("/workspace/fixture", { recursive: true });
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=128x72:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", "/workspace/fixture/source.mp4"]);
    const sourceCode = ${JSON.stringify(downloadFixtureServerSource)};
    writeFileSync("/workspace/fixture/server.mjs", sourceCode);
    const output = openSync("/workspace/fixture/server.log", "a");
    await (${startDetachedCandidateNode.toString()})("/workspace/fixture/server.mjs", output);
    console.log("installed");
  `,
  });
  await until(
    async () =>
      (await docker([
        "exec",
        container,
        "node",
        "-e",
        'process.stdout.write(String(require("node:fs").existsSync("/workspace/fixture/ready")))',
      ])) === "true",
    "Cloud media fixture did not start",
  );
  const panel = (await json(`/p/${projectId}/api/v1/panels`)).panels.find(
    (item) => item.id === "video-download",
  );
  assert.ok(panel);
  if (!alreadyInstalled)
    await json(`/p/${projectId}/api/v1/panels/video-download/binding`, {
      method: "PATCH",
      body: { bound: true, expectedRevision: panel.revision },
    });
  const original = Buffer.from(
    await (
      await request(`/p/${projectId}/api/v1/files/content?path=fixture/source.mp4`)
    ).arrayBuffer(),
  );
  assert.ok(original.length > 500);

  async function findFixtureJob(id) {
    const matches = JSON.parse(
      await docker(["exec", container, "node", "-e", downloadFixtureReceiptSource]),
    );
    assert.ok(matches.length <= 1, "A single browser click must create at most one download job");
    const job = matches[0];
    if (id && job) assert.equal(job.id, id);
    if (job && ["failed", "cancelled", "interrupted"].includes(job.status))
      throw new Error("The reviewed download worker stopped before completion");
    return job;
  }

  async function waitForPreview(client, id) {
    await client.frame.locator('[data-tab="history"]').click();
    const record = client.frame.locator(`.history-item[data-history-id="cli:${id}"]`);
    await record.locator('[data-history-shortcut="play"]').click();
    const preview = client.page.getByRole("region", { name: "文件预览", exact: true });
    await preview.waitFor();
    await until(
      () =>
        preview.locator("video").evaluate((video) => video.readyState >= 1 && video.videoWidth > 0),
      "Cloud preview could not decode video",
    );
    return preview;
  }

  async function browserRun(action) {
    const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true });
    const pages = [];
    const errors = [];
    let approving = false;
    const timer = setInterval(() => {
      if (approving) return;
      approving = true;
      void (async () => {
        for (const page of pages) {
          if (page.isClosed()) continue;
          const confirm = page
            .locator(".panel-host-confirm")
            .getByRole("button", { name: "确认执行", exact: true });
          if ((await confirm.isVisible()) && (await confirm.isEnabled()))
            await confirm.click({ timeout: 2000 });
        }
      })()
        .catch(() => {})
        .finally(() => {
          approving = false;
        });
    }, 200);
    async function open(width) {
      const context = await browserGuard.createContext(browser, {
        viewport: { width, height: 844 },
        hasTouch: width < 600,
      });
      const page = await context.newPage();
      pages.push(page);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${serverUrl}/?project=${projectId}`);
      await page.getByLabel("用户名", { exact: true }).fill("smoke-admin");
      await page.getByLabel("密码", { exact: true }).fill(password);
      await page.getByRole("button", { name: "登录", exact: true }).click();
      const expand = page.getByRole("button", { name: "展开侧栏", exact: true });
      await until(
        async () =>
          (await expand.isVisible()) ||
          (await page.getByRole("button", { name: "面板", exact: true }).isVisible()),
        "Cloud workbench did not open",
      );
      if (await expand.isVisible()) await expand.click();
      await page.getByRole("button", { name: "面板", exact: true }).click();
      await page
        .locator(".panels-card")
        .filter({ has: page.locator("small", { hasText: /^video-download$/ }) })
        .getByRole("button", { name: "打开面板", exact: true })
        .click();
      await page.locator("iframe.panel-host-frame").waitFor();
      const handle = await page.locator("iframe.panel-host-frame").elementHandle();
      const frame = await handle.contentFrame();
      await until(
        async () => /20\d{2}/.test(await frame.locator("#installed-ytdlp-version").textContent()),
        "Container yt-dlp was not detected",
      );
      return { page, frame };
    }
    try {
      const result = await action(open);
      assert.deepEqual(errors, [], "Cloud workbench must not raise page errors");
      return result;
    } catch (error) {
      for (const [index, page] of pages.entries())
        if (!page.isClosed()) {
          await page
            .screenshot({
              path: join(scratch, `cloud-download-error-${index}.png`),
              fullPage: true,
            })
            .catch(() => {});
          await page
            .screenshot({
              path: join(evidenceDir, `cloud-download-error-${index}.png`),
              fullPage: true,
            })
            .catch(() => {});
          for (const [frameIndex, frame] of page.frames().entries()) {
            const content = await frame
              .locator("body")
              .innerText()
              .catch(() => "unavailable");
            await writeFile(
              join(scratch, `cloud-download-error-${index}-${frameIndex}.txt`),
              content,
            );
            console.error(`Cloud Download frame ${index}/${frameIndex}:`, content.slice(-4500));
          }
        }
      throw error;
    } finally {
      clearInterval(timer);
      await browser.close();
    }
  }
  const completed = await browserRun(async (open) => {
    const desktop = await open(1440);
    const mobile = await open(390);
    const capabilities = await desktop.frame.evaluate(() => window.codeshellPanel.getContext());
    assert.equal(capabilities.capabilities.tasks.ownership, "project");
    assert.equal(capabilities.capabilities.tasks.continuesAfterLogout, true);
    await desktop.frame.locator("#url-input").fill(fixtureUrl);
    await desktop.frame.locator("#download-button").click();
    const started = await until(async () => {
      const job = await findFixtureJob();
      if (job?.status !== "running") return false;
      const requested = await docker([
        "exec",
        container,
        "node",
        "-e",
        `process.stdout.write(String(require("node:fs").existsSync(${JSON.stringify(fixtureStarted)})))`,
      ]);
      return requested === "true" ? job : false;
    }, "Cloud browser did not start a real download");
    console.log("Cloud Download: running task and upstream request confirmed");
    // Keep the logout in the guarded browser's own origin and cookie jar.
    const logout = await desktop.page.evaluate(async () => {
      const response = await fetch("/api/v1/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const status = await fetch("/api/v1/auth/status", { cache: "no-store" });
      return { logoutStatus: response.status, authenticated: (await status.json()).authenticated };
    });
    assert.deepEqual(logout, { logoutStatus: 200, authenticated: false });
    console.log("Cloud Download: initiating login revoked");
    await desktop.page.close();
    assert.equal((await findFixtureJob(started.id))?.status, "running");
    await docker([
      "exec",
      container,
      "node",
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(fixtureReleased)}, "release", {flag: "wx"})`,
    ]);
    const job = await until(async () => {
      const current = await findFixtureJob(started.id);
      return current?.status === "completed" ? current : false;
    }, "Cloud task failed to survive the initiating device's logout");
    console.log("Cloud Download: original task completed after logout");
    assert.equal(job.attempt, 1);
    assert.equal(job.files.length, 1);
    const result = job.files[0];
    assert.match(result.path, /^\/workspace\/[^/\r\n]+\.mp4$/);
    assert.equal(result.sha256, createHash("sha256").update(original).digest("hex"));
    const path = result.path.slice("/workspace/".length);
    const file = await request(
      `/p/${projectId}/api/v1/files/content?path=${encodeURIComponent(path)}`,
    );
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), original);
    assert.equal(
      (await request(`/p/${otherProjectId}/api/v1/files/content?path=${encodeURIComponent(path)}`))
        .status,
      404,
    );
    const preview = await waitForPreview(mobile, job.id);
    const previewUrl = await preview.locator("video").getAttribute("src");
    assert.ok(previewUrl.startsWith(`/p/${projectId}/api/v1/panels/runtime/`));
    const savedPromise = mobile.page.waitForEvent("download");
    await preview.getByRole("link", { name: "保存到此设备", exact: true }).click();
    assert.deepEqual(await readFile(await (await savedPromise).path()), original);
    await mobile.page.screenshot({
      path: join(evidenceDir, "cloud-download-preview-390.png"),
      fullPage: true,
    });
    assert.equal(
      await mobile.page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      ),
      false,
    );
    console.log(
      "PASS: real Docker Download, separate 1440/390px logins, initiating logout, shared task completion, project isolation, H264 browser preview and exact downloaded bytes",
    );
    return { job, path };
  });
  return async () =>
    browserRun(async (open) => {
      const mobile = await open(390);
      const restored = await findFixtureJob(completed.job.id);
      assert.deepEqual(restored, completed.job);
      assert.deepEqual(
        Buffer.from(
          await (
            await request(
              `/p/${projectId}/api/v1/files/content?path=${encodeURIComponent(completed.path)}`,
            )
          ).arrayBuffer(),
        ),
        original,
      );
      await waitForPreview(mobile, restored.id);
      console.log(
        "PASS: Docker project restart retains the exact Download task, file and playable resource without resubmission",
      );
    });
}
