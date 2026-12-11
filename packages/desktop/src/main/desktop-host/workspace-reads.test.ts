import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubFiles } from "../../../../server/src/hub/files.js";
import { DesktopHostErrors, type RpcResponse } from "../../shared/desktop-host-protocol.js";
import { getProjectStore } from "../project-store.js";
import type { HostRequestContext } from "./authority.js";
import { DesktopHostServer } from "./server.js";
import { readCurrentWorkspace, workspaceReads } from "./workspace-reads.js";

const context: HostRequestContext = {
  documentSignal: new AbortController().signal,
  identity: { webContentsId: 1, frameGeneration: 1, frameToken: "test", windowKind: "workbench" },
  assertCurrent() {},
};
test("an in-flight file read cannot return after a project root is unmounted and mounted again", async () => {
  let revision = 1;
  const lookup = async () => ({ path: "/mounted", revision });
  const fresh = await readCurrentWorkspace(lookup, context, async ({ revision }) => revision);
  expect(fresh).toBe(1);
  await expect(
    readCurrentWorkspace(lookup, context, async () => {
      revision += 2;
      return "stale file contents";
    }),
  ).rejects.toThrow("revoked");
});

class FileRpcPort extends EventEmitter {
  start() {}

  close() {
    this.emit("close");
  }

  postMessage(message: RpcResponse) {
    this.emit("response", message);
  }
}

function desktopFileRpc(port: FileRpcPort) {
  let id = 0;
  function rpc(method: string, params: Record<string, unknown>) {
    return new Promise<RpcResponse>((resolve) => {
      port.once("response", resolve);
      port.emit("message", { data: { jsonrpc: "2.0", id: ++id, method, params }, ports: [] });
    });
  }
  const host = new DesktopHostServer(
    "test",
    new Map(
      workspaceReads(
        async () => [],
        () => {},
      ),
    ),
  );
  host.bind(context.identity, port);
  return { rpc };
}

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "Desktop file RPC traverses POSIX search-only ancestors without enumerating them",
  async () => {
    const temporary = await mkdtemp(join(tmpdir(), "cs-workspace-search-only-"));
    const cwd = join(await realpath(temporary), "workspace");
    const parent = join(cwd, "search-only");
    const directory = join(parent, "readable");
    const file = join(directory, "notes.txt");
    const port = new FileRpcPort();
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      execFileSync("git", ["init", "-q", cwd]);
      await writeFile(file, "known entry");
      const project = await getProjectStore().createFromPath(cwd);
      const root = { owner: { projectId: project.id }, rootId: project.primaryRootId };
      await chmod(parent, 0o100);

      // Owner can search by name, but cannot read this directory's entries.
      await expect(readdir(parent)).rejects.toMatchObject({ code: "EACCES" });
      const { rpc } = desktopFileRpc(port);
      expect(await rpc("initialize", { protocolVersions: ["2.0"] })).toHaveProperty("result");
      const replies = [
        await rpc("files/exists", { ...root, path: file }),
        await rpc("files/read", { ...root, path: file }),
        await rpc("files/list", { ...root, dir: directory }),
        await rpc("files/list", { ...root, dir: parent }),
      ];
      expect(replies).toMatchObject([
        { result: true },
        { result: { path: file, text: "known entry" } },
        { result: [{ path: file, name: "notes.txt", isDirectory: false }] },
        { error: { code: -32603 } },
      ]);
    } finally {
      port.close();
      await chmod(parent, 0o700).catch(() => {});
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "win32")(
  "Desktop file RPC traverses a Windows ACL that denies listing the parent",
  async () => {
    const temporary = await mkdtemp(join(tmpdir(), "cs-workspace-windows-acl-"));
    const cwd = join(await realpath(temporary), "workspace");
    const parent = join(cwd, "search-only");
    const directory = join(parent, "readable");
    const file = join(directory, "notes.txt");
    const port = new FileRpcPort();
    let originalAcl: string | undefined;
    const accessSection = "[System.Security.AccessControl.AccessControlSections]::Access";
    function runAcl(script: string) {
      return execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference = 'Stop'; " + script],
        {
          encoding: "utf8",
          windowsHide: true,
          env: { ...process.env, CS_ACL_FIXTURE: parent, CS_ACL_ORIGINAL: originalAcl },
        },
      ).trim();
    }
    try {
      await mkdir(directory, { recursive: true });
      execFileSync("git", ["init", "-q", cwd]);
      await writeFile(file, "known entry");
      const project = await getProjectStore().createFromPath(cwd);
      const root = { owner: { projectId: project.id }, rootId: project.primaryRootId };

      originalAcl = runAcl(
        `(Get-Acl -LiteralPath $env:CS_ACL_FIXTURE).GetSecurityDescriptorSddlForm(${accessSection})`,
      );
      expect(originalAcl).toMatch(/^D:/);
      // Deny only enumeration to this process's user on this temporary parent.
      // The non-inheriting ACE leaves traversal, metadata and child access intact.
      runAcl(`
        $acl = Get-Acl -LiteralPath $env:CS_ACL_FIXTURE
        $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
        $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
          $sid, 'ListDirectory', 'None', 'None', 'Deny')
        $acl.AddAccessRule($rule)
        Set-Acl -LiteralPath $env:CS_ACL_FIXTURE -AclObject $acl
      `);
      // Check the baseline primitives with Node as well as Bun's actual RPC path.
      execFileSync(
        "node",
        [
          "-e",
          `
          const assert = require("node:assert/strict");
          const fs = require("node:fs");
          const [parent, child, file] = process.argv.slice(1);
          assert.throws(() => fs.readdirSync(parent), { code: "EACCES" });
          assert.ok(fs.lstatSync(parent).isDirectory());
          assert.ok(fs.statSync(fs.realpathSync(file)).isFile());
          assert.equal(fs.readFileSync(file, "utf8"), "known entry");
          assert.deepEqual(fs.readdirSync(child), ["notes.txt"]);
        `,
          parent,
          directory,
          file,
        ],
        { windowsHide: true },
      );
      await expect(readdir(parent)).rejects.toMatchObject({ code: "EACCES" });
      const { rpc } = desktopFileRpc(port);
      expect(await rpc("initialize", { protocolVersions: ["2.0"] })).toHaveProperty("result");
      expect([
        await rpc("files/exists", { ...root, path: file }),
        await rpc("files/read", { ...root, path: file }),
        await rpc("files/list", { ...root, dir: directory }),
        await rpc("files/list", { ...root, dir: parent }),
      ]).toMatchObject([
        { result: true },
        { result: { path: file, text: "known entry" } },
        { result: [{ path: file, name: "notes.txt", isDirectory: false }] },
        { error: { code: -32603 } },
      ]);
    } finally {
      port.close();
      if (originalAcl?.startsWith("D:")) {
        runAcl(`
          $acl = Get-Acl -LiteralPath $env:CS_ACL_FIXTURE
          $acl.SetSecurityDescriptorSddlForm($env:CS_ACL_ORIGINAL, ${accessSection})
          Set-Acl -LiteralPath $env:CS_ACL_FIXTURE -AclObject $acl
        `);
      }
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test("Desktop file RPC and Hub HTTP enforce their own grants on the same workspace", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "cs-workspace-read-"));
  const cwd = join(await realpath(temporary), "workspace");
  const file = join(cwd, "docs", "notes.txt");
  const hubPath = "docs/notes.txt";
  const outside = join(temporary, "outside.txt");
  const store = getProjectStore();
  let allowed = true;
  const files = createHubFiles({
    cwd,
    isAuthorized: async (req) => allowed && req.headers.authorization === "Bearer fixture",
  });
  const http = createServer((req, res) => {
    void files.handle(req, res);
  });
  const port = new FileRpcPort();
  try {
    await mkdir(join(cwd, "docs"), { recursive: true });
    execFileSync("git", ["init", "-q", cwd]);
    await writeFile(file, "shared preview");
    await writeFile(outside, "another project");
    await writeFile(join(cwd, ".env"), "EXAMPLE=fixture");
    if (process.platform !== "win32") {
      await symlink(file, join(cwd, "alias.txt"));
      await symlink(join(cwd, "docs"), join(cwd, "alias-dir"));
      await symlink(outside, join(cwd, "outside.txt"));
    }
    const project = await store.createFromPath(cwd);
    const root = { owner: { projectId: project.id }, rootId: project.primaryRootId };
    const { rpc } = desktopFileRpc(port);
    expect(await rpc("initialize", { protocolVersions: ["2.0"] })).toHaveProperty("result");
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const request = (route: string, path: string) =>
      fetch(`${origin}/api/v1/files${route}?path=${encodeURIComponent(path)}&preview=true`, {
        headers: { authorization: "Bearer fixture" },
      });
    const desktopRead = (path: string) => rpc("files/read", { ...root, path });
    const hubRead = (path: string) => request("/content", path);

    expect((await desktopRead(file)).result).toMatchObject({ path: file, text: "shared preview" });
    expect(await (await hubRead(hubPath)).json()).toMatchObject({ content: "shared preview" });
    expect(await (await request("", "docs")).json()).toMatchObject({
      files: [{ name: "notes.txt", kind: "file" }],
    });
    expect((await rpc("files/list", { ...root, dir: join(cwd, "docs") })).result).toMatchObject([
      { path: file, name: "notes.txt", isDirectory: false },
    ]);
    expect((await desktopRead(outside)).error?.code).toBe(-32603);
    expect((await hubRead("../outside.txt")).status).toBe(403);
    expect((await desktopRead(join(cwd, ".env"))).result).toMatchObject({
      text: "EXAMPLE=fixture",
    });
    expect((await hubRead(".env")).status).toBe(403);
    if (process.platform !== "win32") {
      for (const alias of ["alias.txt", "alias-dir/notes.txt"]) {
        expect((await desktopRead(join(cwd, alias))).result).toMatchObject({
          path: file,
          text: "shared preview",
        });
        expect((await hubRead(alias)).status).toBe(403);
      }
      expect((await desktopRead(join(cwd, "outside.txt"))).error?.code).toBe(-32603);
      expect((await hubRead("outside.txt")).status).toBe(403);
      expect((await rpc("files/exists", { ...root, path: "alias.txt" })).result).toBe(true);
      const listing = await rpc("files/list", root);
      expect(listing.result).toMatchObject([
        { name: "alias-dir", isDirectory: true },
        { name: "docs", isDirectory: true },
        { name: ".env", isDirectory: false },
        { name: "alias.txt", isDirectory: false },
      ]);
      expect(await (await request("", "")).json()).toMatchObject({
        files: [{ name: "docs", kind: "directory" }],
      });
      expect(
        (await rpc("files/list", { ...root, dir: join(cwd, "alias-dir") })).result,
      ).toMatchObject([{ name: "notes.txt", path: join(cwd, "alias-dir", "notes.txt") }]);
    }

    const handle = await open(file);
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const bothReading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalRead = prototype.read;
    let reads = 0;
    const read = spyOn(prototype, "read").mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      const result = await originalRead.apply(this, args);
      if (++reads === 2) bothReading.resolve();
      await release.promise;
      return result;
    });
    const desktop = desktopRead(file);
    const hub = hubRead(hubPath);
    try {
      await Promise.race([
        bothReading.promise,
        Promise.race([desktop, hub]).then(() => {
          throw new Error("A read completed before the fixture reached its revocation point");
        }),
      ]);
      allowed = false;
      await store.remove(project.id);
      await store.createFromPath(cwd);
      release.resolve();
      const [desktopReply, hubReply] = await Promise.all([desktop, hub]);
      expect(desktopReply.error?.code).toBe(DesktopHostErrors.revoked);
      expect(desktopReply.result).toBeUndefined();
      expect(hubReply.status).toBe(401);
      expect(await hubReply.json()).toEqual({ error: "请重新登录。" });
    } finally {
      release.resolve();
      await Promise.allSettled([desktop, hub]);
      read.mockRestore();
    }
  } finally {
    files.close();
    port.close();
    await new Promise<void>((resolve) => {
      http.close(() => resolve());
      http.closeAllConnections();
    });
    await rm(temporary, { recursive: true, force: true });
  }
});
