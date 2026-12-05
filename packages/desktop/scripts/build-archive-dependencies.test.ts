import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

test("the Desktop packager and native rebuild consume the pinned tar implementation", async () => {
  const desktop = createRequire(import.meta.url);
  const builder = createRequire(desktop.resolve("electron-builder"));
  const packager = createRequire(builder.resolve("app-builder-lib/package.json"));
  const rebuild = createRequire(desktop.resolve("@electron/rebuild"));
  const gyp = createRequire(rebuild.resolve("node-gyp"));
  expect(gyp.resolve("tar")).toBe(packager.resolve("tar"));

  const root = await mkdtemp(join(tmpdir(), "codeshell-build-archives-"));
  const version = "22.16.0";
  const archiveName = `node-v${version}-headers.tar.gz`;
  const archive = join(root, archiveName);
  const lib = Buffer.from("synthetic import library");
  const libPath = `win-${process.arch}/node.lib`;
  const header = "/* synthetic build header */\n";
  const files = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const body = files.get(req.url ?? "");
    res.writeHead(body ? 200 : 404).end(body);
  });
  try {
    const src = join(root, "src");
    await mkdir(join(src, "include", "node"), { recursive: true });
    await writeFile(join(src, "include", "node", "node.h"), header);
    await writeFile(join(src, "notes.txt"), "packager payload");
    await packager("tar").create(
      { cwd: src, file: archive, prefix: `node-v${version}`, portable: true, gzip: true },
      ["."],
    );

    const extracted = join(root, "toolset");
    await packager("./out/util/electronGet.js").extractArchive(archive, extracted);
    expect(await readFile(join(extracted, "notes.txt"), "utf8")).toBe("packager payload");
    expect(await readFile(join(extracted, "include", "node", "node.h"), "utf8")).toBe(header);

    const tarball = await readFile(archive);
    const base = `/v${version}/`;
    const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    files.set(base + archiveName, tarball);
    files.set(base + libPath, lib);
    files.set(
      base + "SHASUMS256.txt",
      Buffer.from(`${hash(tarball)}  ${archiveName}\n${hash(lib)}  ${libPath}\n`),
    );
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Loopback listener unavailable");
    const devDir = join(root, "headers");
    const gypBin = join(dirname(gyp.resolve("node-gyp/package.json")), "bin", "node-gyp.js");
    await promisify(execFile)(
      "node",
      [
        gypBin,
        "install",
        version,
        `--devdir=${devDir}`,
        `--dist-url=http://127.0.0.1:${address.port}`,
      ],
      { cwd: root, timeout: 12_000, env: { ...process.env, NO_PROXY: "127.0.0.1" } },
    );
    expect(await readFile(join(devDir, version, "include", "node", "node.h"), "utf8")).toBe(header);
    expect(await Bun.file(join(devDir, version, "notes.txt")).exists()).toBe(false);
    if (process.platform === "win32")
      expect(await readFile(join(devDir, version, process.arch, "node.lib"))).toEqual(lib);
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
