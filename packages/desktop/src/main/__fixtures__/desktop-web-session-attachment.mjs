import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { installLocalNetworkGuard } from "../../../../../scripts/runtime-cost-smoke-isolation.mjs";
import {
  installPanelAppElectronMock,
  panelAppElectronMock,
} from "../../../tests/panel-app-electron-mock.ts";

assert.ok(process.env.CODE_SHELL_TEST_HOME && process.env.HOME);
assert.ok(["direct", "relay"].includes(process.argv[2]));
panelAppElectronMock.userDataPath = process.env.HOME;
installPanelAppElectronMock();
const relay = process.argv[2] === "relay";
const server = createServer();
let api;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  installLocalNetworkGuard(baseUrl);
  const { TrustedDeviceStore } = await import("@cjhyy/code-shell-server/mobile-remote");
  const { createDesktopWebService } = await import("../desktop-web-service.ts");
  const devices = new TrustedDeviceStore(join(process.env.CODE_SHELL_TEST_HOME, "devices.json"));
  const pairing = { name: "合成设备", secretHash: "fixture-secret" };
  const device = relay
    ? devices.addEphemeralDevice({ ...pairing, expiresAt: Date.now() + 60_000 })
    : devices.addDevice(pairing);
  const reads = [];
  const started = Promise.withResolvers();
  let hold = false;
  const loader = (kind) => async (deviceId, input, signal) => {
    assert.equal(deviceId, device.id);
    assert.ok(signal instanceof AbortSignal && !signal.aborted);
    reads.push([kind, input]);
    if (hold) {
      started.resolve(signal);
      await once(signal, "abort");
    }
    return { status: "ok", name: "示例.png", mime: "image/png", bytes: Buffer.from(kind) };
  };
  api = createDesktopWebService({
    devices,
    getBridge: () => null,
    resolveWorkspace: async () => undefined,
    sharedToolJobs: { bind: assert.fail, activeCount: assert.fail, invalidate: assert.fail },
    authorizePanelDirectory: assert.fail,
    onSessionsChanged: () => {},
    roomAttachment: loader("room"),
    sessionAttachment: loader("v2"),
    sessionAttachmentV3: loader("v3"),
    sessionAttachmentThumbnail: ({ bytes }) => ({
      mime: "image/png",
      bytes: Buffer.concat([bytes, Buffer.from("-thumbnail")]),
    }),
  });
  // 只在回环 HTTP 上提供本地原生中继请求上下文，不连接中继服务。
  const context = relay
    ? {
        baseUrl,
        nativeAccountRelay: true,
        accessDeviceId: device.id,
        isAccessAuthorized: () => true,
      }
    : { baseUrl };
  server.on("request", async (req, res) => {
    if (!(await api.handle(req, res, context))) res.writeHead(500).end();
  });
  const login = await fetch(baseUrl + "/api/v1/desktop/session", {
    method: "POST",
    headers: { Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: device.id, secretHash: pairing.secretHash }),
  });
  assert.equal(login.status, 200);
  const { desktopSession } = await login.json();
  const headers = relay
    ? { "X-CodeShell-Desktop-Session": desktopSession }
    : { Cookie: login.headers.get("set-cookie").split(";", 1)[0] };
  const read = async (address) => {
    const url = baseUrl + "/api/v1/session-attachments/content?" + new URLSearchParams(address);
    const response = await fetch(url, { headers });
    return [response.status, await response.text()];
  };
  const shared = {
    hostId: "host",
    attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111",
  };
  const room = {
    ...shared,
    roomId: "room_test_abc",
    thread: "t",
    workspace: "/test",
    seq: 7,
    offset: 0,
  };
  const v2 = { ...shared, sessionId: "session", projectId: "p", itemId: "old", after: "cursor" };
  const v3 = { ...shared, sessionId: "session", turnId: "轮 +/&=", itemId: "条目?#%20" };
  assert.deepEqual(await read(v2), [200, "v2"]);
  assert.deepEqual(await read(room), [200, "room"]);
  const original = await read(v3);
  const thumbnail = await read({ ...v3, variant: "thumbnail" });
  assert.deepEqual(
    { original, thumbnail, reads },
    {
      original: [200, "v3"],
      thumbnail: [200, "v3-thumbnail"],
      reads: [
        ["v2", v2],
        ["room", room],
        ["v3", v3],
        ["v3", v3],
      ],
    },
  );

  hold = true;
  // 撤权会断开在途响应，客户端若自动重试则收到 401。
  const download = read(v3).then(
    ([status]) => status,
    () => "disconnected",
  );
  const signal = await Promise.race([started.promise, download]);
  assert.ok(signal instanceof AbortSignal);
  const cancelled = once(signal, "abort");
  assert.ok(devices.revoke(device.id));
  api.revokeDevice(device.id);
  await cancelled;
  const status = await download;
  assert.ok(status === "disconnected" || status === 401);
  assert.equal((await read(v3))[0], 401);
  assert.deepEqual(reads.slice(4), [["v3", v3]]);
} finally {
  await api?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
