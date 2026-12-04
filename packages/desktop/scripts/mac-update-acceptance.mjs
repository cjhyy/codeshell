import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const identifier = 'identifier "com.cjhyy.codeshell"';
const developerId =
  identifier +
  ' and anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "TLXPA46K3F"';

export function macArchiveName(version, arch) {
  assert.ok(arch === "arm64" || arch === "x64");
  return `code-shell-${version}${arch === "arm64" ? "-arm64" : ""}-mac.zip`;
}

async function verifyVersion(bundle, version) {
  const { stdout } = await run("/usr/libexec/PlistBuddy", [
    "-c",
    "Print :CFBundleShortVersionString",
    join(bundle, "Contents/Info.plist"),
  ]);
  assert.equal(stdout.trim(), version);
}

export async function verifyMacTarget(bundle, version) {
  await verifyVersion(bundle, version);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=" + developerId, bundle]);
  await run("/usr/sbin/spctl", ["--assess", "--type", "execute", bundle]);
}

export async function unpackMacUpdate({
  root,
  sourceZip,
  targetZip,
  source,
  target,
  signedSource,
}) {
  const installed = join(root, "installation");
  const expected = join(root, "expected");
  for (const [dir, file] of [
    [installed, sourceZip],
    [expected, targetZip],
  ]) {
    await mkdir(dir);
    await run("/usr/bin/ditto", ["-x", "-k", file, dir], { timeout: 150_000 });
  }
  const bundle = join(installed, "code-shell.app");
  const candidate = join(expected, "code-shell.app");
  await verifyVersion(bundle, source);
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=" + identifier, bundle]);
  if (signedSource) await verifyMacTarget(bundle, source);
  await verifyMacTarget(candidate, target);
  const inspected = await run("/usr/bin/codesign", ["-d", "-r-", bundle]);
  const requirement = (inspected.stdout + "\n" + inspected.stderr)
    .split(/\r?\n/)
    .find((line) => line.startsWith("designated => "))
    ?.slice("designated => ".length);
  assert.ok(requirement);
  let compatible = true;
  try {
    await run("/usr/bin/codesign", ["--verify", "-R=" + requirement, candidate]);
  } catch (error) {
    // A damaged candidate, missing executable, or Gatekeeper failure is never a migration pass.
    if (error.code !== 3 || !/failed to satisfy specified code requirement/i.test(error.stderr))
      throw error;
    compatible = false;
  }
  return { bundle, candidate, compatible, requirement };
}

export async function installVerifiedMacCopy(mac, root) {
  // The stock client has stopped. Both app bundles live inside this job's fresh directory.
  await rename(mac.bundle, join(root, "old-code-shell.app"));
  await rename(mac.candidate, mac.bundle);
}

export async function readMacReleaseBuild(runId) {
  assert.match(runId, /^[1-9]\d*$/);
  const { stdout } = await run("gh", ["api", "repos/cjhyy/codeshell/actions/runs/" + runId]);
  const build = JSON.parse(stdout);
  assert.equal(build.path, ".github/workflows/release.yml");
  assert.equal(build.head_repository?.full_name, "cjhyy/codeshell");
  assert.ok(["push", "workflow_dispatch"].includes(build.event));
  assert.equal(build.conclusion, "success");
  assert.match(build.head_sha, /^[a-f0-9]{40}$/);
  return { runId, commit: build.head_sha };
}
