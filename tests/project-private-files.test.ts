import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PlaintextCipher } from "../packages/core/src/credentials/cipher.js";
import { CredentialStore } from "../packages/core/src/credentials/store.js";
import {
  inspectProjectSettingsRecovery,
  repairProjectSettings,
} from "../packages/core/src/settings/recovery.js";
import {
  credentialFileCommand,
  type CredentialFileSnapshot,
} from "../packages/core/src/storage/credential-files.js";
import type { ToolContext } from "../packages/core/src/tool-system/context.js";
import { enforcePathPolicyWithApproval } from "../packages/core/src/tool-system/path-policy.js";
import { InteractiveApprovalBackend } from "../packages/core/src/tool-system/permission.js";

const credential = {
  id: "fixture",
  type: "token" as const,
  label: "Fixture",
  secret: "not-a-real-secret",
};

let root: string;
let cwd: string;

const inProject = (name: string) => join(cwd, ".code-shell", name);

function write(name: string, content: string): void {
  mkdirSync(dirname(inProject(name)), { recursive: true });
  writeFileSync(inProject(name), content);
}

const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "project-private-files-")));
  cwd = join(root, "project");
  mkdirSync(cwd);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const saveCredential = () =>
  new CredentialStore(cwd, new PlaintextCipher()).save("project", credential);

/** Every way in which a credential or a choice of one person is saved for a project. */
const saves: [string, string, () => unknown][] = [
  ["a credential", "credentials.json", saveCredential],
  [
    "a credential from the desktop",
    "credentials.json",
    () => {
      const address = { scope: "project", cwd };
      const read = credentialFileCommand(undefined, "credentials/read", address);
      return credentialFileCommand(undefined, "credentials/commit", {
        ...address,
        expectedRevision: (read as CredentialFileSnapshot).revision,
        file: { version: 1, credentials: [credential] },
      });
    },
  ],
  [
    "a tool that is always allowed",
    "settings.local.json",
    () => {
      const backend = new InteractiveApprovalBackend();
      backend.setSessionContext("fixture", { cwd, onProjectRules() {} });
      backend.setPromptFn(async () => ({ approved: true, scope: "project" }));
      return backend.requestApproval({
        sessionId: "fixture",
        toolName: "Bash",
        args: { command: "curl https://fixture.invalid" },
        description: "",
        riskLevel: "medium",
      });
    },
  ],
  [
    "a folder that is always allowed",
    "settings.local.json",
    () => {
      const askUser = async () => "本目录本项目允许";
      const context = { cwd, sessionId: "fixture", askUser } as unknown as ToolContext;
      return enforcePathPolicyWithApproval(join(root, "outside.txt"), "write", context);
    },
  ],
  [
    "repaired local settings",
    "settings.local.json",
    () => {
      const candidatePath = join(root, "candidate.json");
      writeFileSync(candidatePath, "{}");
      const { revision, candidate } = inspectProjectSettingsRecovery({
        cwd,
        scope: "local",
        candidatePath,
      });
      return repairProjectSettings({
        cwd,
        scope: "local",
        candidatePath,
        expectedRevision: revision,
        candidateSha256: candidate!.sha256,
      });
    },
  ],
];

describe.each(saves)("saving %s for a project", (_what, file, save) => {
  test("keeps it out of the repository, and nothing else", async () => {
    git("init", "-q");
    write("settings.json", "{}\n");
    write("skills/review/SKILL.md", "# Review\n");

    await save();

    expect(existsSync(inProject(file))).toBe(true);
    const untracked = git("status", "--porcelain", "--untracked-files=all").trim().split("\n");
    expect(untracked).toEqual([
      "?? .code-shell/.gitignore",
      "?? .code-shell/settings.json",
      "?? .code-shell/skills/review/SKILL.md",
    ]);
  });

  test("leaves a rule of the project as it is", async () => {
    write(".gitignore", "# only a comment");

    await save();

    expect(existsSync(inProject(file))).toBe(true);
    expect(readFileSync(inProject(".gitignore"), "utf8")).toBe("# only a comment");
  });
});

test.skipIf(process.platform === "win32")("a credential is saved where no rule can be", () => {
  mkdirSync(join(cwd, ".code-shell"));
  symlinkSync(join(root, "elsewhere"), inProject(".gitignore"));

  saveCredential();

  expect(existsSync(inProject("credentials.json"))).toBe(true);
  expect(existsSync(join(root, "elsewhere"))).toBe(false);
});
