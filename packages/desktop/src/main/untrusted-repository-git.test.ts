import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";
import {
  fixtureGit,
  fixtureRepository,
  PROGRAM_SETTINGS,
  repositoryNamingProgram,
} from "../../../../tests/helpers/repository-programs.js";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { desktopFileRpc, FileRpcPort } from "./desktop-host/__fixtures__/workspace-file-rpc.js";
import { stashAndSwitchGitBranch, switchGitBranch } from "./git-services.js";
import { registerProjectSettingsTrust } from "./project-settings-trust.js";
import { __resetProjectStoreForTest, getProjectStore } from "./project-store.js";
import { ReviewService } from "./review-service.js";
import { __setTrustFileForTest, setTrust } from "./trust-store.js";

/** What the Desktop host reads of a folder as soon as it is selected, whatever the user decides. */
describe.skipIf(process.platform === "win32")("Git reads in a project nobody trusted", () => {
  const workingTree = { kind: "working", mode: "all" } as const;
  let root: string;
  let restoreHome: () => void;
  let port: FileRpcPort;
  let rpc: (method: string, params: Record<string, unknown>) => Promise<any>;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "untrusted-repository-")));
    restoreHome = setTestHome(join(root, "home"));
    __setTrustFileForTest(null);
    __resetProjectStoreForTest();
    registerProjectSettingsTrust();
    port = new FileRpcPort();
    const host = desktopFileRpc(port);
    await host.rpc("initialize", { protocolVersions: ["2.0"] });
    rpc = async (method, params) => {
      const reply = await host.rpc(method, params);
      if ("error" in reply) throw new Error(JSON.stringify(reply.error));
      return reply.result;
    };
  });

  afterEach(() => {
    port.close();
    setProjectTrustResolver(null);
    __resetProjectStoreForTest();
    restoreHome();
    __setTrustFileForTest(null);
    rmSync(root, { recursive: true, force: true });
  });

  const review = (...folders: string[]) =>
    new ReviewService({
      resolveWorkspace: async () => ({
        projectId: null,
        mainRootId: "0",
        roots: folders.map((path, index) => ({
          id: String(index),
          path,
          role: index ? ("secondary" as const) : ("primary" as const),
        })),
      }),
    });

  /** The answers, and which of the reads started the repository's program. */
  async function readAll(projectId: string, directory: string, ran: () => boolean) {
    const started: string[] = [];
    const read = async <T>(name: string, answer: Promise<T>): Promise<T> => {
      const value = await answer;
      if (ran()) started.push(name);
      return value;
    };
    const service = review(directory);
    return {
      status: await read("status", rpc("git/projectStatus", { projectId })),
      found: await read("file search", rpc("files/searchProject", { projectId, query: "new" })),
      reviewStatus: await read("review status", service.getStatus("session")),
      changes: await read("review", service.getDiff("session", workingTree)),
      started,
    };
  }

  for (const setting of PROGRAM_SETTINGS)
    test(`${setting} starts nothing until the project is trusted`, async () => {
      const { directory, ran } = repositoryNamingProgram(join(root, "project"), setting);
      const { id } = await getProjectStore().createFromPath(directory);
      const changed = [
        { code: " M", path: "notes.txt" },
        { code: "??", path: "new.md" },
      ];

      for (const decision of ["unknown", "untrusted"] as const) {
        if (decision === "untrusted") await setTrust(directory, decision);
        const read = await readAll(id, directory, ran);
        expect(read.started).toEqual([]);
        expect(read.found).toMatchObject([{ path: "new.md" }]);
        const { status, reviewStatus, changes } = read;
        if (setting === "a submodule") {
          // Only the submodule's own settings name the program, so only its files stay unread.
          expect(status).toEqual({ branch: "main", entries: changed, clean: false });
          expect(reviewStatus.repositories[0]!.entries).toMatchObject(changed);
          expect(changes.repositories[0]!.diff).toContain("+other");
          continue;
        }
        expect(status).toEqual({ branch: "main", entries: [], clean: false, needsTrust: true });
        for (const { repositories, errors } of [reviewStatus, changes]) {
          expect(repositories).toEqual([]);
          expect(errors).toMatchObject([{ repoRoot: directory, needsTrust: true }]);
        }
      }

      await setTrust(directory, "trusted");
      const { status, changes, started } = await readAll(id, directory, ran);
      expect(started).toContain("status");
      expect(started).toContain("review");
      expect(status.entries).toEqual(
        setting === "a submodule" ? [{ code: " M", path: "module" }, ...changed] : changed,
      );
      expect(changes.repositories[0]!.diff).toContain("+other");
    });

  test("a project's other folders follow its main one until they have a decision", async () => {
    const main = fixtureRepository(join(root, "main"));
    const { directory, ran } = repositoryNamingProgram(join(root, "other"), "a file monitor");
    const { id } = await getProjectStore().createFromPath(main);
    await getProjectStore().addRoot(id, directory);
    const withheld = async () => {
      const { errors } = await review(main, directory).getDiff("session", workingTree);
      return errors.filter(({ needsTrust }) => needsTrust).map(({ repoRoot }) => repoRoot);
    };

    expect(await withheld()).toEqual([directory]);
    expect(ran()).toBe(false);
    await setTrust(main, "trusted");
    expect(await withheld()).toEqual([]);
    expect(ran()).toBe(true);
    await rpc("files/searchProject", { projectId: id, query: "new" });
    expect(ran()).toBe(true);
    await setTrust(directory, "untrusted");
    expect(await withheld()).toEqual([directory]);
    expect(ran()).toBe(false);
  });

  test("history needs no decision, and a branch switch does", async () => {
    const { directory, program, ran } = repositoryNamingProgram(
      join(root, "project"),
      "a content filter",
    );
    for (const setting of ["diff.external", "diff.mark.textconv", "gpg.program"])
      fixtureGit(directory, "config", setting, program);
    fixtureGit(directory, "branch", "next");

    const service = review(directory);
    expect(await service.getRecentCommits("session")).toMatchObject([{ subject: "first" }]);
    const committed = await service.getDiff("session", { kind: "committed" });
    expect(committed.repositories[0]!.diff).toContain("+first");
    await expect(switchGitBranch(directory, "next")).rejects.toThrow("Trust the project");
    await expect(stashAndSwitchGitBranch(directory, "next")).rejects.toThrow("Trust the project");
    expect(ran()).toBe(false);
    expect(fixtureGit(directory, "stash", "list")).toBe("");

    await setTrust(directory, "trusted");
    expect(await switchGitBranch(directory, "next")).toMatchObject({ current: "next" });
  });

  test("a clone is read as before", async () => {
    const origin = fixtureRepository(join(root, "origin"));
    const directory = join(root, "clone");
    fixtureGit(root, "clone", "--quiet", origin, directory);
    const { id } = await getProjectStore().createFromPath(directory);
    const status = () => rpc("git/projectStatus", { projectId: id });
    expect(await status()).toEqual({ branch: "main", entries: [], clean: true });
    writeFileSync(join(directory, "new.md"), "new\n");
    expect(await status()).toEqual({
      branch: "main",
      entries: [{ code: "??", path: "new.md" }],
      clean: false,
    });
    const { repositories, errors } = await review(directory).getDiff("session", workingTree);
    expect(errors).toEqual([]);
    expect(repositories[0]!.diff).toContain('+++ "b/new.md"');
  });
});
