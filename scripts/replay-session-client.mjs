// macOS. Run after building the workspace. Arguments are the RN app with its
// locked node_modules, Hermes framework + headers, and a disposable output root.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { deepStrictEqual } from "node:assert";
import { createBunTestEnvironment } from "./bun-test-completion.mjs";
const [mobile, hermes, output] = process.argv.slice(2).map((p) => resolve(p));
if (!output) throw Error("Expected RN project, Hermes SDK and output directory");
mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, "replay-"));
console.log(work);
const env = createBunTestEnvironment(process.env, work);
const run = (bin, args, opts = {}) => execFileSync(bin, args, { env, stdio: "inherit", ...opts });
const file = (name) => join(work, name);
const read = (name) => readFileSync(file(name), "utf8");
const save = (name, value) => writeFileSync(file(name), value);
const app = createRequire(join(mobile, "package.json"));
const desktop = createRequire(resolve("packages/desktop/package.json"));
const { chromium } = desktop("playwright");
const compiler = join(mobile, "node_modules/hermes-compiler/hermesc/osx-bin/hermesc");
const digest = (text) => createHash("sha256").update(text).digest("hex");
run("bun", ["tests/helpers/session-client/capture.ts", file("capture.json")]);
cpSync("packages/session-client/dist", file("dist"), { recursive: true });
copyFileSync("tests/helpers/session-client/engines.js", file("engines.js"));
run("bun", ["build", file("engines.js"), "--target=browser", "--outfile", file("browser.js")]);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || chromium.executablePath(),
  env,
});
const chrome = browser.version();
try {
  const page = await browser.newPage();
  await page.addScriptTag({ path: file("browser.js") });
  await page.waitForFunction(() => typeof globalThis.replayResult === "string");
  save("chromium.json", await page.evaluate(() => globalThis.replayResult));
} finally {
  await browser.close();
}

// Keep Expo's RN transformer, iOS resolver and JS polyfills. A standalone JSI
// host has no native modules, so do not bootstrap an application or its UI.
const metro = app("metro");
const config = app("expo/metro-config").getDefaultConfig(mobile, { isCSSEnabled: false });
config.watchFolders = [mobile, work, ...config.watchFolders];
config.resolver.useWatchman = false;
config.resolver.nodeModulesPaths = [join(mobile, "node_modules")];
config.resolver.disableHierarchicalLookup = true;
config.maxWorkers = 2;
config.serializer.getModulesRunBeforeMainModule = () => [];
config.serializer.customSerializer = undefined;
const { code } = await metro.runBuild(config, {
  entry: file("engines.js"),
  platform: "ios",
  dev: false,
  minify: false,
  unstable_transformProfile: "hermes-stable",
});
save("ios.js", code);
run(compiler, ["-O", "-emit-binary", "-out", file("ios.hbc"), file("ios.js")]);
run("xcrun", [
  "clang++",
  "-std=c++20",
  "-I" + join(hermes, "include"),
  "-F" + hermes,
  "-framework",
  "hermesvm",
  "-Wl,-rpath," + hermes,
  "scripts/session-client-hermes.cpp",
  "-o",
  file("jsi"),
]);
save(
  "hermes.json",
  run(file("jsi"), [file("ios.hbc")], {
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 32 * 1024 * 1024,
  }),
);
const { entries, recorded, derived, scenarios } = JSON.parse(read("capture.json"));
const results = ["chromium", "hermes"].map((name) => {
  const outcome = JSON.parse(read(name + ".json"));
  if (outcome.error) throw Error(name + " " + outcome.error + " " + outcome.stack);
  if (outcome.results?.length !== entries.length) throw Error("Incomplete " + name);
  return outcome.results;
});
deepStrictEqual(...results);
const sum = (f) => entries.reduce((n, e) => n + f(e), 0);
const summary = {
  chrome,
  versions: Object.fromEntries(
    ["react-native", "metro", "expo", "hermes-compiler"].map((pkg) => [
      pkg,
      app(pkg + "/package.json").version,
    ]),
  ),
  cases: entries.length,
  recorded,
  derived,
  scenarios,
  frames: sum((e) => e.frames),
  recordedFrames: entries.slice(0, recorded).reduce((n, e) => n + e.frames, 0),
  frameOrigins: Object.fromEntries(
    ["recorded", "adapted", "supplement", "synthetic"].map((origin) => [
      origin,
      sum((e) => e.origins.filter((kind) => kind === origin).length),
    ]),
  ),
  removed: sum((e) => e.expected.removed.length),
  pages: sum((e) => e.pages.length),
  partialDeliveries: sum((e) => e.partial.events.length - 1),
  outageMs: 30000,
  input: digest(read("capture.json")),
  chromium: digest(read("chromium.json")),
  hermes: digest(read("hermes.json")),
};
save("summary.json", JSON.stringify(summary, null, 2));
console.log(summary);
