import { expect, test } from "bun:test";
import esbuild from "esbuild";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { desktopMainBuildOptions } from "./build-main.js";

const desktop = resolve(import.meta.dir, "..");

test("the shared main build delivers the worker Link and Cua proxy entries with their shared chunks", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "desktop-main-link-build-")));
  try {
    const options = desktopMainBuildOptions();
    const entries = options.entryPoints as Record<string, string>;
    expect(Object.keys(entries).sort()).toEqual([
      "activity-history-worker",
      "automation-worker",
      "coding-capability-module",
      "cua-activity-proxy",
      "desktop-host",
      "dream-worker",
      "external-sessions-worker",
      "index",
      "link-provider-module",
      "marketplace-worker",
      "output-lane-worker",
      "quick-chat-snapshot-worker",
      "session-index-maintenance",
      "session-index-worker",
      "skill-worker",
      "startup-memory-worker",
      "storage-reader",
    ]);
    const result = await esbuild.build({
      ...options,
      outdir: join(root, "应用 app.asar/out/main"),
      metafile: true,
      logLevel: "silent",
    });
    const outputs = new Map(
      Object.entries(result.metafile!.outputs).map(([path, output]) => [resolve(path), output]),
    );
    const entry = [...outputs].find(([path]) => path.endsWith("link-provider-module.mjs"));
    expect(entry).toBeDefined();
    expect(entry![1].exports).toEqual(["createLinkProviderModule"]);
    const coding = [...outputs].find(([path]) => path.endsWith("coding-capability-module.mjs"));
    expect(coding?.[1].exports).toEqual(["createCodingModule"]);
    const main = [...outputs.keys()].find((path) => path.endsWith("index.mjs"));
    expect(main).toBeDefined();

    // Follow the real multi-entry build graph. A provider-only build would miss
    // runtime dependencies introduced by a chunk shared with Electron Main.
    const dependenciesOf = (start: string, eagerOnly = false) => {
      const visited = new Set<string>();
      const external = new Set<string>();
      const pending = [start];
      while (pending.length) {
        const path = pending.pop()!;
        if (visited.has(path)) continue;
        visited.add(path);
        const output = outputs.get(path);
        expect(output, `undelivered chunk: ${path}`).toBeDefined();
        for (const dependency of output!.imports) {
          if (eagerOnly && dependency.kind === "dynamic-import") continue;
          if (dependency.external) external.add(dependency.path);
          else {
            const fromCwd = resolve(dependency.path);
            pending.push(outputs.has(fromCwd) ? fromCwd : resolve(dirname(path), dependency.path));
          }
        }
      }
      return { external, visited };
    };
    const eagerMainSources = [...dependenciesOf(main!, true).visited].flatMap((path) =>
      Object.keys(outputs.get(path)!.inputs),
    );
    expect(
      eagerMainSources.filter(
        (source) =>
          source.endsWith("/puppeteer-core-browser.js") ||
          source.endsWith("/puppeteer-browser-driver.ts") ||
          /@modelcontextprotocol\/sdk\/dist\/esm\/client\/(auth|index|streamableHttp)\.js$/.test(
            source,
          ),
      ),
    ).toEqual([]);
    const mainSources = [...dependenciesOf(main!).visited].flatMap((path) =>
      Object.keys(outputs.get(path)!.inputs),
    );
    // Main can read an external runtime binding. Only the utility can construct
    // the session recorder, journal writer or the lifecycle that owns them.
    expect(
      mainSources.filter((path) =>
        /\/(?:main\/external-runtime-service|host\/composition\/external-runtime-lifecycle)\.ts$/.test(
          path,
        ),
      ),
    ).toEqual([]);
    // Coding's lifecycle and recorder stay outside the bundle, so look at Main's own code.
    const constructsSessions = await Promise.all(
      mainSources
        .filter((path) => resolve(path).startsWith(join(desktop, "src")))
        .map(async (path) => ({ path, text: await readFile(path, "utf8") })),
    );
    expect(constructsSessions.length).toBeGreaterThan(100);
    expect(
      constructsSessions
        .filter(({ text }) =>
          /\b(?:new|extends)\s+ExternalRuntime(?:Lifecycle|SessionRecorder)\b/.test(text),
        )
        .map(({ path }) => path),
    ).toEqual([]);
    const externalsOf = (path: string) => dependenciesOf(path).external;

    const external = externalsOf(entry![0]);
    expect(external.has("@cjhyy/code-shell-core/extension")).toBe(true);
    expect(external.has("@cjhyy/code-shell-link")).toBe(true);
    expect(
      [...external].filter(
        (specifier) =>
          !isBuiltin(specifier) && !/^@cjhyy\/code-shell-(?:core|link)(?:\/|$)/.test(specifier),
      ),
    ).toEqual([]);

    // The Cua proxy is the MCP stdio server core spawns with ELECTRON_RUN_AS_NODE,
    // so it can import neither Electron nor the workspace packages.
    const host = [...outputs.keys()].find((path) => path.endsWith("desktop-host.mjs"));
    expect(host).toBeDefined();
    expect(externalsOf(host!).has("electron")).toBe(false);
    const hostSources = [...dependenciesOf(host!).visited].flatMap((path) =>
      Object.keys(outputs.get(path)!.inputs),
    );
    expect(
      hostSources.filter((source) =>
        /\/main\/(?:computer-use\/|external-runtime-computer-use\.ts$|desktop-host\/native-external-provider\.ts$)/.test(
          source,
        ),
      ),
    ).toEqual([]);
    const proxy = [...outputs.keys()].find((path) => path.endsWith("cua-activity-proxy.mjs"));
    expect(proxy).toBeDefined();
    expect([...externalsOf(proxy!)].filter((specifier) => !isBuiltin(specifier))).toEqual([]);
    const snapshot = [...outputs.keys()].find((path) => path.endsWith("quick-chat-snapshot-worker.mjs"));
    expect(snapshot).toBeDefined();
    expect(externalsOf(snapshot!).has("electron")).toBe(false);
    const memory = [...outputs.keys()].find((path) => path.endsWith("startup-memory-worker.mjs"));
    expect(memory).toBeDefined();
    expect(
      [...externalsOf(memory!)].filter(
        (specifier) => !isBuiltin(specifier) && !/^@cjhyy\/code-shell-core(?:\/|$)/.test(specifier),
      ),
    ).toEqual([]);
    const listing = [...outputs.keys()].find((path) => path.endsWith("external-sessions-worker.mjs"));
    expect(listing).toBeDefined();
    expect(externalsOf(listing!).has("electron")).toBe(false);
    const history = [...outputs.keys()].find((path) =>
      path.endsWith("activity-history-worker.mjs"),
    );
    expect(history).toBeDefined();
    expect(
      [...externalsOf(history!)].filter(
        (specifier) =>
          !isBuiltin(specifier) &&
          specifier !== "@cjhyy/code-shell-capability-coding/orchestration" &&
          // Bindings, Profile choices and usage of external sessions.
          specifier !== "@cjhyy/code-shell-capability-coding/external-runtimes/host" &&
          // Profile previews resolve bound Link sources, coding capabilities and worktrees.
          specifier !== "@cjhyy/code-shell-link" &&
          specifier !== "@cjhyy/code-shell-capability-coding/capability" &&
          specifier !== "@cjhyy/code-shell-capability-coding/git" &&
          !/^@cjhyy\/code-shell-core(?:\/|$)/.test(specifier),
      ),
    ).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("every main entry that reads settings applies the user's project trust", async () => {
  const entries = Object.entries(desktopMainBuildOptions().entryPoints as Record<string, string>);
  const unregistered: string[] = [];
  for (const [name, path] of entries) {
    const source = await readFile(path, "utf8");
    if (!source.includes("registerProjectSettingsTrust();")) unregistered.push(name);
  }
  // None of these reads a project's settings. An entry that starts to must register.
  expect(unregistered.sort()).toEqual([
    "cua-activity-proxy",
    // Shares the agent worker with the coding module, which registers.
    "link-provider-module",
    "output-lane-worker",
    "quick-chat-snapshot-worker",
    "session-index-maintenance",
    "storage-reader",
  ]);
});
