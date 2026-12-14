// This entry runs in native Node, with the same Desktop RPC handlers used by Electron.
import assert from "node:assert/strict";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { getProjectStore } from "../../project-store.js";
import { desktopFileRpc, FileRpcPort } from "./workspace-file-rpc.js";

const [phase, workspace, parent, child, file] = process.argv.slice(2);
const contents = "known entry";
assert.ok(process.versions.node && !process.versions.bun, "A native Node executable is required");
console.info(
  `Windows ACL fixture: ${phase} using Node ${process.versions.node} (libuv ${process.versions.uv})`,
);

console.info(`Windows ACL fixture: ${phase} Node readdir(parent)`);
if (phase === "denied") {
  await assert.rejects(readdir(parent), (error: NodeJS.ErrnoException) => {
    console.info(`Windows ACL fixture: Node readdir(parent) returned ${error.code}`);
    // libuv on Windows maps ERROR_ACCESS_DENIED to EPERM.
    return error.syscall === "scandir" && (error.code === "EPERM" || error.code === "EACCES");
  });
} else {
  assert.deepEqual(await readdir(parent), [basename(child)]);
}
console.info(`Windows ACL fixture: ${phase} Node lstat(parent)`);
assert.ok((await lstat(parent)).isDirectory());
console.info(`Windows ACL fixture: ${phase} Node realpath(file)`);
const realFile = await realpath(file);
console.info(`Windows ACL fixture: ${phase} Node readFile(file)`);
assert.equal(await readFile(file, "utf8"), contents);
console.info(`Windows ACL fixture: ${phase} Node readdir(child)`);
assert.deepEqual(await readdir(child), [basename(file)]);

if (phase === "denied") {
  console.info("Windows ACL fixture: registering workspace and binding Desktop RPC");
  const project = await getProjectStore().createFromPath(workspace);
  const root = { owner: { projectId: project.id }, rootId: project.primaryRootId };
  const port = new FileRpcPort();
  try {
    const { rpc } = desktopFileRpc(port, AbortSignal.timeout(4_000));
    console.info("Windows ACL fixture: RPC initialize");
    assert.ok("result" in (await rpc("initialize", { protocolVersions: ["2.0"] })));
    const cases = [
      ["files/exists", { path: file }, { result: true }],
      [
        "files/read",
        { path: file },
        { result: { path: realFile, text: contents, size: Buffer.byteLength(contents) } },
      ],
      [
        "files/list",
        { dir: child },
        { result: [{ path: file, name: basename(file), isDirectory: false }] },
      ],
      ["files/list", { dir: parent }, { error: { code: -32603 } }],
    ] as const;
    for (const [method, params, expected] of cases) {
      console.info(
        `Windows ACL fixture: RPC ${method} ${"dir" in params ? params.dir : params.path}`,
      );
      const reply = await rpc(method, { ...root, ...params });
      if ("error" in expected) {
        assert.ok(reply.error, JSON.stringify(reply));
        assert.equal(reply.error.code, expected.error.code, JSON.stringify(reply));
      } else {
        assert.ok("result" in reply, JSON.stringify(reply));
        assert.deepEqual(reply.result, expected.result);
      }
      console.info(`Windows ACL fixture: RPC ${method} passed`);
    }
  } finally {
    port.close();
  }
}
console.info(`Windows ACL fixture: ${phase} native probe passed`);
