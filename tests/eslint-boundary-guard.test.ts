import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";

const repoRoot = process.cwd();

/**
 * Each probe is a full `bunx eslint` spawn (~2s: bunx resolution + loading the
 * flat config and the typescript-eslint plugin). The multi-probe test runs five
 * of them serially, so it needs well past bun's 5s default — it was timing out
 * and reporting as a boundary-guard FAILURE even though every probe produced the
 * expected violations.
 */
const LINT_PROBE_TIMEOUT_MS = 120_000;

describe("ESLint explicit variable types", () => {
  it("rejects untyped empty declarations only in the reviewed production scopes", async () => {
    const { ESLint } = await import("eslint");
    const eslint = new ESLint({ cwd: repoRoot });
    const rule = "custom-rules/no-untyped-uninitialized-variable";
    const scopes = ["core", "coding", "server", "web", "host", "pet", "chat", "link"]
      .map((name) => `packages/${name}/src`)
      .concat("packages/desktop/src/main");
    const violations = async (filePath: string, source: string) => {
      const [result] = await eslint.lintText(source, { filePath });
      return result!.messages.filter((message) => message.ruleId === rule);
    };
    const untyped = "export function probe() { let value; var other; return [value, other]; }";
    for (const scope of scopes) {
      const messages = await violations(`${scope}/__lint_variable_probe__.ts`, untyped);
      expect(messages).toHaveLength(2);
      expect(
        messages.every((message) => message.message.includes("explicit type or initializer")),
      ).toBe(true);
    }
    expect(
      await violations(
        "packages/core/src/__lint_variable_probe__.ts",
        [
          "export function probe() {",
          "  let typed: number;",
          "  let initialized = 0;",
          "  for (let item of [1, 2]) initialized += item;",
          "  for (let key in { value: 1 }) initialized += key.length;",
          "  typed = initialized;",
          "  return typed;",
          "}",
        ].join("\n"),
      ),
    ).toHaveLength(0);
    for (const filePath of [
      "packages/core/src/__lint_variable_probe__.test.ts",
      "packages/tui/src/render/__lint_variable_probe__.ts",
      "packages/desktop/src/renderer/__lint_variable_probe__.ts",
    ]) {
      expect(await violations(filePath, untyped)).toHaveLength(0);
    }
  });
});

function lintStdin(filename: string, source: string) {
  return spawnSync("bunx", ["eslint", "--stdin", "--stdin-filename", filename], {
    cwd: repoRoot,
    encoding: "utf8",
    input: source,
  });
}

describe("ESLint CodeShell package boundary guards", () => {
  it(
    "rejects cross-workspace relative imports in ordinary package source",
    () => {
      const result = lintStdin(
        "packages/server/src/__lint_relative_probe__.ts",
        [
          'export { state } from "../../web/src/index.js";',
          'export type { State } from "../../web/src/index.js";',
          'export async function load() { return import("../../web/src/index.js"); }',
          'export function requireState() { return require("../../web/src/index.js"); }',
        ].join("\n"),
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout.match(/use a declared workspace package entry/g)).toHaveLength(4);
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "allows Web type contracts but rejects Core runtime imports",
    () => {
      const result = lintStdin(
        "packages/web/app/__lint_core_probe__.ts",
        [
          'export type { StreamEvent } from "@cjhyy/code-shell-core";',
          'export { type EngineConfig } from "@cjhyy/code-shell-core/internal";',
          'export { sessionV2 } from "@cjhyy/code-shell-core/session-v2";',
          'export { Engine } from "@cjhyy/code-shell-core";',
          'export async function load() { return import("@cjhyy/code-shell-core/internal"); }',
        ].join("\n"),
      );
      expect(result.status).not.toBe(0);
      const customMessages = result.stdout
        .split("\n")
        .filter((line) => line.includes("custom-rules/codeshell-boundary-imports"));
      expect(customMessages).toHaveLength(2);
      expect(
        customMessages.every((line) =>
          line.includes("web may import core contracts only as types"),
        ),
      ).toBe(true);
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "preserves the reviewed Desktop mobile SPA source entry",
    () => {
      const result = lintStdin(
        "packages/desktop/src/mobile/main.tsx",
        'export { App } from "../../../web/app/App.js";',
      );
      expect(`${result.stdout}\n${result.stderr}`).toBe("\n");
      expect(result.status).toBe(0);
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "allows only the portable Link public contract in Core",
    () => {
      const allowed = lintStdin(
        "packages/core/src/__lint_link_contract_probe__.ts",
        'export { FIGMA_MCP_SERVER_URL } from "@cjhyy/code-shell-link";',
      );
      expect(allowed.status).toBe(0);
      const denied = lintStdin(
        "packages/core/src/__lint_link_private_probe__.ts",
        'export { internal } from "@cjhyy/code-shell-link/internal";',
      );
      expect(denied.status).not.toBe(0);
      expect(denied.stdout).toContain("core source must use relative self-imports");
    },
    LINT_PROBE_TIMEOUT_MS,
  );
  it(
    "keeps optimization lab on the extension contract",
    () => {
      const result = lintStdin(
        "packages/optimization-lab/src/__lint_boundary_probe__.ts",
        'export { mutateJsonFile } from "@cjhyy/code-shell-core/internal";',
      );
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}\n${result.stderr}`).toContain(
        "capability packages must import core through @cjhyy/code-shell-core/extension",
      );
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "rejects host leaks and capability imports outside the extension contract",
    () => {
      const probes = [
        lintStdin(
          "packages/core/src/__lint_boundary_probe__.ts",
          [
            'import "../../tui/src/index";',
            'import "../../host/src/index";',
            "export async function loadTui() {",
            '  return import("@cjhyy/code-shell-tui");',
            "}",
            "",
          ].join("\n"),
        ),
        lintStdin(
          "packages/desktop/src/renderer/__lint_boundary_probe__.tsx",
          [
            'import { PanelAppLifecycleRuntime } from "@cjhyy/code-shell-core/panel-app-runtime";',
            'import { LINK_PROVIDERS } from "@cjhyy/code-shell-link";',
            'import { createCodingCapability } from "@cjhyy/code-shell-capability-coding";',
            "export const runtime = PanelAppLifecycleRuntime;",
            "export const leaks = [LINK_PROVIDERS, createCodingCapability];",
            "export async function loadCore() {",
            '  return import("@cjhyy/code-shell-core/browser/not-reviewed");',
            "}",
            "",
          ].join("\n"),
        ),
        lintStdin(
          "packages/coding/src/__lint_boundary_probe__.ts",
          [
            'import { Engine } from "@cjhyy/code-shell-core";',
            "export const marker = Engine;",
            "",
          ].join("\n"),
        ),
        lintStdin(
          "packages/pet/src/__lint_boundary_probe__.ts",
          ['export { WorkerBridgeCore } from "@cjhyy/code-shell-server";', ""].join("\n"),
        ),
      ];
      const output = probes.map((result) => `${result.stdout}\n${result.stderr}`).join("\n");

      for (const result of probes) expect(result.status).not.toBe(0);
      expect(output).toContain("core must not import tui");
      expect(output).toContain("renderer must not import codeshell packages at runtime");
      expect(output).toContain(
        "renderer may runtime-import only reviewed core browser entry points",
      );
      expect(output).toContain(
        "capability packages must import core through @cjhyy/code-shell-core/extension",
      );
      expect(output).toContain(
        "capability packages must not depend on another CodeShell product or host package",
      );
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "keeps extracted host services independent of Desktop and Electron",
    () => {
      const host = "@cjhyy/code-shell-core/extension/host";
      const allowed = [
        ["packages/coding/src/external-runtimes/host/__probe__.ts", host, "canonicalKey"],
        ["packages/pet/src/host/__probe__.ts", host, "canonicalKey"],
        ["packages/pet/src/browser/__probe__.ts", "@cjhyy/code-shell-core/browser/session", "x"],
      ].map(([file, from, name]) => lintStdin(file!, `export { ${name} } from "${from}";\n`));
      for (const result of allowed) {
        expect(`${result.stdout}\n${result.stderr}`).toBe("\n");
        expect(result.status).toBe(0);
      }
      const desktop = "must not import packages/desktop or Electron";
      const denied = [
        ["packages/coding/src/__probe__.ts", host, "must import core through"],
        ["packages/pet/src/__probe__.ts", host, "must import core through"],
        ["packages/coding/src/external-runtimes/host/__probe__.ts", "electron", desktop],
        ["packages/pet/src/host/__probe__.test.ts", "electron", desktop],
        ["packages/pet/src/host/__probe__.ts", "../../../desktop/src/main/index.js", desktop],
        ["packages/pet/src/host/__probe__.test.ts", "../../../desktop/src/main/index.js", desktop],
        [
          "packages/pet/src/browser/__probe__.ts",
          "node:path",
          "pet/browser is loaded by renderers",
        ],
        ["packages/pet/src/browser/__probe__.ts", "../index.js", "pet/browser is loaded by"],
      ].map(([file, from, message]) => ({
        message: message!,
        result: lintStdin(file!, `export { x } from "${from}";\n`),
      }));
      for (const { result, message } of denied) {
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain(message);
      }
    },
    LINT_PROBE_TIMEOUT_MS * 3,
  );

  it(
    "allows the exact reviewed browser-safe core entry in the renderer",
    () => {
      const result = lintStdin(
        "packages/desktop/src/renderer/__lint_boundary_browser_safe_probe__.tsx",
        [
          'import { PanelAppLifecycleRuntime } from "@cjhyy/code-shell-core/browser/panel-app-runtime";',
          'import { mobile } from "@cjhyy/code-shell-web";',
          'export { SessionClient } from "@cjhyy/code-shell-session-client";',
          'import type { StreamEvent } from "@cjhyy/code-shell-core";',
          "export const runtime = new PanelAppLifecycleRuntime<unknown, Record<string, unknown>>();",
          "export const translations = mobile;",
          "export type RendererStreamEvent = StreamEvent;",
          "",
        ].join("\n"),
      );

      expect(`${result.stdout}\n${result.stderr}`).toBe("\n");
      expect(result.status).toBe(0);
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "rejects Session client internals by both package and relative paths",
    () => {
      for (const specifier of [
        "@cjhyy/code-shell-session-client/dist/index.js",
        "../../../session-client/src/index.js",
      ]) {
        const result = lintStdin(
          "packages/desktop/src/renderer/__lint_session_probe__.ts",
          `export { SessionClient } from "${specifier}";`,
        );
        expect(result.status).not.toBe(0);
        expect(result.stdout).toContain("renderer must not import codeshell packages at runtime");
      }
    },
    LINT_PROBE_TIMEOUT_MS,
  );

  it(
    "enforces the TUI renderer runtime-safety rules",
    () => {
      const result = lintStdin(
        "packages/tui/src/render/__lint_runtime_probe__.ts",
        [
          'import * as fs from "node:fs";',
          'import { readFileSync as readDirect } from "node:fs";',
          'const fakeFs = { readFileSync() { return "safe"; } };',
          "const env = process.env.RUNTIME_PROBE;",
          "const cwd = process.cwd();",
          'readDirect("probe", "utf8");',
          'fs.readFileSync("probe", "utf8");',
          'void import("./probe.js");',
          "process.exit(1);",
          "export function callUnrelatedMethod() { return fakeFs.readFileSync(); }",
          "export { env, cwd };",
          "",
        ].join("\n"),
      );
      const output = `${result.stdout}\n${result.stderr}`;

      expect(result.status).not.toBe(0);
      expect(output).toContain("avoid synchronous filesystem I/O");
      expect(output.split("avoid synchronous filesystem I/O")).toHaveLength(3);
      expect(output).toContain("read process.env inside a function");
      expect(output).toContain("use the injected workspace cwd");
      expect(output).toContain("move dynamic import inside a function");
      expect(output).toContain("set exitCode or use the host exit seam");
      expect(output).toContain("move module initialization behind a seam");
    },
    LINT_PROBE_TIMEOUT_MS,
  );
});
