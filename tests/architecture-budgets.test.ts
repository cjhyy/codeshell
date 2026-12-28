import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

function source(path: string): string {
  return readFileSync(resolve(path), "utf8");
}

function lines(path: string): number {
  return source(path).split("\n").length - 1;
}

function matches(path: string, pattern: RegExp): number {
  return [...source(path).matchAll(pattern)].length;
}

function ipcSourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name).split("\\").join("/");
    if (entry.isDirectory()) return ipcSourceFiles(path);
    return entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !/\.(test|fixture|d)\.ts$/.test(entry.name)
      ? [path]
      : [];
  });
}

function countIpc(
  root: string,
  defaultPattern: RegExp,
  specialPatterns: Record<string, RegExp>,
): number {
  return ipcSourceFiles(root).reduce(
    (total, path) => total + matches(path, specialPatterns[path] ?? defaultPattern),
    0,
  );
}

// Source files are capped, not pinned. Any file may change freely below its
// cap; a file that would exceed it must be split into modules instead of
// raising the number. Caps are round ceilings, never measured line counts.
const DEFAULT_MAX_LINES = 1_500;

// Files that already exceeded DEFAULT_MAX_LINES on 2026-11-09, each capped at
// the next multiple of 500 with at least 100 lines of room. These caps may only
// go down. When a split brings a file under DEFAULT_MAX_LINES, delete its entry.
// Do not add entries for new files: split them instead.
const LEGACY_MAX_LINES: Record<string, number> = {
  "packages/core/src/engine/engine.ts": 5_000,
  "packages/core/src/protocol/server.ts": 4_500,
  "packages/desktop/src/main/panel-app-bridge.ts": 3_500,
  "packages/web/src/hooks/useRemoteApp.ts": 3_500,
  "packages/desktop/src/renderer/digital-humans/DigitalHumansView.tsx": 3_500,
  "packages/desktop/src/preload/types.d.ts": 3_500,
  "packages/desktop/src/renderer/App.tsx": 3_500,
  "packages/desktop/src/renderer/ChatView.tsx": 3_000,
  "packages/desktop/src/main/agent-bridge.ts": 3_000,
  "packages/tui/src/native-ts/yoga-layout/index.ts": 3_000,
  "packages/core/src/engine/turn-loop.ts": 3_000,
  "packages/desktop/src/renderer/i18n/ns/settings.ts": 3_000,
  "packages/desktop/src/renderer/i18n/ns/extensions.ts": 3_000,
  "packages/server/src/panels/runtime.ts": 3_000,
  "packages/core/src/session/session-manager.ts": 2_500,
  "packages/tui/src/ui/App.tsx": 2_500,
  "packages/server/src/links/service.ts": 2_500,
  "packages/host/src/services/external-rooms/room-manager.ts": 2_500,
  "packages/desktop/src/renderer/settings/AdvancedSections.tsx": 2_500,
  "packages/tui/src/render/ink.tsx": 2_500,
  "packages/core/src/tool-system/mcp-manager.ts": 2_500,
  "packages/desktop/src/renderer/settings/McpSection.tsx": 2_500,
  "packages/web/app/Workbench.tsx": 2_000,
  "packages/desktop/src/renderer/credentials/LinkTab.tsx": 2_000,
  "packages/desktop/src/preload/index.ts": 2_000,
  "packages/coding/src/tools/drive-agent.ts": 2_000,
  "packages/server/src/serve/headless-server.ts": 2_000,
  "packages/desktop/src/renderer/Sidebar.tsx": 2_000,
  "packages/desktop/src/main/im-gateway-service.ts": 2_000,
  "packages/core/src/tool-system/builtin/agent.ts": 2_000,
  "packages/core/src/llm/providers/openai.ts": 2_000,
  "packages/desktop/src/renderer/app/useRunController.ts": 2_000,
  "packages/core/src/session/output-journal.ts": 2_000,
  "packages/desktop/src/main/im-gateway-control-server.ts": 2_000,
};

const SKIPPED_DIRS = new Set(["node_modules", "dist", "__tests__", "test", "tests", "fixtures"]);
const TEST_FILE = /\.(test|spec)\.tsx?$/;

function sourceFiles(): string[] {
  const roots = readdirSync("packages")
    .map((pkg) => join("packages", pkg, "src"))
    .concat("packages/web/app")
    .filter((root) => existsSync(root));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(path);
      } else if (/\.tsx?$/.test(entry.name) && !TEST_FILE.test(entry.name)) {
        files.push(path.split("\\").join("/"));
      }
    }
  };
  roots.forEach(walk);
  return files.sort();
}

function moduleMockFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "dist" ? [] : moduleMockFiles(path);
    }
    return entry.isFile() &&
      /\.[cm]?[jt]sx?$/.test(entry.name) &&
      /\bmock\.module\(/.test(source(path))
      ? [path]
      : [];
  });
}

// L0 may depend on L1–L7; lower-level directories must not import upward.
// Root entry files are outside this directory-layer guard. Keep builtin tools
// distinct from the generic tool-system infrastructure that they build on.
const CORE_LAYERS: readonly (readonly string[])[] = [
  ["cli", "product"],
  ["run", "protocol"],
  ["engine"],
  ["tool-system/builtin", "composition", "plugin-runtime"],
  [
    "automation",
    "skills",
    "plugins",
    "panel-apps",
    "links",
    "sources",
    "operations",
    "services",
    "prompt",
    "preset",
    "hooks",
    "context",
    "capability-control",
    "profile",
    "themes",
    "speech",
    "stt",
  ],
  ["tool-system"],
  [
    "session",
    "credentials",
    "settings",
    "model-catalog",
    "llm",
    "model-request-boundary",
    "model-traces",
    "cost-ledger",
    "goal",
    "workspace",
  ],
  ["utils", "storage", "runtime", "logging", "data", "agent", "remote", "testing", "capabilities"],
];

// Measured on fcd8406d5. These exceptions may only shrink: removing the import
// must remove its allowance in the same change. New dependencies need a lower
// layer, not another exception. Type-only dependencies do not consume a slot.
const UPWARD_ALLOWLIST = new Set([
  "credentials/access.ts -> links",
  "credentials/access.ts -> services",
  "hooks/goal-stop-hook.ts -> tool-system/builtin",
  "links/github-issue-batch.ts -> engine",
  "links/operation-reader.ts -> engine",
  "preset/index.ts -> tool-system/builtin",
  "prompt/composer.ts -> tool-system/builtin",
  "runtime/background-shell.ts -> tool-system/builtin",
  "session/background-continuation.ts -> tool-system/builtin",
  "skills/isolated-instruction-run.ts -> protocol",
  "tool-system/builtin/configure-model-connection.ts -> engine",
  "tool-system/dynamic-tool-defs.ts -> tool-system/builtin",
  "tool-system/executor.ts -> tool-system/builtin",
  "tool-system/path-policy.ts -> plugins",
  "tool-system/registry.ts -> tool-system/builtin",
  "tool-system/session-tool-host.ts -> engine",
  "tool-system/session-tool-host.ts -> hooks",
  "tool-system/session-tool-policy.ts -> capability-control",
]);

const SAME_LAYER_CYCLES = new Set(["hooks <-> plugins", "preset <-> prompt"]);

const CORE_GRAPH_EXCLUDED_DIRS = new Set(["__fixtures__", "fixtures", "__tests__"]);

function coreSourceFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      return CORE_GRAPH_EXCLUDED_DIRS.has(entry.name) ? [] : coreSourceFiles(path);
    }
    return entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !/\.(test|spec|d)\.tsx?$/.test(entry.name)
      ? [path]
      : [];
  });
}

function coreNode(path: string): string | undefined {
  const parts = path.split("/");
  if (parts.length < 2 || parts[0] === "..") return undefined;
  return parts[0] === "tool-system" && parts[1] === "builtin" ? "tool-system/builtin" : parts[0];
}

function valueModuleSpecifiers(file: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node) => {
    let module: ts.Expression | undefined;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const onlyNamedTypes =
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((item) => item.isTypeOnly);
      if (!clause?.isTypeOnly && (clause?.name || !onlyNamedTypes)) module = node.moduleSpecifier;
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      module = node.moduleReference.expression;
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      const onlyNamedTypes =
        clause &&
        ts.isNamedExports(clause) &&
        clause.elements.length > 0 &&
        clause.elements.every((item) => item.isTypeOnly);
      if (!node.isTypeOnly && !onlyNamedTypes) module = node.moduleSpecifier;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      module = node.arguments[0];
    }
    if (module && ts.isStringLiteralLike(module)) specifiers.push(module.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

function coreValueGraph() {
  const root = resolve("packages/core/src");
  const config = ts.readConfigFile(resolve("tsconfig.json"), ts.sys.readFile);
  if (config.error)
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, resolve("."));
  if (parsed.errors.length) {
    throw new Error(
      parsed.errors
        .map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"))
        .join("\n"),
    );
  }
  const cache = ts.createModuleResolutionCache(resolve("."), (path) => path, parsed.options);
  const nodes = new Set(
    readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !CORE_GRAPH_EXCLUDED_DIRS.has(entry.name))
      .map((entry) => entry.name),
  );
  const edges: Array<{ file: string; from: string; to: string }> = [];
  for (const file of coreSourceFiles(root)) {
    const path = relative(root, file).split("\\").join("/");
    const from = coreNode(path);
    if (!from) continue;
    nodes.add(from);
    const ast = ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true);
    for (const specifier of valueModuleSpecifiers(ast)) {
      const target = ts.resolveModuleName(
        specifier,
        file,
        parsed.options,
        ts.sys,
        cache,
      ).resolvedModule;
      if (!target) continue;
      const to = coreNode(relative(root, target.resolvedFileName).split("\\").join("/"));
      if (!to || from === to) continue;
      nodes.add(to);
      edges.push({ file: path, from, to });
    }
  }
  return { nodes, edges };
}

describe("source file line caps", () => {
  test("no source file grows past its cap; split it into modules instead", () => {
    const over = sourceFiles()
      .map((path) => ({
        path,
        count: lines(path),
        cap: LEGACY_MAX_LINES[path] ?? DEFAULT_MAX_LINES,
      }))
      .filter(({ count, cap }) => count > cap)
      .map(({ path, count, cap }) => `${path}: ${count} lines > cap ${cap}`);
    expect(over, "Split these files into modules; do not raise the cap.").toEqual([]);
  });

  test("legacy caps are removed once a file is split under the default", () => {
    const stale = Object.keys(LEGACY_MAX_LINES)
      .filter((path) => !existsSync(path) || lines(path) <= DEFAULT_MAX_LINES)
      .map((path) => `${path}: delete its LEGACY_MAX_LINES entry`);
    expect(stale).toEqual([]);
  });
});

describe("architecture growth budgets", () => {
  test("module-mocked files cannot spread across the test suite", () => {
    // After Arena removal: 65 TypeScript files plus seven JavaScript fixtures.
    // Include fixtures and JS variants so moving a mock cannot hide from this cap.
    const files = ["packages", "tests"].flatMap(moduleMockFiles);
    expect(
      files.length,
      "改用依赖注入 (dependency injection); do not add files that use module mocks.",
    ).toBeLessThanOrEqual(72);
  });

  test("Core value imports keep layers and shrink known exceptions", () => {
    const { nodes, edges } = coreValueGraph();
    const layers = new Map(
      CORE_LAYERS.flatMap((nodes, layer) => nodes.map((node) => [node, layer] as const)),
    );
    expect(
      [...nodes].filter((node) => !layers.has(node)).sort(),
      "Assign every new Core directory to CORE_LAYERS before adding dependencies.",
    ).toEqual([]);
    const upward = new Set(
      edges
        .filter(({ from, to }) => layers.get(from)! > layers.get(to)!)
        .map(({ file, to }) => `${file} -> ${to}`),
    );
    expect(
      [...upward].filter((edge) => !UPWARD_ALLOWLIST.has(edge)).sort(),
      "Move new upward value imports to a lower layer; do not expand UPWARD_ALLOWLIST.",
    ).toEqual([]);
    expect(
      [...UPWARD_ALLOWLIST].filter((edge) => !upward.has(edge)).sort(),
      "Remove resolved upward imports from UPWARD_ALLOWLIST in the same change.",
    ).toEqual([]);
    const sameLayer = edges.filter(({ from, to }) => layers.get(from) === layers.get(to));
    const directed = new Set(sameLayer.map(({ from, to }) => `${from} -> ${to}`));
    const mutual = new Set(
      sameLayer
        .filter(({ from, to }) => directed.has(`${to} -> ${from}`))
        .map(({ from, to }) => [from, to].sort().join(" <-> ")),
    );
    expect(
      [...mutual].filter((pair) => !SAME_LAYER_CYCLES.has(pair)).sort(),
      "Do not introduce new mutually dependent Core directories in the same layer.",
    ).toEqual([]);
    expect(
      [...SAME_LAYER_CYCLES].filter((pair) => !mutual.has(pair)).sort(),
      "Remove resolved mutual dependencies from SAME_LAYER_CYCLES in the same change.",
    ).toEqual([]);
  });

  test("IPC routes and preload invokes cannot grow silently", () => {
    // Count native registrars across Main, including modules using a fixed helper.
    // Port-only business methods are covered by the Desktop Host contract tests.
    expect(
      countIpc("packages/desktop/src/main", /ipcMain\.handle\(/g, {
        "packages/desktop/src/main/account-device-ipc.ts": /^ {4}[a-z]+: \(/gm,
        "packages/desktop/src/main/model-trace-ipc.ts": /handle\("modelTraces:/g,
        "packages/desktop/src/main/task-inbox/task-inbox-ipc.ts": /handle\("taskInbox:/g,
        "packages/desktop/src/main/optimization-lab-ipc.ts": /handle\("optimizationLab:/g,
        "packages/desktop/src/main/operation-resolution-ipc.ts":
          /handle\(\s*"operationResolution:/g,
        "packages/desktop/src/main/operation-batch-ipc.ts": /handle\("operationBatch:/g,
        "packages/desktop/src/main/quota-ipc.ts": /handle\("quota:/g,
        "packages/desktop/src/main/cloud-account-ipc.ts": /handle\("cloudAccount:/g,
      }),
    ).toBeLessThanOrEqual(425);
    // The account page has one owner-window IPC for setting, rotating or clearing its computer passcode.
    expect(
      matches(
        "packages/desktop/src/main/device-relay-ipc.ts",
        /ipcMain\.handle\("mobileRemote:computerPasscode"/g,
      ),
    ).toBe(1);
    // The three shared-terminal fallback channels are included in the total.
    expect(
      matches(
        "packages/desktop/src/main/workspace-files-ipc.ts",
        /ipcMain\.handle\("pty:remote(?:List|Attach|Detach)"/g,
      ),
    ).toBe(3);
    expect(matches("packages/desktop/src/main/quota-ipc.ts", /handle\("quota:/g)).toBe(3);
    expect(matches("packages/desktop/src/main/account-device-ipc.ts", /^ {4}[a-z]+: \(/gm)).toBe(8);
    expect(
      matches("packages/desktop/src/main/session-output-history-ipc.ts", /ipcMain\.handle\(/g),
    ).toBe(2);
    expect(
      countIpc("packages/desktop/src/preload", /\b(?:ipcRenderer|ipc)\.invoke\(/g, {
        "packages/desktop/src/preload/account-device-api.ts": /\binvoke(?:Raw)?\("/g,
      }),
    ).toBeLessThanOrEqual(429);
    expect(
      matches(
        "packages/desktop/src/preload/device-relay-api.ts",
        /ipcRenderer\.invoke\("mobileRemote:computerPasscode"/g,
      ),
    ).toBe(1);
    expect(matches("packages/desktop/src/preload/quota-api.ts", /ipc\.invoke\(/g)).toBe(3);
    expect(
      matches("packages/desktop/src/preload/account-device-api.ts", /\binvoke(?:Raw)?\("/g),
    ).toBe(8);
  });

  test("published entry points cannot silently expand their compatibility surface", () => {
    const exportBudgets: Record<string, number> = {
      // Re-tightened after the composition cutover deleted the legacy
      // registerCapability/registerPreset/registerSection export surface.
      // The remote Link client is an intentional public SDK capability consumed
      // by standalone Hosts; tokens stay in their credential authority.
      // +2 LifetimeScope runtime/type statements for standalone SDK module
      // owners; +2 Local OAuth and reviewed remote-provider adapters for external
      // Hosts; +2 UsageLedger runtime/type statements for durable SDK accounting.
      // Profile sourceAccess extends the existing source export statement.
      // Parser executables and cache invalidation remain Host-only below.
      // +1 type-only signer contract lets an SDK Host supply custody without
      // exposing the key store, worker IPC or mutable default signer authority.
      // +1 collection manifest schema/types for standalone Hosts and type-only Desktop UI.
      // +1 type-only preset routing policy/rule contract; no runtime or permission authority.
      // +1 CONTRACTS: read-only contract version table reported by initialize and /health; no host state.
      // Explicit history recovery adds one public type-only contract export.
      // +2 native plugins: the one-decision approval/review API (next to the hook
      // and MCP approval exports) and the worker's status query names and types,
      // consumed by Desktop and TUI. No plugin process or runtime handle is exported.
      "packages/core/src/index.ts": 137,
      // +3 reviewed Optimization Lab foundations: read-only Skill snapshots,
      // the shared file lock, and text-connection resolution (§5.2 of the plan).
      // +1 type-only LifetimeScope/Disposable contract lets capability modules
      // declare owned resources without exposing Host parser/runtime authority.
      // +3 P2 declarations: Host binding/hash/types and the isolated instruction
      // runner, consumed by optimization-lab. The stable SDK stays unchanged.
      // +4 reviewed extension statements: memory-only ephemeral signer factory,
      // read-only current logical/physical attempt identities, and signer type.
      // Isolated capability Hosts own the ephemeral signer's disposal.
      // +1 the same type-only routing declarations for capability-owned presets.
      // +1 reviewed host MCP declaration encoder/type, consumed by Desktop's
      // process host without persisting servers or exposing credentials.
      // +2 narrow external model-call observer and input type. Capability callers
      // cannot configure stores or overwrite inherited execution/privacy scope.
      // Seven existing Link contract/catalog statements landed before this task.
      // +3 shared with the coding tools: the one writer for files of the user, edits
      // that keep the line endings of the file, and the record of what a session saw.
      // The Coding module shares Core's Git invocation policy with Desktop and the TUI.
      // Coding checks Core's existing project trust decision before starting a language server.
      "packages/core/src/index.extension.ts": 73,
      // Shared crash-safe persistence primitives and the Desktop-owned
      // background job registry are host-only API.
      // Speech model resolution adds one reviewed host-only module, shared by
      // transcription, voice generation and Desktop media capability checks.
      // It remains outside the stable public SDK and extension surfaces.
      // Panel connection discovery and sealed tool hand-offs share the existing
      // catalog resolver (+1); credentials remain on the reviewed Host surface.
      // Verified application-owned runtime discovery adds one Host-only module;
      // it neither selects executables for consumers nor grants execution.
      // Offline project settings inspection, reviewed repair and exact rollback
      // add one Host-only module for the administrator CLI. The public SDK and
      // extension contracts do not expose configuration recovery authority.
      // Task Center requires one source-fenced background lifecycle module for
      // Host registries. Listing/cancellation stay off public and extension APIs.
      // +2 reviewed upload Host seams: exact-file index invalidation for the
      // upload lifecycle, and a verified managed parser executable resolver for
      // Desktop/stdio. Neither is exported by the public/extension entries.
      // +4 Host-only statements provide durable key custody, persisted owner
      // validation, private worker/default-signer adapters and their types.
      // None grants renderer or model RPC access to signing keys.
      // +1 Host-only journal reader/writer/type statement. No stable SDK growth.
      // +2 Host-only statements expose the pure Profile switch planner and
      // existing direct-override fold; stable SDK and extension exports are unchanged.
      // +1 static export snapshot/type Host seam, with no stable SDK growth.
      // +1 existing canonical input projection shared by Core and Desktop's
      // owned external Runtime journal; avoids divergent input/attachment rules.
      // It adds no stable public SDK or extension surface or execution authority.
      // +1 native activity review store for masked receipts and CAS operator decisions.
      // Desktop Main is its sole consumer; no worker/model/public SDK resolution authority.
      // +3 reviewed Host-only contracts: native operation Hook host, constrained
      // process host, and its opaque permit/resource/runtime types. Published
      // public/extension contracts remain unchanged; allow no future exports.
      // +3 Host-only collection validation, selected-file capture/read and public-HTTPS transport.
      // +1 Host-only Session coverage proof/store; the stable SDK does not export it.
      // +1 generic cross-process workspace write lock, shared by Desktop and Server.
      // +4 Native batch Host-only declarations: issuer/policy, persisted owner,
      // existing Link authority helpers, and private worker RPC frame/types.
      // No model, stable public SDK or extension authority is added.
      // +1 Host-only static composer SVG validator shared by installer and Main.
      // Public/extension surfaces stay unchanged; no future growth allowance.
      // The reviewed run-timing owner is shared by native Engine runs and
      // Desktop's external runtime recorder. One Host-only export statement
      // exposes that lifecycle seam; the stable public SDK surface is unchanged.
      // +1 reviewed Host composition of the existing operation controller and
      // resolver for external runtime run custody; public SDK and extension runtime
      // exports stay unchanged.
      // +2 Host-only model trace store/configuration/context and data contracts.
      // The stable public SDK does not gain trace persistence or configuration authority.
      // Pin three already-integrated Host grants: operation owner, session services
      // and Link authority. These were present before model observability.
      // Existing Link legacy-cleanup authority adds one already-integrated statement.
      // +1 bounded native frame decoder shared by Agent shell and Panel process
      // observations; no stable SDK or extension persistence authority is added.
      // +1 Host-only cumulative usage normalizer (c938007c2) so Desktop restores
      // foreground-only cache counters with the same rule as Core.
      // +2 Host 1.2 internal seams: SDK-only bounded MCP connect/list/close,
      // and the existing session listing algorithm with Host filesystem custody.
      // Neither is exported by the stable public SDK or extension entry.
      // +4 Host-only memory seams (d93a3ab9e) so Desktop maintains memory for external
      // runtime sessions: MemoryOrchestrator (+ options type), the ephemeral-session check
      // and the shared content sanitizer. None reaches the public SDK or extension entry.
      // Host-only checkpoint service plus its shared type-only contract.
      // +1 shared configured-text resolver: authorized Host and Worker resolve the same
      // Session/profile connection without falling back to a different shared boot pool.
      // +1 Host-only background continuation seam: Desktop's external runtime
      // delivers background results through the same controller as native Sessions.
      // +1 Core's model-question default rule, so the TUI and the IM relay show the
      // same timeout default Core applies instead of keeping their own copies.
      // +1 the agent/goalGet payload builder, so Desktop's disk fallback and its
      // external runtime answer goalGet with the same shape (incl. goal progress).
      // +1 the native turn-outcome tracker, so Desktop's external runtime stamps
      // `turn_complete.outcome` (and its trigger) with the same rules as Engine.
      // +1 the memory closure planner, so Desktop's external runtime closes a work
      // segment with the same window, human-input gate and quiet period as Engine.
      // +2 Host-only Session usage storage: receipt folders (keep billed usage when
      // a Session is deleted, child rollup ids) and the state-database usage index.
      // One read-only installed hook diagnostic surface for CLI and Desktop install results.
      // Native and external Mimi turns share the Host-only system-prompt composer.
      // One host-only verified runtime package descriptor and review digest for Server.
      // +1 the worker's preset tool resolver, so Desktop settings list exactly the
      // built-in tools the worker composes (FE-5/D20). Read-only; no execution authority.
      // +1 the transcript last-message reader, so the phone session list shows the
      // same tail preview Core's own list reads, without opening whole transcripts.
      // +2 internal statements for the indexed external receipt reader's file and SQLite primitives.
      // The v2 incarnation check joins the existing coverage-store statement.
      // +4 for detached memory closure, helper trace, commit permit and project-less directory shared by
      // Desktop and the pet/coding host services.
      // +1 for the browser request format, written by the worker and checked by Desktop main.
      // +1 the host's project trust decision, which settings reads consult.
      // +1 Host-only Panel console startup preference shared by Desktop and TUI.
      // The bare CLI checks it before loading Server. Keep it out of the public SDK.
      // The two Session list helpers share one statement, offsetting plugin update recovery.
      // +1 what trusting a project switches on, by name, for the host's question.
      // +1 the damaged-file error and its copy, so Desktop and the TUI refuse to overwrite a file
      // they cannot use the same way Core does.
      // +1 for the same Git policy, including the typed error shown by Desktop.
      // +1 for process identity shared by the panel worker, gateway and automation hosts.
      "packages/core/src/index.internal.ts": 157,
      // The Desktop utility reads verified attachment bytes through the Host entry.
      "packages/host/src/index.session-v2.ts": 2,
      "packages/coding/src/index.ts": 12,
      // Desktop and Hub share the focused read-only workspace file scope.
      // +1 the rule for what a local HTML page may load, so both previews apply one.
      "packages/host/src/index.workspace-files.ts": 2,
      // The desktop app and the terminal share one record of project trust.
      "packages/host/src/index.project-trust.ts": 3,
      // The previous Server room surface now has a focused authority entry and
      // a reader that does not bring in CLI lifecycles or process ownership.
      "packages/host/src/index.external-rooms.ts": 1,
      "packages/coding/src/external-runtimes/legacy-rooms/index.ts": 4,
      // +1 for conversation-session.ts, which re-exports the four modules
      // behind entering a Work Session from a chat (route record, IM list,
      // visit receipt, deterministic commands). They are one feature and are
      // consumed together, so the barrel gains a single line rather than four.
      // +2 reviewed Pet-owned contracts: registered-follow-ups provides the
      // versioned obligation/mutation types and validators; context-recall
      // provides bounded memory selection and source/task relevance types.
      // Desktop Main consumes both through this entry. Persistence, scheduling,
      // delivery and authorization remain Host-owned, with no Core SDK growth.
      // Preserve the existing exports/subpaths and pin the actual 27 statements;
      // this adds no allowance for future compatibility-surface growth.
      // The root re-exports the same character settings consumed by the protocol entry.
      "packages/pet/src/index.ts": 28,
      // Desktop and Hub share the extracted desktop-web, links and panels
      // entry points (+3); their HTTP/service implementations remain in server
      // so Desktop adapters no longer own separate copies of those services.
      "packages/server/src/index.ts": 7,
      // Shared transcript replay (+1) folds persisted records through the web
      // stream reducer, giving reconnecting clients the same message state.
      // Environment identity and project-reference contracts are shared by the
      // desktop remote entry and standalone Web; no platform authority is exported.
      // +2 browser-safe Link challenge controller/presentation modules shared by
      // Desktop and Web; transport custody, token refresh and grants remain Host
      // responsibilities. These modules import no native/credential authority.
      // +1 shared bounded output-journal recovery reducer statement.
      // +1 browser-safe coverage validator shared by Desktop and paired Mobile.
      // +2 browser-only trace API contracts/requester and shared read-only explorer.
      // Workspace authorization and recording policy remain on the Host.
      // +1 explicit history-recovery confirmation UI; it receives transport callbacks only.
      // +2 reviewed browser-safe account feature policy and profile normalization.
      // Both are pure projections; credentials and transport remain in the Host.
      // +1 bounded receipt parser shared by Desktop and Web. It carries display data only.
      // +2 browser activity projections and preview loader shared with Desktop.
      // +1 read-only execution lifecycle list shared by Desktop and Web (FE-15);
      // it receives the trace API callbacks only, scope checks stay on the Host.
      // +1 pure composer mention detection shared by the Desktop and Web composers.
      "packages/web/src/index.ts": 31,
      // Optional pure-Node account entry shared by Desktop, TUI and serve.
      // Existing Desktop implementations moved here; no Core SDK authority added.
      // Native preferences expose a fixed read/patch projection bound to the current account.
      "packages/server/src/index.account.ts": 12,
    };
    for (const [path, budget] of Object.entries(exportBudgets)) {
      expect(matches(path, /^export /gm), path).toBeLessThanOrEqual(budget);
    }
    expect(
      matches("packages/core/src/index.internal.ts", /from "\.\/panel-apps\/console-startup\.js"/g),
    ).toBe(1);
    for (const entry of ["packages/core/src/index.ts", "packages/core/src/panel-apps/index.ts"]) {
      expect(source(entry)).not.toMatch(/console-startup|readPanelStartup|writePanelStartup/);
    }
  });
});
