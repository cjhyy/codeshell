/* global module */
/* Test-only process and transport guards, loaded before Main and Desktop Host. */
const assert = process.getBuiltinModule("node:assert/strict");
const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");
const child = process.getBuiltinModule("node:child_process");
const http = process.getBuiltinModule("node:http");
const https = process.getBuiltinModule("node:https");
const net = process.getBuiltinModule("node:net");
const tls = process.getBuiltinModule("node:tls");
const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");

const fixture = process.env.CR7_SETTINGS_FIXTURE;
const bin = path.join(fixture, "bin");
assert.equal(process.env.PATH, bin);
assert.equal(process.env.SHELL, path.join(bin, "fixture-login"));
assert.equal(process.env.CODESHELL_E2E_MOCK_KEYCHAIN, "1");
assert(process.env.HOME.startsWith(fixture + path.sep));

const allowed = new Set(["fixture-login", "fixture-discovery", "fixture-old", "fixture-acp"]);
const receipt = (data) =>
  fs.appendFileSync(
    path.join(fixture, "guard.jsonl"),
    JSON.stringify({
      process: process.type,
      ...data,
    }) + "\n",
  );
function verifyExecutable(command) {
  if (typeof command !== "string") throw Error("Fixture refused a missing executable");
  const name = path.basename(command);
  const expected = path.join(bin, name);
  const actual = path.isAbsolute(command) ? command : expected;
  if (!allowed.has(name) || actual !== expected || fs.realpathSync(actual) !== expected) {
    receipt({ deny: "exec" });
    throw Error("Fixture refused an executable outside the reviewed temporary allowlist");
  }
  receipt({ exec: name });
}
const spawn = child.ChildProcess.prototype.spawn;
child.ChildProcess.prototype.spawn = function (options) {
  verifyExecutable(options.file);
  const searchPath = options.envPairs?.find((pair) => pair.startsWith("PATH="))?.slice(5) ?? "";
  const [first, ...rest] = searchPath.split(path.delimiter);
  if (
    first !== bin ||
    rest.some((entry) => entry !== path.join(process.env.HOME, "electron-user-data", "bin"))
  )
    throw Error("Fixture refused an unowned executable search path");
  return spawn.call(this, options);
};
for (const method of ["spawnSync", "execFileSync"]) {
  const original = child[method];
  child[method] = (file, ...args) => {
    verifyExecutable(file);
    return original(file, ...args);
  };
}
child.execSync = () => {
  throw Error("Fixture refused a shell command");
};

function local(host) {
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host);
}
function verifyUrl(input) {
  if (input && typeof input === "object" && !(input instanceof URL)) {
    if (
      "hostname" in input &&
      local(input.hostname) &&
      !input.socketPath &&
      !input.createConnection
    )
      return;
    if (typeof input.url === "string") return verifyUrl(input.url);
  } else {
    const url = new URL(input);
    if (["http:", "https:"].includes(url.protocol) && local(url.hostname)) return;
  }
  throw Error("Fixture refused a non-loopback URL");
}
const fetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  verifyUrl(input);
  return fetch(input, { ...options, redirect: "error" });
};
for (const transport of [http, https]) {
  for (const method of ["request", "get"]) {
    const original = transport[method];
    transport[method] = (input, ...args) => {
      verifyUrl(input);
      if (typeof args[0] === "object" && args[0]) {
        if (
          args[0].createConnection ||
          args[0].socketPath ||
          (args[0].hostname && !local(args[0].hostname)) ||
          (args[0].host && !local(args[0].host))
        )
          throw Error("Fixture refused a rewritten destination");
      }
      return original(input, ...args);
    };
  }
}
function verifySocket(args) {
  if (Array.isArray(args[0])) return verifySocket(args[0]);
  const [target, host] = args;
  if (
    (typeof target === "number" && local(host ?? "localhost")) ||
    (target && typeof target === "object" && !target.path && local(target.host ?? "localhost"))
  )
    return;
  throw Error("Fixture refused a non-loopback socket");
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  verifySocket(args);
  return connect.apply(this, args);
};
const secure = tls.connect;
tls.connect = (...args) => {
  verifySocket(args);
  return secure(...args);
};
syncBuiltinESMExports();
assert.throws(() => child.spawnSync("/usr/bin/false"), /refused an executable/);
assert.throws(() => globalThis.fetch("https://not-a-service.invalid/"), /refused a non-loopback/);
assert.throws(() => new net.Socket().connect(443, "192.0.2.1"), /refused a non-loopback/);

if (process.type === "browser") {
  const { app, utilityProcess } = module.require("electron");
  assert(app.commandLine.hasSwitch("use-mock-keychain"));
  const expected = path.join(process.cwd(), "out/main/desktop-host.mjs");
  const fork = utilityProcess.fork;
  utilityProcess.fork = function (entry, args, options) {
    assert.equal(fs.realpathSync(entry), fs.realpathSync(expected), "Unexpected utility process");
    receipt({ utilityFork: true });
    const guarded = path.join(fixture, "guarded-host.mjs");
    assert.equal(fs.realpathSync(guarded), guarded);
    return fork.call(this, guarded, args, options);
  };
  app.on("session-created", (session) => {
    const registration = session.webRequest.onBeforeRequest.bind(session.webRequest);
    const filter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
    const guard = (details, callback) =>
      callback({ cancel: !local(new URL(details.url).hostname) });
    registration(filter, guard);
    // Other product listeners may further restrict requests on this session.
    session.webRequest.onBeforeRequest = (selector, listener) => {
      if (typeof selector === "function") {
        listener = selector;
        selector = undefined;
      }
      registration(
        { urls: [...new Set([...filter.urls, ...(selector?.urls ?? [])])] },
        (details, callback) => {
          const url = new URL(details.url);
          if (["http:", "https:", "ws:", "wss:"].includes(url.protocol) && !local(url.hostname)) {
            callback({ cancel: true });
            return;
          }
          if (typeof listener === "function") listener(details, callback);
          else callback({});
        },
      );
    };
  });
}
receipt({ ready: true });
