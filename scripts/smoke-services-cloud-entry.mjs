// Independent package installation; no product or verifier symlinks to workspace modules.
// Build server dependencies first. Optional --docker builds the services runtime image
// and exercises two real project containers, Agent/Panel output and restart isolation.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [sourceArg, ...options] = process.argv.slice(2);
let docker = false;
let outputArg;
let panelsArg;
let speechBundle;
for (let i = 0; i < options.length; i++) {
  if (options[i] === "--docker" && !docker) docker = true;
  else if (["--output", "--panels", "--speech-bundle"].includes(options[i])) {
    const key = options[i];
    const value = options[++i];
    assert.ok(value && !value.startsWith("--"), `${key} needs a path`);
    if (key === "--output") {
      assert.equal(outputArg, undefined);
      outputArg = value;
    } else if (key === "--speech-bundle") {
      assert.equal(speechBundle, undefined);
      speechBundle = resolve(value);
    } else {
      assert.equal(panelsArg, undefined);
      panelsArg = resolve(value);
    }
  } else throw new Error(`Unknown or repeated option: ${options[i]}`);
}
if (!sourceArg || (outputArg && !docker))
  throw new Error(
    "Usage: node scripts/smoke-services-cloud-entry.mjs /path/to/codeshell-services [--panels /clean/panel-checkout] [--docker [--output /new/candidate-directory]]",
  );
assert.ok(!speechBundle || (docker && panelsArg), "--speech-bundle requires --docker and --panels");
const source = resolve(sourceArg);
const root = await realpath(await mkdtemp(join(tmpdir(), "codeshell-services-packaged-")));
const stage = join(root, "stage");
const installed = join(root, "relocated");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
let imageId;
const images = [];
let provenance;
let sourceFiles;
let panelInventory;
let completed = false;

function run(command, args, cwd, env = process.env, capture = false, input, onOutput) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [
        input === undefined ? (capture ? "ignore" : "inherit") : "pipe",
        capture ? "pipe" : "inherit",
        capture ? "pipe" : "inherit",
      ],
    });
    let inputError;
    if (input !== undefined) {
      child.stdin.on("error", (error) => {
        inputError = error;
      });
      child.stdin.end(input);
    }
    let output = "";
    let errors = "";
    if (capture)
      child.stdout.on("data", (part) => {
        output += part;
      });
    if (capture)
      child.stderr.on("data", (part) => {
        errors += part;
      });
    let launchError;
    child.once("error", (error) => {
      launchError = error;
    });
    child.once("close", (code) => {
      const failure =
        launchError ??
        (code === 0 && !inputError
          ? undefined
          : (inputError ??
            new Error(`${command} ${args[0]} failed (${code}): ${errors.slice(-8000)}`)));
      Promise.resolve()
        .then(() => onOutput?.({ code, output }))
        .then(
          () => (failure ? fail(failure) : done(output.trim())),
          (receiptError) =>
            fail(
              failure
                ? new AggregateError(
                    [failure, receiptError],
                    "Command and evidence export failed",
                    {
                      cause: failure,
                    },
                  )
                : receiptError,
            ),
        );
    });
  });
}

try {
  if (outputArg) {
    await assert.rejects(
      lstat(resolve(outputArg)),
      { code: "ENOENT" },
      "Candidate output must not exist",
    );
    provenance = {};
    for (const [name, path] of [
      ["host", repo],
      ["services", source],
    ]) {
      assert.equal(
        await run("git", ["status", "--porcelain"], path, process.env, true),
        "",
        `Candidate export requires a clean ${name} checkout`,
      );
      provenance[name] = await run("git", ["rev-parse", "HEAD"], path, process.env, true);
    }
    sourceFiles = (
      await run(
        "git",
        [
          "ls-files",
          "-z",
          "--",
          "apps",
          "scripts",
          "tests",
          "docs",
          "deploy",
          "README.md",
          "package.json",
          "package-lock.json",
          ".dockerignore",
        ],
        source,
        process.env,
        true,
      )
    )
      .split("\0")
      .filter(Boolean);
  }
  await mkdir(stage);
  for (const path of sourceFiles ?? [
    "apps",
    "scripts",
    "tests",
    "docs",
    "deploy",
    "README.md",
    "package.json",
    "package-lock.json",
    ".dockerignore",
  ]) {
    await mkdir(dirname(join(stage, path)), { recursive: true });
    await cp(join(source, path), join(stage, path), { recursive: true });
  }
  await mkdir(join(stage, "vendor"));
  const workspace = new Map();
  for (const directory of await readdir(join(repo, "packages"))) {
    const path = join(repo, "packages", directory);
    try {
      const manifest = await json(join(path, "package.json"));
      workspace.set(manifest.name, { path, manifest });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const needed = new Set();
  function visit(name) {
    if (needed.has(name)) return;
    const item = workspace.get(name);
    assert.ok(item && !item.manifest.private, `Missing public workspace dependency ${name}`);
    needed.add(name);
    for (const [dependency, range] of Object.entries(item.manifest.dependencies ?? {}))
      if (range.startsWith("workspace:")) visit(dependency);
  }
  visit("@cjhyy/code-shell-server");
  const product = await json(join(stage, "package.json"));
  const inventory = [];
  for (const name of needed) {
    const item = workspace.get(name);
    const output = await run(
      "bun",
      ["pm", "pack", "--ignore-scripts", "--destination", join(stage, "vendor"), "--quiet"],
      item.path,
      process.env,
      true,
    );
    const file = basename(output.split(/\r?\n/).at(-1));
    assert.match(file, /^[a-zA-Z0-9._-]+\.tgz$/);
    product.dependencies[name] = `file:vendor/${file}`;
    inventory.push({
      name,
      version: item.manifest.version,
      file,
      sha256: createHash("sha256")
        .update(await readFile(join(stage, "vendor", file)))
        .digest("hex"),
    });
  }
  await writeFile(join(stage, "package.json"), JSON.stringify(product, null, 2) + "\n");
  await run(
    "npm",
    ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
    stage,
  );
  // Reinstall after relocation: absolute paths and source checkout dependencies must not work.
  await rename(stage, installed);
  await run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], installed);
  for (const name of needed) {
    const path = join(installed, "node_modules", name);
    assert.equal(
      await realpath(path),
      (await realpath(installed)) + `/node_modules/${name}`,
      `${name} must be installed bytes, not a workspace link`,
    );
    const manifest = await json(join(path, "package.json"));
    assert.equal(manifest.version, workspace.get(name).manifest.version);
    for (const range of Object.values(manifest.dependencies ?? {}))
      assert.ok(
        !range.startsWith("workspace:") && !range.startsWith("file:"),
        "Packed dependency must use its release version",
      );
  }
  const lock = await json(join(installed, "package-lock.json"));
  for (const [path, item] of Object.entries(lock.packages)) {
    // Match the installed package itself, including nested Host copies.
    if (/(?:^|\/)node_modules\/@cjhyy\/[^/]+$/.test(path)) {
      assert.ok(!item.link, `Unexpected package link: ${path}`);
      assert.ok(
        !item.resolved || item.resolved.startsWith("file:vendor/"),
        `Unexpected registry Host fallback: ${path}`,
      );
    }
  }
  await run(process.execPath, ["scripts/check-cloud-runtime.mjs"], installed);
  // New Account-owned candidates need the ticket-v2 controller and its actual
  // management + offline adoption consumers. The legacy gate alone also accepts
  // older published runtimes and must not qualify this delivery.
  await run(process.execPath, ["scripts/run-cloud-account-consumer.mjs"], installed);
  if (panelsArg) {
    panelInventory = JSON.parse(
      await run(
        process.execPath,
        ["scripts/stage-candidate-panels.mjs", panelsArg, join(installed, "panels")],
        installed,
        process.env,
        true,
      ),
    );
    if (provenance) provenance.panels = panelInventory.revision;
    console.log(
      `✓ Six committed Panel packages preflighted by the independently installed Host: ${panelInventory.revision}`,
    );
  }
  await run(
    process.execPath,
    [
      join(repo, "scripts/smoke-settings-recovery.mjs"),
      join(installed, "node_modules/@cjhyy/code-shell-server"),
    ],
    installed,
  );
  // A green dependency inventory is insufficient: exercise broken deployed layouts.
  const check = () =>
    run(process.execPath, ["scripts/check-cloud-runtime.mjs"], installed, process.env, true);
  const nested = join(
    installed,
    "node_modules/@cjhyy/code-shell-server/node_modules/@cjhyy/code-shell-link",
  );
  await mkdir(dirname(nested), { recursive: true });
  await cp(join(installed, "node_modules/@cjhyy/code-shell-link"), nested, { recursive: true });
  try {
    const manifest = await json(join(nested, "package.json"));
    manifest.version = "0.0.0-incompatible";
    await writeFile(join(nested, "package.json"), JSON.stringify(manifest));
    await assert.rejects(check(), /different nested version/);
  } finally {
    await rm(nested, { recursive: true, force: true });
  }
  const webEntry = join(installed, "node_modules/@cjhyy/code-shell-web/dist-app/index.html");
  await rename(webEntry, webEntry + ".missing");
  try {
    await assert.rejects(check(), /missing Web, worker, or coding assets/);
  } finally {
    await rename(webEntry + ".missing", webEntry);
  }
  await check();
  await run("npm", ["test"], installed);
  await run("npm", ["run", "test:browser"], installed);
  const relayManifest = join(installed, "device-relay-candidate.json");
  await writeFile(
    relayManifest,
    JSON.stringify(
      {
        hostHead:
          provenance?.host ?? (await run("git", ["rev-parse", "HEAD"], repo, process.env, true)),
        servicesHead:
          provenance?.services ??
          (await run("git", ["rev-parse", "HEAD"], source, process.env, true)),
        packages: inventory,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx" },
  );
  await run(
    process.execPath,
    [
      join(repo, "scripts/smoke-device-relay.mjs"),
      installed,
      relayManifest,
      join(repo, "..", "evidence", `device-relay-acceptance-${basename(root)}.json`),
    ],
    installed,
  );
  if (docker) {
    const downloadFixture = panelInventory ? join(root, "download-fixture") : undefined;
    if (downloadFixture)
      await run(
        process.execPath,
        [join(panelsArg, "scripts/prepare-download-fixture.mjs"), downloadFixture],
        repo,
      );
    const idFile = join(root, "runtime-image.id");
    await run(
      "docker",
      ["build", "--iidfile", idFile, "-f", "deploy/Dockerfile.project-runtime", "."],
      installed,
    );
    imageId = (await readFile(idFile, "utf8")).trim();
    assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
    const recoveryGuard = join(root, "settings-recovery-guard");
    await mkdir(recoveryGuard, { mode: 0o755 });
    const { settingsRecoveryGuardFiles, settingsRecoveryFixtureEvidence } =
      await import("./settings-recovery-fixture-guard.mjs");
    for (const file of settingsRecoveryGuardFiles) {
      await cp(join(repo, "scripts", file), join(recoveryGuard, file));
      await chmod(join(recoveryGuard, file), 0o444);
    }
    // The command must exist in the production image, without TUI, a network,
    // a running project or a writable root. Only this temporary fixture is written.
    await run(
      "docker",
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        "1000:1000",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--no-healthcheck",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=32m,mode=1777",
        "--mount",
        `type=bind,source=${recoveryGuard},target=/run/codeshell-recovery-guard,readonly`,
        "-i",
        "--entrypoint",
        "node",
        imageId,
        "--input-type=module",
        "-",
        "/opt/codeshell/node_modules/@cjhyy/code-shell-server",
        "--guard-root",
        "/run/codeshell-recovery-guard",
      ],
      installed,
      process.env,
      true,
      await readFile(join(repo, "scripts/smoke-settings-recovery.mjs"), "utf8"),
      async ({ code, output }) => {
        const passed = code === 0;
        const entryHash = createHash("sha256")
          .update(
            await readFile(
              join(
                installed,
                "node_modules/@cjhyy/code-shell-server/dist/bin/code-shell-settings-recovery.js",
              ),
            ),
          )
          .digest("hex");
        const path = join(root, "settings-recovery-container-receipt.json");
        const persistReceipt = async (receipt) => {
          const bytes = JSON.stringify(receipt);
          // Only the bounded, sanitized PID/hash proof is emitted. A failed CI
          // runner is disposable; preserve this proof even if local storage fails.
          console.log(`CANDIDATE_SETTINGS_RECOVERY_EVIDENCE ${bytes}`);
          await writeFile(path, bytes + "\n", { flag: "wx", mode: 0o600 });
        };
        let receipt;
        try {
          receipt = settingsRecoveryFixtureEvidence(output, passed, entryHash);
        } catch (error) {
          const failures = [error];
          try {
            await persistReceipt({
              passed: false,
              proofUnavailable: true,
              cliEntryHash: entryHash,
            });
          } catch (receiptError) {
            failures.push(receiptError);
          }
          if (failures.length > 1)
            throw new AggregateError(failures, "Recovery proof and persistence failed", {
              cause: error,
            });
          throw error;
        }
        await persistReceipt(receipt);
        if (passed) console.log("✓ Packaged recovery CLI and six pre-Core proofs verified.");
        else console.error(`Recovery failure's verified PID proofs retained: ${path}`);
      },
    );
    const tag = `codeshell-services-smoke:${basename(root).toLowerCase()}`;
    await run("docker", ["tag", imageId, tag], installed);
    try {
      await run(
        process.execPath,
        [
          join(repo, "scripts/smoke-project-sandboxes.mjs"),
          outputArg ? imageId : tag,
          ...(panelInventory ? ["--candidate-panels", join(installed, "panels")] : []),
          ...(downloadFixture ? ["--download-fixture", downloadFixture] : []),
          ...(speechBundle ? ["--speech-bundle", speechBundle] : []),
          ...(existsSync(join(installed, "deploy/seccomp/chromium.json"))
            ? ["--runtime-seccomp-profile", join(installed, "deploy/seccomp/chromium.json")]
            : []),
        ],
        repo,
        {
          ...process.env,
          CODESHELL_SMOKE_INSTALLATION: installed,
        },
      );
      // Exercise the actual deployment CLIs and complete installation restore,
      // not only the settings-file repair covered by the sandbox smoke above.
      const runtimeDockerfile = await readFile(
        join(installed, "deploy/Dockerfile.project-runtime"),
        "utf8",
      );
      const helperSource = /^ARG NODE_IMAGE=(\S+@sha256:[a-f0-9]{64})$/m.exec(
        runtimeDockerfile,
      )?.[1];
      assert.ok(helperSource, "Backup helper requires the reviewed immutable Node base image");
      await run("docker", ["pull", helperSource], installed);
      const helperId = await run(
        "docker",
        ["image", "inspect", helperSource, "--format", "{{.Id}}"],
        installed,
        process.env,
        true,
      );
      assert.match(helperId, /^sha256:[a-f0-9]{64}$/);
      const { writeCloudRestoreGuardManifest } = await import("./cloud-restore-guard-manifest.mjs");
      const { candidateDockerExecutable } = await import("./docker-candidate-setup.mjs");
      const restoreGuard = writeCloudRestoreGuardManifest(join(root, "cloud-restore-guard.json"), {
        hostScripts: join(repo, "scripts"),
        hostHead:
          provenance?.host ?? (await run("git", ["rev-parse", "HEAD"], repo, process.env, true)),
        dockerPath: candidateDockerExecutable(),
        dockerEndpoint: process.env.DOCKER_HOST ?? "unix:///var/run/docker.sock",
        runtimeImage: imageId,
      });
      await run(
        process.execPath,
        [
          join(repo, "scripts/smoke-cloud-backup.mjs"),
          installed,
          imageId,
          helperId,
          helperSource,
          join(repo, "..", "evidence", "cloud-backup-restore.json"),
          "--guard",
          restoreGuard.path,
          restoreGuard.sha256,
        ],
        repo,
      );
      if (outputArg) {
        const archive = join(root, "runtime.tar");
        const platform = await run(
          "docker",
          ["image", "inspect", imageId, "--format", "{{.Os}}/{{.Architecture}}"],
          installed,
          process.env,
          true,
        );
        await run("docker", ["save", "--output", archive, imageId], installed);
        images.push({ role: "runtime", id: imageId, platform, archive });
      }
    } finally {
      await run("docker", ["image", "rm", tag], installed);
    }
    if (outputArg) {
      const linkIdFile = join(root, "link-image.id");
      await run(
        "docker",
        ["build", "--iidfile", linkIdFile, "-f", "deploy/Dockerfile.link", "."],
        installed,
      );
      const linkId = (await readFile(linkIdFile, "utf8")).trim();
      assert.match(linkId, /^sha256:[a-f0-9]{64}$/);
      await run(process.execPath, ["scripts/smoke-link-container.mjs", linkId], installed);
      const archive = join(root, "link.tar");
      const platform = await run(
        "docker",
        ["image", "inspect", linkId, "--format", "{{.Os}}/{{.Architecture}}"],
        installed,
        process.env,
        true,
      );
      await run("docker", ["save", "--output", archive, linkId], installed);
      images.push({ role: "link", id: linkId, platform, archive });
    }
  }
  if (outputArg) {
    for (const [name, path] of [
      ["host", repo],
      ["services", source],
    ]) {
      assert.equal(
        await run("git", ["status", "--porcelain"], path, process.env, true),
        "",
        `${name} changed during verification`,
      );
      assert.equal(
        await run("git", ["rev-parse", "HEAD"], path, process.env, true),
        provenance[name],
        `${name} commit changed during verification`,
      );
    }
    const { exportCandidate } = await import(
      pathToFileURL(join(installed, "scripts/lib/candidate-bundle.mjs")).href
    );
    await exportCandidate({
      installation: installed,
      output: resolve(outputArg),
      sourceFiles,
      sources: provenance,
      packages: inventory,
      images,
      panels: panelInventory?.panels,
    });
    if (panelInventory)
      await run(
        process.execPath,
        ["scripts/verify-candidate-panels.mjs", resolve(outputArg)],
        installed,
      );
    console.log(`Verified private candidate saved: ${resolve(outputArg)}`);
  }
  console.log(
    `✓ Independent services installation: ${inventory.length} real tarballs, relocated npm ci, legacy and Account-v2 capability gates, actual ticket management and native adoption CLI consumers, complete service tests and browser OAuth${imageId ? ", packaged runtime image and two real project containers" : ""}.`,
  );
  console.log(
    JSON.stringify({ candidateOnly: true, packages: inventory, runtimeImage: imageId ?? null }),
  );
  console.log(
    "Candidate verification only; no registry release, provider acceptance or production deployment occurred.",
  );
  completed = true;
} finally {
  if (completed) await rm(root, { recursive: true, force: true });
  else console.error(`Candidate failed; private installation and evidence retained: ${root}`);
}
