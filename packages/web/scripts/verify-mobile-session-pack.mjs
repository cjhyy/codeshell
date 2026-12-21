// Acceptance for the published phone Session entry. Run after `bun run build`:
//   node scripts/run-isolated-node-smoke.mjs packages/web/scripts/verify-mobile-session-pack.mjs [evidence-dir]
// Packs Link, Core and Web from their built dist, installs the tarballs into a
// directory outside the repository with no workspace and no private package,
// then checks `@cjhyy/code-shell-web/mobile-session` with strict NodeNext
// declarations and a Node run against a synthetic Host.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const evidence = process.argv[2] && resolve(process.argv[2]);
const packages = ["link", "core", "web"];
const root = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-mobile-session-")));
if (!relative(repo, root).startsWith(".."))
  throw new Error("Consumer must be outside the repository");
const run = (bin, args, cwd) =>
  execFileSync(bin, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const consumer = join(root, "consumer");
const modules = join(consumer, "node_modules");
try {
  mkdirSync(join(root, "tarballs"), { recursive: true });
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(consumer, "package.json"), '{"private":true,"type":"module"}\n');
  const manifests = packages.map((name) => {
    const source = join(repo, "packages", name);
    const tarball = run(
      "bun",
      ["pm", "pack", "--ignore-scripts", "--destination", join(root, "tarballs"), "--quiet"],
      source,
    )
      .trim()
      .split(/\r?\n/)
      .at(-1);
    const path = tarball.startsWith("/") ? tarball : join(root, "tarballs", tarball);
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const target = join(modules, ...manifest.name.split("/"));
    mkdirSync(target, { recursive: true });
    run("tar", ["-xzf", path, "-C", target, "--strip-components=1"], root);
    return {
      source,
      target,
      manifest: JSON.parse(readFileSync(join(target, "package.json"), "utf8")),
    };
  });
  const packed = new Set(manifests.map(({ manifest }) => manifest.name));
  for (const { source, manifest } of manifests)
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
      for (const name of Object.keys(manifest[field] ?? {})) {
        if (packed.has(name)) continue;
        const target = join(modules, ...name.split("/"));
        if (existsSync(target)) continue;
        const from = [join(source, "node_modules", name), join(repo, "node_modules", name)].find(
          existsSync,
        );
        if (!from) throw new Error(`${manifest.name}: installed dependency ${name} not found`);
        mkdirSync(dirname(target), { recursive: true });
        symlinkSync(realpathSync(from), target);
      }
  const types = join(modules, "@types", "node");
  mkdirSync(dirname(types), { recursive: true });
  symlinkSync(realpathSync(join(repo, "node_modules/@types/node")), types);

  const web = manifests.find(({ manifest }) => manifest.name === "@cjhyy/code-shell-web");
  const leaks = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:js|ts|json)$/.test(entry.name)) {
        let text = readFileSync(path, "utf8");
        // Consumers never install a dependency's devDependencies.
        if (path === join(web.target, "package.json"))
          text = JSON.stringify({ ...JSON.parse(text), devDependencies: undefined });
        if (text.includes("code-shell-session-client")) leaks.push(relative(web.target, path));
      }
    }
  };
  walk(web.target);
  if (leaks.length) throw new Error("Private package named in the tarball: " + leaks.join(", "));
  if (existsSync(join(modules, "@cjhyy", "code-shell-session-client")))
    throw new Error("Private package is installed");

  const fixture = join(
    dirname(fileURLToPath(import.meta.url)),
    "fixtures",
    "mobile-session-consumer",
  );
  cpSync(fixture, consumer, { recursive: true });
  const tsc = join(repo, "node_modules/typescript/bin/tsc");
  const strict = ["--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022"];
  run(
    process.execPath,
    [
      tsc,
      "--noEmit",
      ...strict,
      "--strict",
      "--skipLibCheck",
      "false",
      "--types",
      "node",
      "types.mts",
    ],
    consumer,
  );
  const output = run(process.execPath, ["runtime.mjs"], consumer);
  const result = JSON.parse(output.trim().split("\n").at(-1));
  const files = readdirSync(join(web.target, "dist", "vendor", "session-client")).sort();
  const summary = {
    consumer: "<tmp>/consumer",
    entry: "@cjhyy/code-shell-web/mobile-session",
    tarballs: manifests.map(({ manifest }) => `${manifest.name}@${manifest.version}`),
    webDependencies: Object.keys(web.manifest.dependencies ?? {}),
    webDevDependencyPrivate: Object.hasOwn(
      web.manifest.devDependencies ?? {},
      "@cjhyy/code-shell-session-client",
    ),
    vendored: files,
    declarations: "tsc NodeNext strict skipLibCheck=false: ok",
    runtime: result,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, "pack-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
