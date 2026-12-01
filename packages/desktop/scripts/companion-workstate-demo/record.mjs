// Renders demo.html offscreen and encodes it at 60 fps. Nothing is shown on
// screen: no window, no Dock icon, no activation, no input to other apps.
// Usage: electron record.mjs <out.mp4>
import { app, BrowserWindow } from "electron";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(process.argv[2] ?? join(here, "workstate-demo.mp4"));
const WIDTH = 1440;
const HEIGHT = 900;
const FPS = 60;

app.setPath("userData", mkdtempSync(join(tmpdir(), "workstate-demo-")));
if (process.platform === "darwin") {
  app.setActivationPolicy("accessory");
  app.dock?.hide();
}

async function main() {
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    focusable: false,
    webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
  });
  win.webContents.setFrameRate(FPS);
  let latest;
  win.webContents.on("paint", (_event, _dirty, image) => {
    latest = image;
  });
  await win.loadFile(join(here, "demo.html"));
  console.log("loaded; title =", win.webContents.getTitle());
  await new Promise((ok) => {
    const poll = () => (win.webContents.getTitle() === "READY" ? ok() : setTimeout(poll, 50));
    poll();
  });
  console.log("ready");

  const ffmpeg = spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "bgra",
      "-s",
      `${WIDTH}x${HEIGHT}`,
      "-r",
      String(FPS),
      "-i",
      "-",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-crf",
      "20",
      "-preset",
      "veryfast",
      "-movflags",
      "+faststart",
      out,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const write = (buffer) =>
    new Promise((ok) => (ffmpeg.stdin.write(buffer) ? ok() : ffmpeg.stdin.once("drain", ok)));

  let done = false;
  win.webContents.on("page-title-updated", (_event, title) => {
    if (title === "DONE") done = true;
  });
  // Offscreen windows paint only when invalidated: wait for a real first frame.
  win.webContents.invalidate();
  while (!latest) await new Promise((r) => setTimeout(r, 20));
  // Start the timeline without waiting for it: frames are taken while it plays.
  await win.webContents.executeJavaScript("void window.startDemo(); 0");
  const started = performance.now();
  let frames = 0;
  const blank = Buffer.alloc(WIDTH * HEIGHT * 4);
  while (!done) {
    // Emit as many frames as wall-clock time says are due (constant 60 fps).
    const due = Math.floor(((performance.now() - started) / 1000) * FPS);
    while (frames <= due) {
      const image = latest;
      const size = image?.getSize();
      const bitmap =
        image && size.width === WIDTH && size.height === HEIGHT
          ? image.toBitmap()
          : image
            ? image.resize({ width: WIDTH, height: HEIGHT }).toBitmap()
            : blank;
      await write(bitmap);
      frames++;
    }
    await new Promise((r) => setTimeout(r, 4));
    if (frames % 300 === 0) console.log("frames", frames, "title", win.webContents.getTitle());
    if (frames > FPS * 60) {
      console.log("timeout: the demo did not finish within 60 s");
      break;
    }
  }
  ffmpeg.stdin.end();
  await new Promise((ok) => ffmpeg.once("close", ok));
  console.log(`wrote ${frames} frames (${(frames / FPS).toFixed(1)} s) to ${out}`);
  app.quit();
}
// Top-level await in an Electron ESM entry would hold back "ready".
main().catch((error) => {
  console.error(error);
  app.exit(1);
});
