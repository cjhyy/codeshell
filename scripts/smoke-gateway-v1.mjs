import { createRequire } from "node:module";
import net from "node:net";
import https from "node:https";
import { readFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
const dir = process.env.HOME;
if (
  !/^\/tmp\/cs-gw\.[a-zA-Z0-9]+$/.test(dir) ||
  dir !== process.env.TMPDIR ||
  process.env.CODESHELL_FIXTURE !== "gateway"
)
  throw Error("Requires scripts/smoke-gateway-v1.sh");
const ca = readFileSync(dir + "/cert.pem");
const { origin, hosts, accountId, token, deviceId, admin } = JSON.parse(
  await text(net.createConnection(dir + "/gateway.sock")),
);

assert.match(origin, /^https:\/\/localhost:\d+$/);
assert.equal(hosts.length, 2);
const allowed = new Set(["localhost:" + new URL(origin).port]);
const sockets = new Set(
  hosts.map(({ hostId }) => {
    assert.match(hostId, /^[0-9a-f-]{36}$/);
    return dir + "/" + hostId + ".sock";
  }),
);
// Guard new connections before importing the products. The only network
// destinations are this test's TLS directory and its two loopback listeners.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0] : args;
  const opts = typeof first[0] === "object" ? first[0] : { host: first[1], port: first[0] };
  if (
    opts.lookup ||
    !(opts.path ? sockets.has(opts.path) : allowed.has(opts.host + ":" + opts.port))
  )
    throw Error("Unexpected smoke destination");
  return connect.apply(this, args);
};
globalThis.fetch = async () => {
  throw Error("Unexpected smoke fetch");
};
const { RemoteHostManager, TrustedDeviceStore } =
  await import("../packages/server/dist/index.mobile-remote.js");
const { createDesktopWebApi } = await import("../packages/server/dist/index.desktop-web.js");
const { createDeviceRelayConnector } =
  await import("../packages/server/dist/index.remote-relay.js");
const { GatewayClient } = await import("../packages/web/dist/connection/gateway-client.js");
const { WebSocket } = createRequire(new URL("../packages/server/package.json", import.meta.url))(
  "ws",
);
const api = (path, authorization = token, body, headers = {}, method = body ? "POST" : "GET") =>
  new Promise((resolve, reject) => {
    const req = https.request(
      origin + "/api/v1/" + path,
      {
        ca,
        method,
        headers: {
          Origin: origin,
          Authorization: "Bearer " + authorization,
          "Content-Type": "application/json",
          ...headers,
        },
      },
      async (res) => {
        const raw = await text(res);
        if (res.statusCode !== 200) {
          reject(Error(path.split("/")[0] + " " + res.statusCode));
          return;
        }
        resolve(JSON.parse(raw));
      },
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
async function computer(host) {
  const { hostId, environmentId, publicOrigin } = host;
  const devices = new TrustedDeviceStore(dir + "/" + hostId + ".json");
  const webApi = createDesktopWebApi({
    devices,
    dataDir: dir,
    sessionRootDir: dir,
    resolveWorkspace: () => dir,
    withConfigurationMutation: (_, write) => write(),
    isRunning: () => false,
    usage: { history: async (range) => ({ range, id: host.hostId }) },
  });
  const manager = new RemoteHostManager({ devices, webApi, onClientEvent: () => {} });
  manager.setAccountRelayAccess({
    accountId,
    hostId,
    environmentId,
    accountOrigin: origin,
    listProjects: async () => [],
    redeem: async (handoff) =>
      api("remote-hosts/handoffs/redeem", host.credential, { handoff, hostId, environmentId }),
  });
  await manager.start({ host: "127.0.0.1", port: 0, mode: "relay" });
  allowed.add("127.0.0.1:" + manager.relayTarget().port);
  let online;
  const ready = new Promise((r) => (online = r));
  const connector = createDeviceRelayConnector({
    relayOrigin: origin,
    hostId,
    publicOrigin,
    ca,
    localHost: manager.relayTarget(),
    gateway: {
      accountId,
      environmentId,
      directory: dir + "/access-" + hostId,
      confirm: async (_name, id, passcode) => id === deviceId && passcode === undefined,
    },
    getCredential: async () => host.credential,
    onState: (state) => {
      console.log("computer", state);
      if (state === "ready") online();
    },
  });

  connector.start();
  await ready;
  return { host, manager, connector };
}
let connections = 0;
const client = new GatewayClient({
  deviceId,
  socket: async () => {
    connections++;
    return new WebSocket(origin.replace("https:", "wss:") + "/api/v1/gateway/client", {
      ca,
      headers: { Origin: origin, Authorization: "Bearer " + token },
    });
  },
});
const deadline = setTimeout(() => {
  console.error("Smoke timed out");
  process.exit(1);
}, 30000);
const computers = [];
const identities = new Map();
async function open(host, confirm) {
  const { hostId } = host;
  await client.prepare(
    host,
    new AbortController().signal,
    confirm === "computer"
      ? async (challengeId) =>
          (await api("gateway/confirmations", token, { method: "computer", challengeId })).proof
      : confirm
        ? async (challengeId) =>
            (
              await api("gateway/confirmations", token, {
                method: "passkey",
                challengeId,
                stepUpToken: await text(net.createConnection(dir + "/" + hostId + ".sock")),
              })
            ).proof
        : undefined,
  );
  const link = client.openSocket(host);
  const closed = new Promise((resolve) => (link.onclose = (e) => resolve(e.reason)));
  await new Promise((resolve, reject) => {
    link.onmessage = (e) => {
      const event = JSON.parse(e.data);
      if (event.type === "auth.ok") {
        if (identities.has(hostId)) assert.equal(event.device.id, identities.get(hostId));
        identities.set(hostId, event.device.id);
        link.send(JSON.stringify({ type: "ping", note: "测试分片".repeat(12000) }));
      }
      if (event.type === "pong") resolve();
    };
    closed.then((reason) => reject(Error(reason)));
  });
  return { link, closed };
}
async function read(host, channel = client.channel(host)) {
  const r = await api(
    "gateway/hosts/" + host.hostId + "/api/v1/usage/history?range=24h",
    token,
    undefined,
    { "x-codeshell-channel": channel },
  );
  assert.deepEqual(r, { range: "24h", id: host.hostId });
}
try {
  for (const host of hosts) computers.push(await computer(host));
  await wait(100);
  const [a, b] = hosts;
  const first = await open(a, true),
    second = await open(b, true);
  await Promise.all(hosts.map((host) => read(host)));
  await assert.rejects(read(a, client.channel(b)), /gateway 400/);
  first.link.close();
  assert.equal(await first.closed, "client_closed");
  await read(b);
  await computers[0].connector.close();
  await computers[0].manager.stop();
  computers[0] = await computer(a);
  await wait(100);
  const restored = await open(a, false);
  await read(a);
  const removed = computers[0].manager.endDevice(identities.get(a.hostId), "remove");
  assert.equal(removed.saved, true);
  await restored.closed;
  await read(b);
  identities.delete(a.hostId);
  // A process restart cannot circumvent the local removal ledger.
  await computers[0].connector.close();
  await computers[0].manager.stop();
  computers[0] = await computer(a);
  await wait(100);
  await assert.rejects(open(a, false), /access_removed|confirm_required/);
  const again = await open(a, "computer");
  assert.equal(connections, 1);
  await api("account/web/devices/" + deviceId, admin, undefined, {}, "DELETE");
  assert.equal(await again.closed, "device_revoked");
  assert.equal(await second.closed, "device_revoked");
  for (let i = 0; i < 100 && computers.some((c) => c.manager.onlineDeviceIds().length); i++)
    await wait(20);
  for (const { host, manager } of computers) {
    assert.equal(manager.onlineDeviceIds().length, 0);
    assert.equal(manager.isTrustedDevice(identities.get(host.hostId)), false);
  }
  console.log(
    "PASS: two hosts on one client socket, signed confirmation, fragmentation, HTTP isolation, restart, removal, computer approval, revocation",
  );
} finally {
  client.close();
  await Promise.all(
    computers.map(async ({ manager, connector }) => {
      await connector.close();
      await manager.stop();
    }),
  );
  clearTimeout(deadline);
}
