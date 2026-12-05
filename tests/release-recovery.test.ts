import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { parse, stringify } from "yaml";
import { join } from "node:path";
import { createRequire } from "node:module";

const { validateReleaseRecovery, collectReleaseAssets } = createRequire(import.meta.url)(
  "../scripts/validate-release-recovery.cjs",
);
const sha = "a".repeat(40);

function sourceFixture() {
  const run = {
    path: ".github/workflows/release.yml",
    event: "push",
    head_branch: "v0.9.7",
    head_sha: sha,
    status: "completed",
    head_repository: { full_name: "owner/repo" },
  };
  const jobs = [
    "verify tag matches package versions",
    "package release smoke (nine tarballs)",
    "package (ubuntu-latest)",
    "package (macos-latest)",
    "package (windows-latest)",
  ].map((name) => ({ name, status: "completed", conclusion: "success" }));
  const artifacts = ["codeshell-linux", "codeshell-mac", "codeshell-windows"].map(
    (name, index) => ({
      name,
      id: index + 1,
      expired: false,
      size_in_bytes: 1,
    }),
  );
  const reference = { object: { type: "commit", sha } };
  const github = {
    rest: {
      actions: {
        getWorkflowRun: async () => ({ data: run }),
        listJobsForWorkflowRun: "jobs",
        listWorkflowRunArtifacts: "artifacts",
      },
      git: {
        getRef: async () => ({ data: reference }),
        getTag: async () => ({ data: { object: { type: "commit", sha } } }),
      },
    },
    paginate: async (method: string) => (method === "jobs" ? jobs : artifacts),
  };
  return {
    run,
    jobs,
    artifacts,
    reference,
    validate: (input: Record<string, string> = {}) =>
      validateReleaseRecovery({
        github,
        context: { repo: { owner: "owner", repo: "repo" } },
        tag: "v0.9.7",
        sourceRunId: "123",
        ...input,
      }),
  };
}

describe("release recovery source gate", () => {
  test("rejects malformed tags and run IDs before querying the source", async () => {
    const fixture = sourceFixture();
    await expect(fixture.validate({ tag: "v0.9.7; echo bad" })).rejects.toThrow(
      "Invalid release tag",
    );
    await expect(fixture.validate({ sourceRunId: "../123" })).rejects.toThrow(
      "Invalid source run ID",
    );
  });
  test("accepts an original verified run, including annotated tags", async () => {
    const fixture = sourceFixture();
    expect(await fixture.validate()).toEqual({ sha, artifactIds: "1,2,3" });
    fixture.reference.object.type = "tag";
    expect((await fixture.validate()).sha).toBe(sha);
  });
  test("recovers earlier ten-package tags but refuses duplicate smoke gates", async () => {
    const fixture = sourceFixture();
    fixture.jobs[1]!.name = "package release smoke (ten tarballs)";
    expect(await fixture.validate()).toEqual({ sha, artifactIds: "1,2,3" });
    fixture.jobs.push({
      name: "package release smoke (nine tarballs)",
      status: "completed",
      conclusion: "success",
    });
    await expect(fixture.validate()).rejects.toThrow("Source prerequisite did not succeed");
  });
  test("accepts the pinned Windows runner but rejects duplicate or failed Windows builds", async () => {
    const fixture = sourceFixture();
    fixture.jobs[4]!.name = "package (windows-2022)";
    expect(await fixture.validate()).toEqual({ sha, artifactIds: "1,2,3" });
    fixture.jobs[4]!.conclusion = "failure";
    await expect(fixture.validate()).rejects.toThrow("Source prerequisite did not succeed");
    fixture.jobs[4]!.conclusion = "success";
    fixture.jobs.push({
      name: "package (windows-latest)",
      status: "completed",
      conclusion: "success",
    });
    await expect(fixture.validate()).rejects.toThrow("Source prerequisite did not succeed");
  });
  test("requires the original macOS notarization check from the first Developer ID release", async () => {
    const fixture = sourceFixture();
    const validateTag = (tag: string) => {
      fixture.run.head_branch = tag;
      return fixture.validate({ tag });
    };
    expect((await validateTag("v0.12.0-rc.5")).sha).toBe(sha);
    for (const tag of ["v0.12.0-rc.6", "v0.12.0-rc.10", "v0.12.0", "v0.13.0-beta.1"]) {
      await expect(validateTag(tag)).rejects.toThrow("Developer ID and notarization");
    }
    const check = {
      name: "verify Developer ID and notarization",
      status: "completed",
      conclusion: "skipped",
    };
    Object.assign(fixture.jobs[3]!, { steps: [check] });
    await expect(validateTag("v0.12.0")).rejects.toThrow("Developer ID and notarization");
    check.conclusion = "success";
    expect((await validateTag("v0.12.0")).sha).toBe(sha);
  });
  test("rejects moved tags and runs from another event or repository", async () => {
    for (const mutate of [
      (f: ReturnType<typeof sourceFixture>) => {
        f.run.head_sha = "b".repeat(40);
      },
      (f: ReturnType<typeof sourceFixture>) => {
        f.run.event = "workflow_dispatch";
      },
      (f: ReturnType<typeof sourceFixture>) => {
        f.run.head_repository.full_name = "fork/repo";
      },
    ]) {
      const fixture = sourceFixture();
      mutate(fixture);
      await expect(fixture.validate()).rejects.toThrow();
    }
  });
  test("requires every successful gate and every retained installer artifact", async () => {
    for (let index = 0; index < 5; index += 1) {
      const fixture = sourceFixture();
      fixture.jobs[index]!.conclusion = "failure";
      await expect(fixture.validate()).rejects.toThrow("Source prerequisite did not succeed");
    }
    const fixture = sourceFixture();
    fixture.artifacts[1]!.expired = true;
    await expect(fixture.validate()).rejects.toThrow("Source artifact");
  });
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

test("release assets require matching updater versions and unique installer names", () => {
  const directory = mkdtempSync(join(tmpdir(), "release-recovery-"));
  directories.push(directory);
  for (const [platform, metadata, installer] of [
    ["linux", "latest-linux.yml", "code-shell-0.9.7.AppImage"],
    ["mac", "latest-mac.yml", "code-shell-0.9.7-arm64.dmg"],
    ["windows", "latest.yml", "code-shell-Setup-0.9.7.exe"],
  ]) {
    const path = join(directory, `codeshell-${platform}`);
    mkdirSync(path);
    writeFileSync(join(path, metadata!), "version: 0.9.7\n");
    writeFileSync(join(path, installer!), "fixture");
    writeFileSync(join(path, "builder-debug.yml"), "ignored");
  }
  expect(collectReleaseAssets(directory, "0.9.7")).toHaveLength(6);
  expect(() => collectReleaseAssets(directory, "0.9.8")).toThrow("Updater version");
  const wrongVersion = join(directory, "codeshell-mac", "code-shell-0.9.70.dmg");
  writeFileSync(wrongVersion, "wrong version");
  expect(() => collectReleaseAssets(directory, "0.9.7")).toThrow("filename does not match");
  rmSync(wrongVersion);
  writeFileSync(join(directory, "codeshell-mac", "code-shell-Setup-0.9.7.exe"), "duplicate");
  expect(() => collectReleaseAssets(directory, "0.9.7")).toThrow("Duplicate release asset");
});

const { prepareMacManifest } = createRequire(import.meta.url)(
  "../scripts/mac-release-manifest.cjs",
);
const candidate = "0.12.0-rc.1";

function candidateArtifacts(version = candidate) {
  const directory = mkdtempSync(join(tmpdir(), "release-mac-floor-"));
  directories.push(directory);
  for (const [os, installer, metadata] of [
    ["windows", `code-shell-Setup-${version}.exe`, "latest.yml"],
    ["linux", `code-shell-${version}.AppImage`, "latest-linux.yml"],
  ]) {
    const path = join(directory, `codeshell-${os}`);
    mkdirSync(path);
    writeFileSync(join(path, installer!), "package");
    writeFileSync(join(path, metadata!), stringify({ version }));
  }
  const mac = join(directory, "codeshell-mac");
  mkdirSync(mac);
  const files = ["-arm64", ""].map((suffix) => {
    const url = `code-shell-${version}${suffix}-mac.zip`;
    const bytes = Buffer.from(url);
    writeFileSync(join(mac, url), bytes);
    return {
      url,
      size: bytes.length,
      sha512: createHash("sha512").update(bytes).digest("base64"),
    };
  });
  const manifest = join(mac, "latest-mac.yml");
  writeFileSync(
    manifest,
    stringify({
      version,
      files,
      path: files[0]!.url,
      sha512: files[0]!.sha512,
    }),
  );
  return { directory, mac, manifest };
}

test("0.12 mac manifests are finalized idempotently and recovery checks the retained ZIPs", () => {
  const { directory, mac, manifest } = candidateArtifacts();
  expect(() => collectReleaseAssets(directory, candidate)).toThrow("minimumSystemVersion");
  prepareMacManifest(mac, candidate);
  const finalized = readFileSync(manifest, "utf8");
  expect(parse(finalized).minimumSystemVersion).toBe("22.6.0");
  prepareMacManifest(mac, candidate);
  expect(readFileSync(manifest, "utf8")).toBe(finalized);
  expect(collectReleaseAssets(directory, candidate)).toContain(manifest);
  for (const invalid of [
    finalized + 'minimumSystemVersion: "22.6.0"\n',
    finalized.replace("22.6.0", "13.5"),
    finalized.replace("22.6.0", "invalid"),
  ]) {
    writeFileSync(manifest, invalid);
    expect(() => collectReleaseAssets(directory, candidate)).toThrow();
    expect(() => prepareMacManifest(mac, candidate)).toThrow();
  }
  const data = parse(finalized);
  writeFileSync(manifest, stringify({ ...data, files: data.files.slice(0, 1) }));
  expect(() => collectReleaseAssets(directory, candidate)).toThrow("architecture ZIPs");
  writeFileSync(manifest, stringify({ ...data, path: "other.zip" }));
  expect(() => collectReleaseAssets(directory, candidate)).toThrow("primary ZIP");
  writeFileSync(manifest, finalized);
  writeFileSync(join(mac, data.files[1].url), Buffer.alloc(data.files[1].size));
  expect(() => collectReleaseAssets(directory, candidate)).toThrow("SHA-512");
});

test("0.11 updater selects the stable or RC GitHub release and enforces the Darwin floor", async () => {
  const { mac, manifest } = candidateArtifacts();
  prepareMacManifest(mac, candidate);
  const legacy = createRequire(import.meta.url);
  expect(legacy("electron-updater-0-11/package.json").version).toBe("6.8.3");
  const { AppUpdater } = legacy("electron-updater-0-11/out/AppUpdater");
  const { GitHubProvider } = legacy("electron-updater-0-11/out/providers/GitHubProvider");
  const os = legacy("node:os");
  const base = "/cjhyy/codeshell/releases";
  const stable = "0.10.1";
  const releases = (versions: string[]) =>
    "<feed>" +
    versions
      .map((v) => `<entry><title>${v}</title><link href="${base}/tag/v${v}"/></entry>`)
      .join("") +
    "</feed>";
  async function check(currentVersion: string, latest: string) {
    const requests: string[] = [];
    const provider = new GitHubProvider(
      { owner: "cjhyy", repo: "codeshell" },
      { currentVersion, allowPrerelease: currentVersion.includes("-") },
      {
        platform: "darwin",
        executor: {
          async request({ path }: { path: string }) {
            requests.push(path);
            if (path === `${base}.atom`) return releases([candidate, latest]);
            if (path === `${base}/latest`) return JSON.stringify({ tag_name: `v${latest}` });
            if (path.endsWith("/rc-mac.yml")) throw new Error("fixture: rc manifest absent");
            if (path === `${base}/download/v${candidate}/latest-mac.yml`)
              return readFileSync(manifest, "utf8");
            if (path === `${base}/download/v${latest}/latest-mac.yml`) {
              return stringify({
                version: latest,
                minimumSystemVersion: latest === stable ? undefined : "22.6.0",
              });
            }
            throw new Error(`Unexpected fixture request: ${path}`);
          },
        },
      },
    );
    const info = await provider.getLatestVersion();
    return { info, requests };
  }
  const rc = await check("0.11.0-rc.8", stable);
  expect(rc.info.version).toBe(candidate);
  expect(rc.requests.slice(-2)).toEqual([
    `${base}/download/v${candidate}/rc-mac.yml`,
    `${base}/download/v${candidate}/latest-mac.yml`,
  ]);
  expect((await check(stable, stable)).info.version).toBe(stable);
  const ga = await check(stable, "0.12.0");
  expect(ga.info.version).toBe("0.12.0");
  const release = os.release;
  try {
    for (const info of [rc.info, ga.info]) {
      for (const [darwin, supported] of [
        ["21.6.0", false],
        ["22.5.0", false],
        ["22.6.0", true],
        ["23.0.0", true],
      ]) {
        os.release = () => darwin;
        expect(
          AppUpdater.prototype.checkIfUpdateSupported.call({ _logger: { info() {} } }, info),
        ).toBe(supported);
      }
    }
  } finally {
    os.release = release;
  }
});
