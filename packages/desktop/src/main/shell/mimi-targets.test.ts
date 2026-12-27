import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { resolveNoRepoCwd } from "@cjhyy/code-shell-core/internal";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { mimiExecutionDirectory } from "./mimi-targets.js";

let root: string;
let settings: string;
let restoreHome: () => void;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-mimi-targets-")));
  restoreHome = setTestHome(root);
  settings = join(root, ".code-shell", "settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  mkdirSync(resolveNoRepoCwd(), { recursive: true });
});
afterEach(() => {
  restoreHome();
  rmSync(root, { recursive: true, force: true });
});

const delegate = (callBusiness: () => Promise<unknown>) =>
  mimiExecutionDirectory(
    { callBusiness } as Parameters<typeof mimiExecutionDirectory>[0],
    new SessionManager(),
    async () => [],
    resolveNoRepoCwd(),
  )
    .resolve(
      {
        workspacePath: null,
        clientMessageId: "mimi-one",
        task: "fix the build",
        executionTarget: { kind: "runtime", id: "native" },
      },
      "s-mimi-target",
    )
    .then(
      () => "started",
      (error: Error) => error.message,
    );

test("work that names a runtime says which settings file is damaged", async () => {
  writeFileSync(settings, '{ "apiKey": "example-secret"');
  const reason = await delegate(async () => []);
  expect(reason).toContain("当前项目的模型目录或权限不可用");
  expect(reason).toContain(`${settings} is damaged`);
  expect(reason).not.toContain("example-secret");

  // The Host reports the same file as text, and any other failure stays general.
  writeFileSync(settings, "{}");
  const host = (message: string) => delegate(() => Promise.reject(new Error(message)));
  expect(await host(`DamagedFileError: ${settings} is damaged: not an object (-32603)`)).toContain(
    `${settings} is damaged`,
  );
  expect(await host("connect ENOENT /private/socket")).toBe("当前项目的模型目录或权限不可用。");
});
