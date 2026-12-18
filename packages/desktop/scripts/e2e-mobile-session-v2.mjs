/* global document, window, localStorage */
import { createWorkbenchDraft, loadReaderDocument } from "./workbench-session-fixture.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { Agent, request } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { _electron, chromium } from "playwright";
import { attachmentPrompts, verifySessionAttachments } from "./session-attachment-evidence.mjs";
import {
  externalSamples,
  prepareExternalAttachmentCli,
  recoverExternalAttachmentReceipts,
  verifyExternalAttachmentWrite,
} from "./external-attachment-evidence.mjs";
import { choosePairingImage } from "../../../apps/mobile/scripts/guest-pairing.mjs";
import { prepareConfinedElectronFixture } from "./confined-electron-fixture.mjs";
import {
  findCodeShellWindow,
  launchCodeShellElectron,
  makeIsolatedElectronHome,
  seedOfflinePluginBootstrap,
  verifyElectronMainIdentity,
} from "./electron-harness.mjs";
import { relayFixture, until } from "../../../tests/fixtures/device-relay/relay.mjs";
import * as relayApi from "../../server/dist/index.remote-relay.js";
import { installExternalCliFixture } from "./external-cli-fixture.mjs";
import { startMockProviderServer } from "./mock-provider-server.mjs";

const externalAttachments = process.env.CODESHELL_E2E_EXTERNAL_ATTACHMENTS;
if (externalAttachments) assert.ok(["claude-code", "codex"].includes(externalAttachments));
const checkAttachments =
  !!externalAttachments || process.env.CODESHELL_E2E_SESSION_ATTACHMENTS === "1";
const disableLegacyChat = process.env.CODESHELL_E2E_DISABLE_LEGACY_CHAT === "1";
const pauseExternalInput = process.env.CODESHELL_E2E_PAUSE_EXTERNAL_INPUT === "1";
if (pauseExternalInput) assert.ok(disableLegacyChat && !checkAttachments);
const webRoot = await realpath(process.argv[2]);
const appDir = fileURLToPath(new URL("../", import.meta.url));
const isolated = await makeIsolatedElectronHome("codeshell-session-v2-rn-");
const legacyChatProbe = join(isolated.home, "legacy-chat-probe.jsonl");
const nativeDispatchProbe = join(isolated.home, "native-dispatch-probe.jsonl");
const settledRunsProbe = join(isolated.home, "settled-runs.jsonl");
const externalGate = join(isolated.home, "external-gate-");
const externalStopProbe = join(isolated.home, "external-gate-stops.jsonl");
const nativeFrames = async (receipt) =>
  (await readFile(nativeDispatchProbe, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse)
    .filter(
      ({ inputId, sessionId }) => inputId === receipt.inputId && sessionId === receipt.sessionId,
    );
const projectId = "session-v2-sample-project";
const secondaryProjectId = "session-v2-control-project";
const legacyId = "session-v2-rn-legacy";
const lateText = "A late reply must stay hidden";
const prompts = [
  "V2 first isolated turn",
  "V2 resumed isolated turn",
  "Independent project session B",
  "Authorized project session C",
  "Run during history browsing",
];
const answers = [
  "V2 first isolated answer",
  "V2 resumed isolated answer",
  "Independent project reply B",
  "Authorized project reply C",
  "Live reply after history",
];
const phoneText = "V2 phone input with deliberately lost receipt";
const phoneAnswer = "V2 phone received exactly once";
const repeatText = "V2 phone deliberately sends identical text twice";
const unknownText = "V2 reserved input interrupted before dispatch";
const relayText = "V2 relayed phone input";
const relayAnswer = "V2 relay received exactly once";
const relayExternalText = "V2 relayed external runtime input";
const deliveries = [];
const markedModelPrompts = [...attachmentPrompts, repeatText];
const modelAttachmentDigests = new Map();
const phoneProviderGate = Promise.withResolvers();
const diskEvidence = async (receipt, count, producer = "native") => {
  const transcript = await readFile(
    join(isolated.codeShellHome, "sessions", receipt.sessionId, "transcript.jsonl"),
    "utf8",
  );
  const rows = transcript
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ type, data }) => type === "message" && data.clientMessageId === receipt.inputId);
  assert.deepEqual(
    rows.map((row) => row.id),
    [receipt.turnId],
  );
  assert.equal(count, 1);
  const physicalSubmissions =
    producer === "external"
      ? count
      : disableLegacyChat
        ? (await nativeFrames(receipt)).length
        : undefined;
  return { receipt, persistedInputs: rows.length, providerDeliveries: count, physicalSubmissions };
};
const artifact = async (path) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
let desktop, provider, browser, secondPhone, webServer, relay, page;
let step = "prepare";
const received = [];
const sent = [];
const failures = [];
const responses = (method) => {
  const ids = new Set(
    sent.filter((event) => event.method === method).map((event) => event.requestId),
  );
  return received.filter((event) => ids.has(event.requestId));
};
async function waitFor(check, description) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Missing ${description}`);
}
const data = (value) => {
  try {
    return JSON.parse(String(value));
  } catch {
    return undefined;
  }
};

async function smoke() {
  await seedOfflinePluginBootstrap(isolated.codeShellHome);
  const cli = await installExternalCliFixture(join(isolated.home, "fake-cli"));
  // Use the existing controlled CLI, restricting its MCP client to loopback.
  const cliPath = join(cli.bin, "claude");
  const cliSource = await readFile(cliPath, "utf8");
  assert.ok(cliSource.includes("fetch(bridge.url, {"));
  await writeFile(
    cliPath,
    cliSource
      .replace("import { spawn }", 'import { createHash } from "node:crypto";\nimport { spawn }')
      .replace("fetch(bridge.url, {", "fetch(loopback(bridge.url), {")
      .replace(
        "record.prompt = input.slice(0, 400);",
        `record.prompt = input.slice(0, 400);
    if (input.includes(${JSON.stringify(relayExternalText)})) {
      const content = input.trim().split("\\n").flatMap((line) => JSON.parse(line).message?.content ?? []);
      record.relayInput = content.some((block) => block.type === "text" && block.text.includes(${JSON.stringify(relayExternalText)}));
      record.imageDigests = content.filter((block) => block.type === "image").map(({ source }) =>
        createHash("sha256").update(Buffer.from(source.data, "base64")).digest("hex"));
    }`,
      )
      .replace(
        "if (step.delayMs)",
        "if (step.physicalStart) appendFileSync(step.physicalStart, process.pid + '\\n'); if (step.delayMs)",
      ) +
      `
function loopback(address) {
  if (new URL(address).hostname !== "127.0.0.1") throw new Error("fixture refused a non-loopback bridge");
  return address;
}
`,
  );
  if (externalAttachments)
    await prepareExternalAttachmentCli(cli, externalAttachments, isolated.home);

  const project = join(isolated.home, "project");
  const control = join(isolated.home, "control");
  await Promise.all([mkdir(project), mkdir(control)]);
  const cwd = await realpath(project);
  const controlCwd = await realpath(control);
  await mkdir(join(isolated.codeShellHome, "desktop"), { recursive: true });
  const put = (file, value) => writeFile(join(isolated.codeShellHome, file), JSON.stringify(value));
  await put("desktop/projects.json", {
    version: 2,
    projects: [
      [projectId, "V2 offline work", cwd],
      [secondaryProjectId, "V2 control work", controlCwd],
    ].map(([id, name, path]) => ({
      id,
      name,
      primaryRootId: id + "-root",
      roots: [{ id: id + "-root", name: "Fixture", path, canonicalIdentity: path, addedAt: 1 }],
      createdAt: 1,
      updatedAt: 1,
      lastOpenedAt: 1,
      revision: 1,
    })),
  });
  await put("desktop/trust.json", { [cwd]: "trusted", [controlCwd]: "trusted" });
  provider = await startMockProviderServer({
    async scriptResponse(body) {
      const latest = JSON.stringify(
        body.messages?.filter(({ role }) => role === "user").at(-1) ?? null,
      );
      for (const prompt of markedModelPrompts) if (latest.includes(prompt)) deliveries.push(prompt);
      if (checkAttachments) {
        const prompt = attachmentPrompts.find((text) => latest.includes(text));
        if (prompt) {
          const references = [...latest.matchAll(/sha256: ([0-9a-f]{64})/g)].map(
            (match) => match[1],
          );
          const images = [...latest.matchAll(/data:image\/[^;,]+;base64,([A-Za-z0-9+/=]+)/g)].map(
            (match) => createHash("sha256").update(Buffer.from(match[1], "base64")).digest("hex"),
          );
          modelAttachmentDigests.set(prompt, [...new Set([...references, ...images])]);
        }
      }
      if (latest.includes(unknownText)) deliveries.push(unknownText);
      if (latest.includes(phoneText)) {
        deliveries.push(phoneText);
        await phoneProviderGate.promise;
        return { text: phoneAnswer };
      }
      if (latest.includes(relayText)) {
        deliveries.push(relayText);
        return { text: relayAnswer };
      }
      const messages = JSON.stringify(body.messages);
      const index = Math.max(
        0,
        prompts.findLastIndex((prompt) => messages.includes(prompt)),
      );
      return { text: answers[index] };
    },
  });
  await put("settings.json", {
    credentials: [
      { id: "fixture-key", catalogId: "deepseek", apiKey: "synthetic", baseUrl: provider.baseUrl },
    ],
    modelConnections: [
      {
        id: "fixture-text",
        catalogId: "deepseek",
        tag: "text",
        model: "deepseek-v4-flash",
        credentialId: "fixture-key",
      },
    ],
    defaults: { text: "fixture-text" },
  });
  const key = join(isolated.home, "relay-key.pem");
  const certPath = join(isolated.home, "relay-cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=session-v2-relay",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      certPath,
    ],
    { stdio: "ignore" },
  );
  const cert = await readFile(certPath, "utf8");
  relay = await relayFixture(
    resolve(appDir, "../server"),
    { key: await readFile(key), cert },
    relayApi,
  );
  const relayPort = new URL(relay.origin).port;
  const guard = join(isolated.home, "session-read-network.mjs");
  await writeFile(
    guard,
    `
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
const original = https.request;
await import(${JSON.stringify(new URL("../../../scripts/runtime-cost-smoke-isolation.mjs", import.meta.url).href)});
const localProvider = https.request;
https.request = function (input, ...args) {
  const opts = typeof input === "object" && !(input instanceof URL) ? input : {};
  // The only additional permitted connection is the generated TLS relay.
  if ((opts.hostname ?? opts.host) === "127.0.0.1" && String(opts.port) === ${JSON.stringify(relayPort)} &&
      (opts.path === "/api/v1/remote-hosts/connect" || (typeof opts.path === "string" && opts.path.startsWith("/api/v1/remote-hosts/streams/") && opts.path.length === "/api/v1/remote-hosts/streams/".length + 43))) {
    return original.call(this, { ...opts, ca: ${JSON.stringify(cert)}, rejectUnauthorized: true }, ...args);
  }
  return localProvider.call(this, input, ...args);
};
syncBuiltinESMExports();
`,
  );
  // Withhold the production Host's first reservation response for this one sample.
  // The SQLite commit has happened, while Main cannot ask the producer to run.
  const pausedReservation = join(isolated.home, "reserved-input.json");
  const probe = join(isolated.home, "hold-reservation.mjs");
  await writeFile(
    probe,
    `
import { writeFileSync } from "node:fs";
const port = process.parentPort;
const waiting = new Map();
const text = ${JSON.stringify(unknownText)};
port.on("message", ({ data }) => {
  const input = data?.params?.input?.params;
  if (data?.method === "host/business" && data.params.method === "mobile/sessionV2Reserve" &&
      input?.input?.text === text) {
    const { hostId, projectId, sessionId, operationId, inputId } = input;
    waiting.set(data.id, { hostId, projectId, sessionId, operationId, inputId });
  }
});
const post = port.postMessage.bind(port);
port.postMessage = function (message, ...args) {
  const input = waiting.get(message?.id);
  if (input) {
    waiting.delete(message.id);
    if (message.result?.token) {
      writeFileSync(${JSON.stringify(pausedReservation)}, JSON.stringify({ ...input, hostPid: process.pid }));
      return;
    }
  }
  return post(message, ...args);
};
`,
  );
  const buildFixture = (receiptDirectory) =>
    prepareConfinedElectronFixture({
      appDir,
      isolated,
      origin: provider.origin,
      receiptDirectory,
      guardModule: new URL("file://" + guard).href,
      hostProbeModule: new URL("file://" + probe).href,
    });
  let fixture = await buildFixture(isolated.home);
  const registration = {
    relayOrigin: relay.origin,
    publicOrigin: relay.publicOrigin,
    hostId: relay.hostId,
    environmentId: randomUUID(),
    credential: relay.credential,
    credentialEpoch: 1,
    protocolVersion: 1,
    name: "Isolated relay fixture",
  };
  const grantPath = join(isolated.userDataDir, "mobile-remote", "relay.enc");
  await mkdir(resolve(grantPath, ".."), { recursive: true });
  const fixtureCiphertext = randomUUID();
  await writeFile(grantPath, fixtureCiphertext, { mode: 0o600 });
  const bootstrap = join(isolated.home, "loopback.cjs");
  const holdExternalInput = `
    if (request.params.clientMessageId === "external-held-stop") {
      const fs = process.getBuiltinModule("node:fs");
      const path = ${JSON.stringify(externalGate)} + request.params.clientMessageId;
      fs.writeFileSync(path, "checked staged image before final authority");
      for (let attempt = 0; !fs.existsSync(path + ".go"); attempt++) {
        if (attempt >= 250) throw Error("External input test gate timed out");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  `;
  // Exercise the packaged entry points with their legacy chat parser and
  // handler disabled. Other legacy events still exercise their real routes.
  const legacyChatGuard = disableLegacyChat
    ? `
const { registerHooks } = require("node:module");
const { appendFileSync } = require("node:fs");
const probe = ${JSON.stringify(legacyChatProbe)};
const physicalProbe = ${JSON.stringify(nativeDispatchProbe)};
const settledRuns = ${JSON.stringify(settledRunsProbe)};
const main = ${JSON.stringify(new URL("out/main/", new URL("../", import.meta.url)).href)};
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.startsWith(main) || loaded.format !== "module") return loaded;
    let source = String(loaded.source);
    for (const [marker, variable, kind, stop] of [
      ["function parseMobileClientEvent(value) {", "value", "parser", "return undefined;"],
      ["async function handleClientEvent(ctx, event) {", "event", "handler", "throw Error('Legacy chat handler disabled');"],
    ]) {
      if (!source.includes(marker)) continue;
      if (source.indexOf(marker) !== source.lastIndexOf(marker)) throw Error("Ambiguous legacy chat guard");
      appendFileSync(probe, JSON.stringify({ kind, installed: true, url }) + "\\n");
      source = source.replace(marker, marker + " if (" + variable + '?.type === "chat.send") { ' +
        "requireProbe(" + JSON.stringify(kind) + "); " + stop + " }");
    }
    const dispatch = "bridge.injectWorkerMessage(line, meta);";
    if (source.includes("function injectMobileRunAndAwaitAcceptance(") && source.includes(dispatch)) {
      if (source.indexOf(dispatch) !== source.lastIndexOf(dispatch)) throw Error("Ambiguous worker probe");
      source = source.replace(dispatch,
        'const physical = JSON.parse(line);' +
        'if (physical.params?.sessionInputToken) process.getBuiltinModule("node:fs").appendFileSync(' +
        JSON.stringify(physicalProbe) + ', JSON.stringify({ id: physical.id, inputId: physical.params.clientMessageId, ' +
        'sessionId: physical.params.sessionId, nativeConnectionId: physical.params.configuredModel?.id, ' +
        'permissionMode: physical.params.permissionMode }) + "\\\\n"); ' + dispatch);
    }
    const settleRun = "this.runs.delete(String(requestId));";
    if (source.includes("settleRun(requestId) {") && source.includes(settleRun)) {
      if (source.indexOf(settleRun) !== source.lastIndexOf(settleRun)) throw Error("Ambiguous run settlement probe");
      source = source.replace(settleRun,
        'if (this.runs.delete(String(requestId))) process.getBuiltinModule("node:fs").appendFileSync(' +
        JSON.stringify(settledRuns) + ', JSON.stringify(String(requestId)) + "\\\\n");');
    }
    if (${pauseExternalInput}) {
      const marker = "              const final = await this.authorize(viewer, device, sessionId);";
      if (source.includes("External queued submission was revoked")) {
        if (source.split(marker).length !== 2) throw Error("Ambiguous external attachment test gate");
        source = source.replace(marker, ${JSON.stringify(holdExternalInput)} + marker);
      }
      const stop = source.match(/function cancelMobileRunAdmissions\\(owner, (sessionId\\d*)\\) \\{/);
      if (stop)
        source = source.replace(stop[0], stop[0] + 'process.getBuiltinModule("node:fs").appendFileSync(' +
          ${JSON.stringify(JSON.stringify(externalStopProbe))} + ', JSON.stringify(' + stop[1] + ') + "\\\\n");');
    }
    if (source === String(loaded.source)) return loaded;
    source += '\\nfunction requireProbe(kind) { process.getBuiltinModule("node:fs").appendFileSync(' +
      JSON.stringify(probe) + ', JSON.stringify({ kind, blocked: true }) + "\\\\n"); }\\n';
    return { ...loaded, source };
  }
});
`
    : "";
  await writeFile(
    bootstrap,
    `
const { safeStorage } = require("electron");
const decrypt = safeStorage.decryptStringAsync.bind(safeStorage);
const available = safeStorage.isAsyncEncryptionAvailable.bind(safeStorage);
safeStorage.isAsyncEncryptionAvailable = () => available().then(() => true);
safeStorage.decryptStringAsync = (value) => {
  if (process.env.HOME === ${JSON.stringify(isolated.home)} && value.toString() === ${JSON.stringify(fixtureCiphertext)})
    return Promise.resolve({ result: ${JSON.stringify(JSON.stringify(registration))}, shouldReEncrypt: false });
  return decrypt(value);
};
require("node:os").networkInterfaces = () => ({});
require("node:os").hostname = () => "Session v2 fixture";
require("node:module").syncBuiltinESMExports();
${legacyChatGuard}
`,
  );
  const root = join(isolated.codeShellHome, "sessions");
  const { SessionManager } = await import("@cjhyy/code-shell-core");
  const { readOutputJournal, SessionOutputJournal } =
    await import("@cjhyy/code-shell-core/internal");
  const legacyStaging = join(isolated.home, "legacy-staging");
  const manager = new SessionManager(legacyStaging);
  await mkdir(join(root, legacyId), { recursive: true });
  const legacy = manager.create(cwd, "fixture", "fixture", legacyId, null, "desktop");
  manager.saveStateOrUpdateFields(legacy.state, {
    project: { projectId, mainRootId: projectId + "-root" },
    title: "Old work entry",
  });
  const legacyTurn = legacy.transcript.appendMessage("user", "Old visible message").id;
  manager.startSessionRun(legacy.state, legacyTurn);
  const legacyReply = "Old completed answer";
  legacy.transcript.sync();
  manager.saveStateOrUpdateFields(legacy.state, { status: "completed" });
  step = "launch built Desktop";
  const launchDesktop = () =>
    launchCodeShellElectron(
      {
        ...isolated,
        appDir,
        mainEntry: fixture.mainEntry,
        env: {
          ...fixture.env,
          CODESHELL_E2E_MOCK_KEYCHAIN: "1",
          PATH: cli.bin + ":" + fixture.env.PATH,
          CODE_SHELL_EXTERNAL_CLI_DIR: cli.bin,
        },
        mainBootstrap: bootstrap,
      },
      {
        launch: (options) =>
          _electron.launch({
            ...options,
            args: [...options.args, "--use-mock-keychain", "--password-store=basic"],
            executablePath: createRequire(import.meta.url)("electron"),
          }),
      },
    );
  desktop = await launchDesktop();
  let desk = await findCodeShellWindow(desktop);
  await desk.evaluate(() =>
    window.codeshell.onDesktopHostStatus((status) => {
      window.sessionReadTestHost = status;
    }),
  );
  await desk.waitForFunction(() => window.sessionReadTestHost === "ready");
  const main = await verifyElectronMainIdentity(desktop, {
    home: isolated.home,
    executable: createRequire(import.meta.url)("electron"),
  });
  const sessionId = await createWorkbenchDraft(desk, projectId);
  const sessionB = await createWorkbenchDraft(desk, projectId);
  const sessionC = await createWorkbenchDraft(desk, secondaryProjectId);
  const run = async (index, sid = sessionId, root = cwd, project = projectId) => {
    await desk.evaluate(
      ({ prompt, cwd, projectId, sessionId, index }) => {
        window.fixtureReadRun = window.codeshell.run(prompt, {
          cwd,
          projectId,
          sessionId,
          clientMessageId: "fixture-turn-" + index,
        });
      },
      { prompt: prompts[index], cwd: root, projectId: project, sessionId: sid, index },
    );
    await Promise.all([fixture.assertWorker(desktop), desk.evaluate(() => window.fixtureReadRun)]);
  };
  step = "first production workbench turn";
  await run(2, sessionB);
  await run(3, sessionC, controlCwd, secondaryProjectId);
  await run(0);
  const pairing = await desk.evaluate(() => window.codeshell.mobileRemote.start({ mode: "lan" }));
  const pairUrl = new URL(pairing.pairingUrl);
  assert.equal(pairUrl.hostname, "127.0.0.1");
  await loadReaderDocument(desk);
  const desktopHello = await desk.evaluate(() => window.codeshell.sessionV2.initialize());
  const scope = { hostId: desktopHello.hostId, projectId, sessionId };
  const readDesktop = () =>
    desk.evaluate(async (scope) => {
      const service = window.codeshell.sessionV2;
      let page;
      do {
        page = await service.readOutput(scope);
      } while (page.journal.status === "ok" && !page.journal.complete);
      return service.output(scope);
    }, scope);
  const directory = await desk.evaluate(
    (scope) =>
      window.codeshell.sessionV2.listSessions({
        hostId: scope.hostId,
        projectId: scope.projectId,
      }),
    scope,
  );
  const row = directory.sessions.find((session) => session.sessionId === sessionId);
  assert.ok(row, "production Desktop run registered in the Host directory");
  const firstDesktop = await readDesktop();
  assert.ok(firstDesktop.items.some((item) => item.preview?.includes(answers[0])));
  // Optional, independently observed native simulator exercise on this same fixture.
  const simulatorEvidence = process.env.CODESHELL_SESSION_V2_SIM_EVIDENCE;
  if (simulatorEvidence) {
    const qr = createRequire(import.meta.url)("qrcode");
    const { pairingUrl } = await desk.evaluate(() => window.codeshell.mobileRemote.pairingUrl());
    const path = join(simulatorEvidence, "sim-pairing.png");
    await writeFile(path, await qr.toBuffer(pairingUrl, { width: 420 }), { mode: 0o600 });
    console.log("STEP waiting for local simulator", path);
    for (let index = 0; index < 180; index++) {
      if (
        await readFile(join(simulatorEvidence, "sim-finished")).then(
          () => true,
          () => false,
        )
      )
        break;
      await delay(1000);
    }
  }

  webServer = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, "http://127.0.0.1").pathname;
      const file = resolve(webRoot, "." + (pathname === "/" ? "/index.html" : pathname));
      if (!file.startsWith(webRoot + "/")) return res.writeHead(403).end();
      const ext = file.split(".").pop();
      const mime = {
        html: "text/html",
        js: "application/javascript",
        css: "text/css",
        png: "image/png",
        ttf: "font/ttf",
        ico: "image/x-icon",
        json: "application/json",
      }[ext];
      const bytes = await readFile(file);
      res.writeHead(200, mime ? { "content-type": mime } : {}).end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((done) => webServer.listen(0, "127.0.0.1", done));
  const web = `http://127.0.0.1:${webServer.address().port}`;
  const phoneOrigin = checkAttachments ? pairUrl.origin : web;
  let mobileSocket, hostSocket, secondaryAuth, holdOutput, delayedReply;
  let socketGeneration = 0;
  let dropInputReceipt = false;
  let droppedInputId;
  const heldReceipts = [];
  let duplicateConsent = false;
  const thumbnailReplies = [];
  const launchPhone = async (primary) => {
    const context = await chromium.launchPersistentContext(
      join(isolated.home, primary ? "phone-profile" : "other-phone-profile"),
      {
        executablePath: process.env.CODESHELL_TEST_CHROMIUM,
        viewport: { width: 420, height: 880 },
        locale: "zh-CN",
        isMobile: true,
        hasTouch: true,
        // The fixture serves the Expo assets on the Host origin for real HTTP
        // cookie handling. Chromium classifies fulfilled pages as public.
        ...(checkAttachments && {
          args: ["--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets"],
        }),
      },
    );
    const view = context.pages()[0] ?? (await context.newPage());
    view.setDefaultTimeout(15000);
    view.on("pageerror", (error) => failures.push(error.message));
    if (externalAttachments)
      view.on("response", (response) => {
        const url = new URL(response.url());
        if (
          url.pathname === "/api/v1/session-attachments/content" &&
          url.searchParams.get("variant") === "thumbnail"
        )
          thumbnailReplies.push({
            primary,
            attachmentId: url.searchParams.get("attachmentId"),
            status: response.status(),
          });
      });
    await view.route("**/*", async (route) => {
      const request = new URL(route.request().url());
      if (
        checkAttachments &&
        request.origin === pairUrl.origin &&
        /^(?:\/$|\/_expo\/|\/assets\/|\/favicon\.)/.test(request.pathname)
      ) {
        return route.fulfill({ response: await route.fetch({ url: web + request.pathname }) });
      }
      if (request.origin === web || request.origin === pairUrl.origin) return route.continue();
      if (request.hostname === "codeshell.site")
        return route.fulfill({
          json: { authenticated: false, cloudTarget: null, registrationAllowed: true },
        });
      return route.abort();
    });
    if (checkAttachments) {
      if (primary) {
        view.on("websocket", (socket) => {
          socket.on("framesent", ({ payload }) => {
            const event = data(payload);
            if (event) sent.push(event);
          });
          socket.on("framereceived", ({ payload }) => {
            const event = data(payload);
            if (event) received.push(event);
          });
          socket.on("socketerror", (error) => failures.push(error));
        });
      }
      return [context, view];
    }
    await view.routeWebSocket("**/ws", (socket) => {
      const host = socket.connectToServer();
      const generation = primary ? ++socketGeneration : 0;
      if (primary) {
        mobileSocket = socket;
        hostSocket = host;
      }
      socket.onMessage((value) => {
        const event = data(value);
        if (primary && event) sent.push({ ...event, generation });
        host.send(value);
        if (primary && event?.type === "goal.consent.reply" && duplicateConsent) {
          duplicateConsent = false;
          host.send(value);
        }
      });
      host.onMessage((value) => {
        const event = data(value);
        if (primary && event) received.push({ ...event, generation });
        if (primary && dropInputReceipt && event?.result?.receipt?.status === "accepted") {
          dropInputReceipt = false;
          droppedInputId = event.result.receipt.inputId;
          host.close();
          socket.close();
          return;
        }
        // Hold only the recovery reply. A visible turn alone must not clear the draft.
        if (
          primary &&
          droppedInputId &&
          event?.result?.inputId === droppedInputId &&
          event.result.status === "accepted"
        ) {
          heldReceipts.push(() => socket.send(value));
          return;
        }
        if (!primary && event?.type === "auth.ok") secondaryAuth = event;
        if (
          primary &&
          holdOutput &&
          event?.result?.sessionId === sessionId &&
          event.result.items?.some(({ preview }) => preview === lateText)
        ) {
          holdOutput = false;
          delayedReply = () => socket.send(value);
          return;
        }
        socket.send(value);
        if (event?.type === "session.v2.reply" && event.result?.items?.length) socket.send(value);
      });
    });
    return [context, view];
  };
  [browser, page] = await launchPhone(true);

  step = "RN Web QR pairing and work session selection";
  console.log("STEP", step);
  const loadingBundle = page.waitForResponse(
    (response) => response.ok() && response.url().includes("/static/js/web/index-"),
  );
  await page.goto(phoneOrigin);
  const bundle = await loadingBundle;
  const bundlePath = new URL(bundle.url()).pathname;
  const bundleHash = createHash("sha256")
    .update(await bundle.body())
    .digest("hex");
  assert.equal(bundleHash, await artifact(join(webRoot, bundlePath.replace(/^\//, ""))));
  console.log("RN_LOADED", bundlePath, bundleHash);
  await page.getByRole("button", { name: "跳过登录，扫码直连" }).click();
  await choosePairingImage(page, pairUrl.href);
  await waitFor(
    () => received.find((event) => event.type === "auth.ok"),
    "authenticated RN socket",
  );
  const auth = received.find((event) => event.type === "auth.ok");
  const scopedCatalog = async (label, legacyOnly) => {
    const requestId = "review-" + label;
    const generation = socketGeneration;
    const cwds = [cwd];
    hostSocket.send(
      JSON.stringify({
        type: "session.list",
        requestId,
        cwds,
        ...(legacyOnly ? { legacyOnly: true } : {}),
      }),
    );
    const reply = await waitFor(
      () =>
        received.find(
          (event) =>
            event.type === "session.list.ok" &&
            event.requestId === requestId &&
            event.generation === generation,
        ),
      "session.list.ok after " + label,
    );
    console.log(
      "SCOPED_CATALOG",
      JSON.stringify({
        label,
        generation,
        cwds,
        legacyOnly,
        rows: reply.sessions.map(({ id, cwd }) => ({ id, cwd })),
      }),
    );
    return reply.sessions;
  };
  if (!checkAttachments) {
    const beforeLegacy = await scopedCatalog("before-legacy-commit", true);
    assert.ok(!beforeLegacy.some((row) => row.id === legacyId));
  }
  assert.equal(auth.sessionReadHostId, desktopHello.hostId);
  const rnRow = await waitFor(
    () =>
      responses("session-v2/sessions/list")
        .flatMap((event) => event.result?.sessions ?? [])
        .find((session) => session.sessionId === sessionId),
    "RN received the v2 catalog row",
  );
  await page.getByRole("button", { name: "V2 offline work", exact: true }).click();
  await page.getByText(rnRow.title, { exact: true }).first().click();
  await page.getByText(answers[0], { exact: true }).first().waitFor();
  await page.getByText(prompts[0], { exact: true }).first().waitFor();
  const read = await waitFor(
    () =>
      responses("session-v2/sessions/readOutput").find((event) =>
        event.result?.items.some((item) => item.preview?.includes(answers[0])),
      )?.result,
    "RN first output page",
  );
  // A title may append after the Desktop's first read. Compare the exact
  // immutable prefix that the phone actually obtained from the same journal.
  const desktopPage = await desk.evaluate(
    (params) => window.codeshell.sessionV2.readOutput(params),
    {
      ...scope,
      after: read.journal.from,
      through: read.journal.through,
    },
  );
  assert.deepEqual(read.items, desktopPage.items);
  assert.deepEqual(read.turns, desktopPage.turns);
  const user = page.getByRole("button", { name: "查看条目详情 · 你", exact: true }).first();
  await user.click();
  await waitFor(
    () =>
      responses("session-v2/sessions/readItem").find((event) => event.result?.text === prompts[0]),
    "clicked Item detail through Host",
  );
  await page.getByText(prompts[0], { exact: true }).nth(1).waitFor();
  await user.click();

  if (checkAttachments) {
    step = "send and open Item attachments through the Expo work session";
    const samples = externalAttachments ? externalSamples() : undefined;
    if (externalAttachments) {
      const modelKey = externalAttachments === "codex" ? "codex/gpt-5.6-sol" : "claude-code/sonnet";
      const legacyPath = join(cwd, "legacy-source.png");
      await writeFile(legacyPath, samples[0].buffer);
      const seed = await desk.evaluate(
        async ({ cwd, sessionId, modelKey, legacyPath }) => {
          const api = window.codeshell.externalRuntime;
          const started = await api.start({ cwd, sessionId, modelKey, permissionMode: "default" });
          return api.send({
            sessionId,
            submissionTarget: started.submissionTarget,
            clientMessageId: "history-external-thread",
            text: "Establish this fixture thread",
            attachments: [{ path: legacyPath, kind: "image", mime: "image/png" }],
          });
        },
        { cwd, sessionId, modelKey, legacyPath },
      );
      assert.equal(seed.reason, "completed");
      await page.getByRole("tab", { name: "会话", exact: true }).click();
      await page.getByRole("button", { name: "V2 offline work", exact: true }).click();
      await page.getByText(rnRow.title, { exact: true }).first().click();
      await page.getByText("Establish this fixture thread", { exact: true }).first().waitFor();
    }
    const externalWrites = [];
    const attachments = await verifySessionAttachments({
      page,
      newPhone: async () => {
        let otherPage;
        [secondPhone, otherPage] = await launchPhone(false);
        return otherPage;
      },
      desk,
      phoneOrigin,
      cwd,
      auth,
      scope,
      title: rnRow.title,
      readDesktop,
      ...(externalAttachments
        ? {
            samples,
            crossSession: sessionB,
            thumbnails: true,
            async beforeRevoke(entries, getAttachment) {
              await waitFor(
                () =>
                  entries.every(({ ref }) =>
                    [true, false].every((primary) =>
                      thumbnailReplies.some(
                        (row) =>
                          row.primary === primary &&
                          row.attachmentId === ref.attachmentId &&
                          row.status === 200,
                      ),
                    ),
                  ),
                "visible thumbnails requested by each production phone",
              );
              const invocations = () =>
                externalAttachments === "codex" ? cli.codexEvents() : cli.invocations();
              const count = (rows) =>
                rows.filter(
                  (row) =>
                    externalAttachments !== "codex" ||
                    ["scripted-turn", "turn"].includes(row.event),
                ).length;
              const before = count(await invocations());
              const rejected = await recoverExternalAttachmentReceipts({
                phoneOrigin,
                auth,
                sent,
                writes: externalWrites,
              });
              assert.equal(count(await invocations()), before);
              const persisted = (await readFile(join(root, sessionId, "transcript.jsonl"), "utf8"))
                .trim()
                .split("\n")
                .map(JSON.parse);
              for (const id of rejected) {
                assert.ok(!persisted.some(({ data }) => data?.clientMessageId === id));
                assert.equal((await nativeFrames({ sessionId, inputId: id })).length, 0);
              }
              const history = await readDesktop();
              const old = history.items.find(
                ({ preview }) => preview === "Establish this fixture thread",
              );
              assert.equal(old?.kind, "session_user_message");
              assert.equal(old.attachmentsUnavailable, true);
              assert.equal(old.attachments, undefined);
              assert.ok(!JSON.stringify(old).includes(cwd));
              const selected = entries.find(
                ({ write }) => write.receipt.inputId === externalWrites[0].receipt.inputId,
              );
              const path = join(
                cwd,
                ".code-shell",
                "attachments",
                sessionId,
                externalWrites[0].leaf,
              );
              const bytes = await readFile(path);
              const corrupted = Buffer.from(bytes);
              corrupted[corrupted.length - 1] ^= 1;
              for (const variant of [{}, { variant: "thumbnail" }]) {
                assert.equal(
                  (
                    await getAttachment({
                      ...old.detail,
                      attachmentId: selected.ref.attachmentId,
                      ...variant,
                    })
                  ).status,
                  410,
                );
                try {
                  await writeFile(path, corrupted);
                  assert.equal((await getAttachment({ ...selected.ref, ...variant })).status, 410);
                  await writeFile(path, bytes.subarray(0, -1));
                  assert.equal((await getAttachment({ ...selected.ref, ...variant })).status, 410);
                } finally {
                  await writeFile(path, bytes);
                }
                assert.equal((await getAttachment({ ...selected.ref, ...variant })).status, 200);
              }
              console.log(
                "EXTERNAL_RECEIPTS",
                JSON.stringify({
                  sameId: externalWrites.length,
                  conflict: -32022,
                  addedPhysical: 0,
                  rejected,
                  oldUnavailable: true,
                  corruptDigest: 410,
                  corruptSize: 410,
                }),
              );
              console.log("EXTERNAL_VISIBLE_THUMBNAILS", JSON.stringify(thumbnailReplies));
            },
          }
        : {}),
      async verifyWrite(prompt, item, sha256) {
        if (externalAttachments) {
          const { input, leaf, ...write } = await verifyExternalAttachmentWrite({
            prompt,
            item,
            sha256,
            cli,
            kind: externalAttachments,
            sent,
            received,
            sessionDir: join(root, sessionId),
            cwd,
            uploads: join(isolated.userDataDir, "mobile-remote", "uploads"),
          });
          externalWrites.push({ input, leaf, receipt: write.receipt });
          return write;
        }
        const method = "session-v2/sessions/submitInput";
        const matching = sent.filter(
          (event) => event.method === method && event.params.input.text === prompt,
        );
        assert.equal(matching.length, 1);
        assert.ok(!sent.some((event) => event.type === "chat.send" && event.text === prompt));
        const { requestId, params } = matching[0];
        assert.equal(params.channel, "mobile");
        assert.equal(params.input.attachments.length, 1);
        const receipt = await waitFor(
          () => received.find((event) => event.requestId === requestId)?.result?.receipt,
          "accepted work input receipt for " + prompt,
        );
        assert.equal(receipt.status, "accepted");
        assert.equal(receipt.operationId, params.operationId);
        assert.equal(receipt.inputId, params.inputId);
        assert.equal(receipt.turnId, item.turnId);
        const transcript = await readFile(
          join(isolated.codeShellHome, "sessions", receipt.sessionId, "transcript.jsonl"),
          "utf8",
        );
        const owned = transcript
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter(
            ({ type, data }) => type === "message" && data.clientMessageId === receipt.inputId,
          );
        assert.deepEqual(
          owned.map(({ id }) => id),
          [item.turnId],
        );
        assert.equal(owned[0].data.historyAttachments.text, prompt);
        assert.deepEqual(
          owned[0].data.historyAttachments.files.map(({ attachmentId }) => attachmentId),
          item.attachments.map(({ attachmentId }) => attachmentId),
        );
        const raw = readOutputJournal(root, receipt.sessionId, {
          after: item.detail.after,
          maxFrames: 2,
        });
        assert.equal(raw.status, "ok");
        const first = raw.frames[0];
        assert.equal(item.itemId, createHash("sha256").update(first.cursor).digest("hex"));
        const fragments = first.fragment?.total ?? 0;
        assert.equal(fragments, prompt.length === 36_000 ? 2 : 0);
        if (prompt.length >= 30_000) {
          const detail = await desk.evaluate(
            (params) => window.codeshell.sessionV2.readItem(params),
            item.detail,
          );
          assert.equal(detail.text, prompt);
          assert.equal(detail.truncated, false);
        }
        const modelExecutions = deliveries.filter((text) => text === prompt).length;
        const physicalSubmissions = (await nativeFrames(receipt)).length;
        assert.equal(modelExecutions, 1);
        assert.deepEqual(modelAttachmentDigests.get(prompt), [sha256]);
        if (disableLegacyChat) assert.equal(physicalSubmissions, 1);
        return {
          method,
          requestId,
          operationId: receipt.operationId,
          inputId: receipt.inputId,
          turnId: receipt.turnId,
          chars: prompt.length,
          fragments,
          physicalSubmissions: disableLegacyChat ? physicalSubmissions : undefined,
          persistedInputs: owned.length,
          modelExecutions,
          modelAttachmentSha256: sha256,
        };
      },
    });
    assert.deepEqual(failures, []);
    console.log(JSON.stringify({ ...(await loadedArtifacts()), externalAttachments, attachments }));
    return;
  }

  async function loadedArtifacts() {
    return {
      platform: "RN Web Chromium mobile viewport + macOS Electron",
      worktree: resolve(appDir, "../.."),
      files: {
        main: await artifact(join(appDir, "out/main/index.mjs")),
        host: await artifact(join(appDir, "out/main/desktop-host.mjs")),
        preload: await artifact(join(appDir, "out/preload/index.cjs")),
        rnWeb: bundleHash,
      },
      mainPid: main.pid,
    };
  }

  step = "reconnect and retain ordered Item/Turn history";
  console.log("STEP", step);
  const draft = page.getByPlaceholder("给 CodeShell 发消息", { exact: true });
  const draftText = "V2 offline unsent draft";
  await draft.fill(draftText);
  const checkpoint = responses("session-v2/sessions/readOutput")
    .map((event) => event.result?.journal)
    .filter((journal) => journal?.status === "ok")
    .at(-1).next;
  assert.ok(
    await page.evaluate(
      (cursor) =>
        Object.keys(localStorage).some(
          (key) =>
            key.endsWith(".cs.sessionReadCheckpoints") &&
            localStorage.getItem(key)?.includes(cursor),
        ),
      checkpoint,
    ),
  );
  const before = sent.length;
  hostSocket.close();
  mobileSocket.close();
  await run(1);
  await page.getByText(answers[1], { exact: true }).first().waitFor();
  assert.equal(await draft.inputValue(), draftText);
  assert.equal(await page.getByText(prompts[0], { exact: true }).count(), 1);
  assert.equal(await page.getByText(prompts[1], { exact: true }).count(), 1);
  const resumed = sent
    .slice(before)
    .filter((event) => event.method === "session-v2/sessions/readOutput");
  assert.ok(resumed.some((event) => event.params.after === checkpoint));
  const secondDesktop = await readDesktop();
  const ordered = new Map();
  const turns = new Map();
  for (const { result } of responses("session-v2/sessions/readOutput")) {
    for (const item of result?.items ?? []) ordered.set(item.itemId, item);
    for (const turn of result?.turns ?? []) turns.set(turn.turnId, turn);
  }
  assert.deepEqual([...ordered.values()], secondDesktop.items);
  assert.deepEqual(
    [...turns.values()].sort((a, b) => a.sequence - b.sequence),
    secondDesktop.turns,
  );
  assert.ok(
    !sent.some(
      (event) =>
        event.sessionId === sessionId &&
        ["session.history", "session.sync", "session.output", "session.historyView"].includes(
          event.type,
        ),
    ),
  );

  step = "RN Web work input and lost durable receipt";
  console.log("STEP", step);
  await draft.fill(phoneText);
  dropInputReceipt = true;
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const phoneSubmit = await waitFor(
    () => sent.find((event) => event.method === "session-v2/sessions/submitInput"),
    "production phone submit",
  );
  const phoneReceipt = await waitFor(
    () => received.find(({ requestId }) => requestId === phoneSubmit.requestId)?.result?.receipt,
    "durable receipt dropped by the connection fixture",
  );
  assert.equal(phoneReceipt.status, "accepted");
  assert.equal(phoneReceipt.operationId, phoneSubmit.params.operationId);
  assert.equal(phoneReceipt.inputId, phoneSubmit.params.inputId);
  await waitFor(
    () => deliveries.includes(phoneText),
    "the controlled provider is holding the physical delivery",
  );
  await diskEvidence(phoneReceipt, deliveries.filter((text) => text === phoneText).length);
  assert.equal(
    responses("session-v2/sessions/readOutput").some(({ result }) =>
      result?.turns?.some(
        ({ turnId, status }) => turnId === phoneReceipt.turnId && status.kind === "terminal",
      ),
    ),
    false,
  );
  assert.equal(
    received.some(
      ({ type, clientMessageId }) =>
        type === "chat.accepted" && clientMessageId === phoneReceipt.inputId,
    ),
    false,
  );
  console.log("DURABLE_WHILE_ACTIVE", phoneReceipt.turnId);
  phoneProviderGate.resolve();
  await page.getByText(phoneAnswer, { exact: true }).first().waitFor();
  const recovered = await waitFor(
    () =>
      responses("session-v2/sessions/getInputReceipt").find(
        ({ generation, result }) =>
          generation > phoneSubmit.generation && result?.turnId === phoneReceipt.turnId,
      ),
    "reconnected phone automatically queried the original receipt",
  );
  assert.equal(recovered.result.status, "accepted");
  assert.equal(recovered.result.inputId, phoneReceipt.inputId);
  assert.equal(recovered.result.operationId, phoneReceipt.operationId);
  assert.equal(await draft.inputValue(), phoneText);
  assert.ok(heldReceipts.length > 0);
  droppedInputId = undefined;
  for (const deliver of heldReceipts.splice(0)) deliver();
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
  assert.equal(
    sent.filter(
      ({ method, params }) =>
        method === "session-v2/sessions/submitInput" && params.inputId === phoneReceipt.inputId,
    ).length,
    1,
  );
  assert.ok(!sent.some((event) => event.type === "chat.send" && event.text === phoneText));
  const directInputEvidence = await diskEvidence(
    phoneReceipt,
    deliveries.filter((text) => text === phoneText).length,
  );
  if (disableLegacyChat) assert.equal((await nativeFrames(phoneReceipt)).length, 1);
  const directKey = {
    ...scope,
    operationId: phoneReceipt.operationId,
    inputId: phoneReceipt.inputId,
  };
  const directCall = async (method, params) => {
    const requestId = "direct-check-" + randomUUID();
    const generation = socketGeneration;
    hostSocket.send(JSON.stringify({ type: "session.v2.read", method, params, requestId }));
    return waitFor(
      () =>
        received.find((event) => event.generation === generation && event.requestId === requestId),
      method,
    );
  };
  assert.equal(
    (
      await directCall("session-v2/sessions/submitInput", {
        ...phoneSubmit.params,
        input: { ...phoneSubmit.params.input, text: "conflicting direct input" },
      })
    ).error?.code,
    -32022,
  );
  const invalidInputs = [
    { queue: true },
    { deviceId: "another-device" },
    { configuredModel: {} },
    { text: "   " },
    { text: "x".repeat(512 * 1024 + 1) },
    { permissionMode: "invalid" },
    { modelKey: "invalid/model" },
    { modelKey: "codex/model", nativeConnectionId: "native" },
    {
      attachments: [
        {
          transport: "upload",
          clientId: "file",
          name: "unsafe",
          mime: "../path",
          size: 1,
          uploadId: "invalid",
        },
      ],
    },
  ];
  for (const [index, fields] of invalidInputs.entries()) {
    const key = { ...scope, inputId: "invalid-input-" + index, operationId: "invalid-op-" + index };
    const reply = await directCall("session-v2/sessions/submitInput", {
      ...key,
      channel: "mobile",
      input: { text: "Not a physical send", ...fields },
    });
    assert.equal(reply.error?.code, -32602);
    assert.equal(
      (await directCall("session-v2/sessions/getInputReceipt", key)).result?.status,
      "missing",
    );
    assert.equal((await nativeFrames(key)).length, 0);
  }
  console.log("INVALID_INPUTS", invalidInputs.length);
  const directTurn = await waitFor(
    () =>
      responses("session-v2/sessions/readOutput")
        .flatMap(({ result }) => result?.turns ?? [])
        .find(({ turnId, status }) => turnId === phoneReceipt.turnId && status.kind === "terminal"),
    "the accepted turn's independent terminal output",
  );
  assert.equal(directTurn.status.reason, "completed");
  const beforeRelay = await readDesktop();
  console.log(
    "DIRECT_INPUT",
    JSON.stringify({
      submitRequestId: phoneSubmit.requestId,
      submitGeneration: phoneSubmit.generation,
      receiptGeneration: socketGeneration,
      ...directInputEvidence,
      terminal: directTurn.status,
    }),
  );
  await draft.fill(draftText);

  const body = (view, value) => view.getByText(value, { exact: true });
  const saved = (view) =>
    view.evaluate(() => {
      const key = Object.keys(localStorage).find((key) =>
        key.endsWith(".cs.sessionReadCheckpoints"),
      );
      return key ? JSON.parse(localStorage.getItem(key)) : [];
    });
  const progress = async (view, sid) =>
    (await saved(view)).find(([key]) => JSON.parse(key)[3] === sid)?.[1];
  const titleFor = async (sid, project = projectId) =>
    (
      await desk.evaluate((params) => window.codeshell.sessionV2.listSessions(params), {
        hostId: scope.hostId,
        projectId: project,
      })
    ).sessions.find((row) => row.sessionId === sid).title;
  const choose = async (view, title) => {
    await view.getByRole("button", { name: "会话与项目", exact: true }).click();
    await view.getByRole("tab", { name: "时间", exact: true }).click();
    await view.getByPlaceholder("搜索会话或项目").fill(title);
    await body(view, title).last().click();
  };
  const pair = async (view, name, title) => {
    await view.goto(web);
    await view.getByRole("button", { name: "跳过登录，扫码直连" }).click();
    const pairing = await desk.evaluate(() => window.codeshell.mobileRemote.pairingUrl());
    await choosePairingImage(view, pairing.pairingUrl);
    await view.getByRole("button", { name, exact: true }).click();
    await body(view, title).first().click();
  };
  const outputRequest = "session-v2/sessions/readOutput";
  const compareDetail = async (item, label) => {
    const button = page
      .getByRole("button", { name: "查看条目详情 · " + label, exact: true })
      .locator("..")
      .filter({ has: body(page, item.preview.trim()) })
      .getByRole("button", { name: "查看条目详情 · " + label, exact: true });
    const start = received.length;
    await button.click();
    const value = await waitFor(
      () =>
        received
          .slice(start)
          .map((event) => event.result)
          .find((result) => result?.itemId === item.itemId),
      "phone requested old Item detail",
    );
    assert.deepEqual(
      value,
      await desk.evaluate((params) => window.codeshell.sessionV2.readItem(params), item.detail),
    );
    await button.click();
    return value.text;
  };
  const titleA = await titleFor(sessionId);
  const titleB = await titleFor(sessionB);
  const titleC = await titleFor(sessionC, secondaryProjectId);
  step = "A-B-A selection and unregistered legacy route";
  await choose(page, titleB);
  await body(page, answers[2]).first().waitFor();
  assert.equal(await draft.inputValue(), "");
  await draft.fill("draft in B");
  await choose(page, titleA);
  await body(page, answers[1]).first().waitFor();
  assert.equal(await draft.inputValue(), draftText);
  step = "late legacy publication and normal picker after reconnect";
  const staging = join(legacyStaging, legacyId);
  const published = join(root, legacyId);
  for (const entry of await readdir(staging)) {
    if (entry !== "state.json") await rename(join(staging, entry), join(published, entry));
  }
  await rename(join(staging, "state.json"), join(published, "state.json"));
  const legacyJournal = new SessionOutputJournal(root, legacyId, legacyTurn);
  legacyJournal.append({ type: "session_user_message", text: "Old visible message" });
  legacyJournal.append({ type: "stream_request_start", turnNumber: 1 });
  legacyJournal.append({ type: "text_delta", text: legacyReply });
  legacyJournal.append({ type: "turn_complete", reason: "completed", text: legacyReply });
  const afterLegacy = await scopedCatalog("after-legacy-commit", false);
  assert.ok(afterLegacy.every((row) => row.cwd === cwd));
  assert.ok(
    afterLegacy.some((row) => row.id === legacyId),
    "late legacy state appears in session.list.ok",
  );
  assert.ok(
    afterLegacy.some((row) => row.id === sessionId),
    "the current row stays visible",
  );
  assert.ok(
    afterLegacy.findIndex((row) => row.id === sessionId) <
      afterLegacy.findIndex((row) => row.id === legacyId),
  );
  // The diagnostic session.list above is not a phone request. Reconnect so
  // the production picker gets its own correlated page of legacy sessions.
  const beforeLegacyReconnect = socketGeneration;
  hostSocket.close();
  mobileSocket.close();
  await waitFor(
    () =>
      received.some(
        (reply) =>
          reply.type === "session.list.ok" &&
          reply.generation > beforeLegacyReconnect &&
          reply.sessions.some((row) => row.id === legacyId) &&
          sent.some(
            (query) =>
              query.type === "session.list" &&
              query.legacyOnly &&
              query.generation === reply.generation &&
              query.requestId === reply.requestId,
          ),
      ),
    "phone refreshed the legacy catalog after reconnect",
  );
  const legacySelectionStart = received.length;
  await choose(page, "Old work entry");
  await body(page, "Old visible message").first().waitFor();
  await body(page, legacyReply).first().waitFor();
  const legacyView = await waitFor(
    () =>
      received
        .slice(legacySelectionStart)
        .find(
          (event) =>
            event.type === "session.historyView" &&
            event.sessionId === legacyId &&
            event.result?.status === "ok",
        ),
    "legacy workbench frozen view",
  );
  const legacyState = JSON.parse(await readFile(join(published, "state.json"), "utf8"));
  assert.equal(legacyState.status, "completed");
  const legacyItems = legacyView.result.items;
  assert.equal(legacyView.result.state.run, "completed");
  console.log(
    "LEGACY_VISIBLE",
    JSON.stringify({
      id: legacyId,
      status: legacyView.result.state.run,
      durableStatus: legacyState.status,
      items: legacyItems,
      deviceId: auth.device.id,
      generation: legacyView.generation,
    }),
  );
  assert.ok(responses("session-v2/resolve").some((event) => event.result?.kind === "legacy"));
  assert.ok(
    sent.some((event) => event.sessionId === legacyId && event.type === "session.historyView"),
  );
  await choose(page, titleA);

  step = "scroll past the hot window and reach the first Item";
  const aJournal = new SessionOutputJournal(root, sessionId, directTurn.turnId);
  for (let index = 0; index < 370; index++)
    aJournal.append({ type: "text_delta", text: "history fixture " + index + " " });
  const hot = await waitFor(
    () =>
      responses(outputRequest)
        .map((event) => event.result)
        .find((result) => result?.items?.some((item) => item.preview === "history fixture 369 ")),
    "RN caught up past the 256 Item window",
  );
  assert.equal(hot.journal.historicalGap, false);
  const scrollOlder = () =>
    page.getByTestId("work-session-transcript").evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      element.dispatchEvent(new globalThis.Event("scroll"));
      return { offset: element.scrollTop, max: element.scrollHeight - element.clientHeight };
    });
  const older = page.getByRole("button", { name: "加载较早记录", exact: true });
  const historyPages = [];
  let beforePage;
  for (let count = 0; count < 8; count++) {
    const scroll = await scrollOlder();
    if (count === 0) assert.ok(scroll.max > 0 && scroll.offset === scroll.max);
    const start = sent.length;
    await older.click();
    const request = await waitFor(
      () =>
        sent
          .slice(start)
          .find((event) => event.method === outputRequest && event.params.history?.before),
      "reverse request",
    );
    if (beforePage) assert.equal(request.params.history.before, beforePage);
    assert.equal(request.params.after, undefined);
    assert.equal(request.params.through, undefined);
    const result = await waitFor(
      () => received.find((event) => event.requestId === request.requestId)?.result,
      "older output page",
    );
    assert.equal(result.journal.historicalGap, false);
    assert.equal(result.journal.through, request.params.history.before);
    assert.ok(result.items.length > 0 && result.items.length <= 64);
    assert.deepEqual(
      result,
      await desk.evaluate(
        (params) => window.codeshell.sessionV2.readOutput(params),
        request.params,
      ),
    );
    historyPages.unshift(...result.items);
    beforePage = result.journal.from;
    await page.getByTestId("work-session-transcript").evaluate((element) => element.clientHeight);
    if (!result.journal.earlier) break;
  }
  assert.ok(historyPages.length > 64, "reach head via multiple bounded history pages");
  assert.equal(new Set(historyPages.map((item) => item.itemId)).size, historyPages.length);
  await scrollOlder();
  await body(page, prompts[0]).first().waitFor();
  const originalItem = firstDesktop.items.find((item) => item.preview === prompts[0]);
  assert.equal(historyPages[0].itemId, originalItem.itemId);
  assert.equal(await compareDetail(originalItem, "你"), prompts[0]);
  assert.equal(await progress(page, sessionId), hot.journal.next);
  await run(4);
  await waitFor(
    () =>
      responses(outputRequest).some((event) =>
        event.result?.items?.some((item) => item.preview === answers[4]),
      ),
    "live output while browsing",
  );
  assert.equal(await body(page, answers[4]).count(), 0);
  await page.getByRole("button", { name: "回到最新消息", exact: true }).click();
  await body(page, answers[4]).first().waitFor();
  assert.equal(await body(page, answers[4]).count(), 1);
  assert.equal(await body(page, prompts[4]).count(), 1);
  assert.equal(await draft.inputValue(), draftText);
  assert.ok(
    sent.some((event) => event.method === outputRequest && event.params.after === hot.journal.next),
  );
  console.log(
    "WINDOW",
    JSON.stringify({
      olderItems: historyPages.length,
      firstItem: originalItem.itemId,
      liveReplyCount: 1,
    }),
  );

  step = "actual journal retention on B and explicit RN reread";
  await choose(page, titleB);
  await body(page, answers[2]).first().waitFor();
  assert.equal(await draft.inputValue(), "draft in B");
  const bScope = { ...scope, sessionId: sessionB };
  const bPage = await desk.evaluate(
    (params) => window.codeshell.sessionV2.readOutput(params),
    bScope,
  );
  const bJournal = new SessionOutputJournal(root, sessionB, bPage.turns[0].turnId);
  const huge = { type: "text_delta", text: "x".repeat(15 * 1024 * 1024) };
  let retained;
  for (let index = 0; index < 14; index++) retained = bJournal.append(huge);
  bJournal.append({ type: "text_delta", text: "retained ending" });
  const tail = await desk.evaluate((params) => window.codeshell.sessionV2.readOutput(params), {
    ...bScope,
    after: retained,
  });
  assert.equal(tail.journal.status, "ok");
  await body(page, "上次读取位置已过期。").waitFor();
  const recoveryStart = sent.length;
  await page.getByRole("button", { name: "从电脑仍保留的记录重新读取", exact: true }).click();
  await body(page, "retained ending").first().waitFor();
  const recovery = sent.slice(recoveryStart).find((event) => event.method === outputRequest);
  assert.deepEqual(recovery.params.history, {});
  assert.equal(recovery.params.after, undefined);
  assert.equal(recovery.params.through, undefined);
  // Expiry blocks the stale view. After an explicit reload the gap remains
  // diagnostic data, while the phone shows the retained rows without a banner.
  const recoveredPage = received.find(
    (event) => event.requestId === recovery.requestId && event.generation === recovery.generation,
  )?.result;
  assert.equal(recoveredPage?.journal.status, "ok");
  assert.equal(recoveredPage.journal.historicalGap, true);
  assert.ok(recoveredPage.items.some((item) => item.preview === "retained ending"));
  assert.equal(await body(page, "上次读取位置已过期。").count(), 0);
  assert.equal(await page.getByText(/较早的会话记录已缺失|较早的部分输出不完整/).count(), 0);
  assert.equal(await body(page, prompts[2]).count(), 0);
  assert.equal(
    await compareDetail(
      tail.items.find((item) => item.preview === "retained ending"),
      "回复片段",
    ),
    "retained ending",
  );
  console.log("RETENTION expired → retained ending + detail + historical gap");

  await choose(page, titleA);
  await body(page, answers[4]).first().waitFor();
  step = "Goal card on the same registered work session";
  console.log("STEP", step);
  assert.equal(auth.capabilities?.externalGoalConsent, 1);
  const question = "May the controlled fixture record consent?";
  const ask = {
    tools: [{ name: "wait_for_user", goal: true, arguments: { level: "consent", question } }],
  };
  await cli.script([ask, ask, ask, ask]);
  const externalTarget = await desk.evaluate(
    async ({ cwd, sessionId }) => {
      await window.codeshell.setTrust(cwd, "trusted");
      const external = window.codeshell.externalRuntime;
      return (await external.start({ sessionId, cwd, modelKey: "claude-code/sonnet" }))
        .submissionTarget;
    },
    { cwd, sessionId },
  );
  // The selected command grant is bound to the model that owned the session
  // when it was selected. Use the normal picker after changing providers.
  await choose(page, "Old work entry");
  await page.getByText("Old visible message", { exact: true }).first().waitFor();
  const selectedAt = sent.length;
  await choose(page, titleA);
  await waitFor(
    () =>
      sent
        .slice(selectedAt)
        .some((e) => e.type === "session.select" && e.sessionId === sessionId && e.goalConsentId),
    "external work selection",
  );
  const goalRun = await desk.evaluate(
    ({ sessionId, externalTarget }) =>
      window.codeshell.externalRuntime.send({
        sessionId,
        text: "Run the controlled consent fixture",
        goal: "Record consent when authorized",
        clientMessageId: "combined-desktop-goal",
        submissionTarget: externalTarget,
      }),
    { sessionId, externalTarget },
  );
  console.log(
    "combined Goal seed",
    JSON.stringify({
      goalRun,
      tools: (await cli.invocations()).flatMap((r) => r.tools),
      frames: received
        .filter((e) => e.type === "goal.consent.state")
        .map((e) => ({ selectionId: e.selectionId, hasCard: !!e.consent, text: e.consent?.text })),
    }),
  );
  await page.getByText(question, { exact: true }).first().waitFor({ timeout: 30000 });
  const firstGoal = received.findLast(
    (e) => e.type === "goal.consent.state" && e.consent?.text === question,
  );
  assert.ok(firstGoal?.selectionId);
  await choose(page, "Old work entry");
  await page.getByText("Old visible message", { exact: true }).first().waitFor();
  assert.equal(await page.getByRole("button", { name: "同意", exact: true }).count(), 0);
  await choose(page, titleA);
  await page.getByRole("button", { name: "同意", exact: true }).waitFor();
  const consentBefore = received.length;
  hostSocket.close();
  mobileSocket.close();
  const restoredGoal = await waitFor(
    () =>
      received
        .slice(consentBefore)
        .find((e) => e.type === "goal.consent.state" && e.consent?.text === question),
    "Goal after reconnect",
  );
  assert.notEqual(restoredGoal.selectionId, firstGoal.selectionId);
  await cli.script([
    { text: "Candidate receipt proved one answer", tools: [{ name: "complete_goal", goal: true }] },
  ]);
  duplicateConsent = true;
  await page.getByRole("button", { name: "同意", exact: true }).click();
  const goalReply = await waitFor(
    () =>
      sent.find(
        (e) => e.type === "goal.consent.reply" && e.selectionId === restoredGoal.selectionId,
      ),
    "Goal consent frame",
  );
  const goalReceipt = await waitFor(
    () =>
      received.find(
        (e) => e.type === "goal.consent.result" && e.requestId === goalReply.requestId && e.ok,
      ),
    "Goal consent receipt",
  );
  const receiptTurnId = goalReceipt.receipt?.turnId;
  assert.ok(receiptTurnId, JSON.stringify(goalReceipt));
  await page
    .getByText("Candidate receipt proved one answer", { exact: true })
    .first()
    .waitFor({ timeout: 20000 });
  const transcript = async () =>
    (await readFile(join(root, sessionId, "transcript.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const goalRows = (await transcript()).filter(
    (r) => r.type === "message" && r.data.role === "user" && r.data.content === "Agree",
  );
  assert.equal(goalRows.length, 1);
  assert.equal(goalRows[0].id, receiptTurnId);
  const answerCli = (await cli.invocations()).filter((r) => r.prompt.includes("Agree"));
  assert.equal(answerCli.length, 1);
  const cliParent = await desktop.evaluate(
    ({ app }, pid) => app.getAppMetrics().find((entry) => entry.pid === pid),
    answerCli[0].ppid,
  );
  assert.equal(cliParent?.name, "CodeShell Desktop Host");
  console.log(
    "combined Goal receipt",
    JSON.stringify({
      sessionId,
      requestId: goalReply.requestId,
      receipt: goalReceipt.receipt,
      acceptedRows: goalRows.length,
      CLI: answerCli.length,
    }),
  );

  step = "RN v2 input through its existing approval card and Stop";
  console.log("STEP", step);
  const mobileInput = "Candidate writes through the v2 approval path";
  const writeAnswer = "Candidate approved input returned";
  await cli.script([
    {
      text: writeAnswer,
      tools: [
        {
          name: "CodeShellPermissionPrompt",
          arguments: {
            tool_name: "Bash",
            input: { command: "printf candidate-approval-fixture" },
            tool_use_id: "candidate-approval-1",
          },
        },
      ],
    },
  ]);
  const sendFromComposer = async (text) => {
    const start = sent.length;
    await page.getByPlaceholder("给 CodeShell 发消息", { exact: true }).fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    return waitFor(
      () =>
        sent
          .slice(start)
          .find(
            (event) =>
              event.method === "session-v2/sessions/submitInput" &&
              event.params.input.text === text,
          ),
      "RN v2 submit " + text,
    );
  };
  const receiptFor = (request) =>
    waitFor(
      () =>
        received.find(
          (event) =>
            event.requestId === request.requestId && event.generation === request.generation,
        )?.result?.receipt,
      "v2 input receipt",
    );
  const terminalFor = (turnId, reason) =>
    waitFor(
      () =>
        responses(outputRequest).some(({ result }) =>
          result?.turns?.some((turn) => turn.turnId === turnId && turn.status?.reason === reason),
        ),
      reason + " in RN output",
    );
  const write = await sendFromComposer(mobileInput);
  const permission = await waitFor(
    () =>
      received.find(
        (event) => event.type === "approval.request" || event.method === "agent/approvalRequest",
      ),
    "actual approval request",
  );
  await page.getByText("允许", { exact: true }).first().click({ timeout: 20000 });
  await waitFor(
    () =>
      sent.find(
        (event) =>
          event.type === "approval.respond" &&
          event.approvalId === (permission.approvalId ?? permission.params?.requestId),
      ),
    "correlated approval.respond",
  );
  const written = await receiptFor(write);
  assert.equal(written.status, "accepted");
  await body(page, writeAnswer).first().waitFor({ timeout: 20000 });
  const writeCli = (await cli.invocations()).filter(({ prompt }) => prompt.includes(mobileInput));
  assert.ok(writeCli[0]?.tools.some(({ body }) => body.includes("allow")));
  await terminalFor(written.turnId, "completed");
  const writtenDisk = await diskEvidence(written, writeCli.length, "external");
  assert.deepEqual(
    (await transcript())
      .filter(
        ({ type, data }) =>
          type === "external_run_result" && data.operationId === written.operationId,
      )
      .map(({ data }) => [data.turnId, data.reason]),
    [[written.turnId, "completed"]],
  );
  console.log(
    "V2_APPROVAL",
    JSON.stringify({ requestId: write.requestId, ...writtenDisk, terminal: "completed" }),
  );
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "");

  step = "RN Stop after physical external CLI start";
  console.log("STEP", step);
  const physical = join(isolated.home, "physical-stop");
  await cli.script([{ physicalStart: physical, delayMs: 28000, text: "late stopped answer" }]);
  const stopping = await sendFromComposer("RN controlled Stop");
  const physicalPid = await waitFor(
    () => readFile(physical, "utf8").catch(() => ""),
    "physical CLI start",
  );
  const stop = page.getByRole("button", { name: /^(停止|停止生成|Stop)$/i });
  await stop.click({ timeout: 7000 });
  await waitFor(
    () =>
      sent.find(
        (event) =>
          event.type === "run.stop" &&
          event.generation === stopping.generation &&
          event.sessionId === sessionId,
      ),
    "original RN Stop",
  );
  const stopped = await receiptFor(stopping);
  assert.equal(stopped.status, "accepted");
  await terminalFor(stopped.turnId, "aborted_streaming");
  const ends = (await transcript()).filter(
    ({ type, data }) => type === "external_run_result" && data.operationId === stopped.operationId,
  );
  assert.deepEqual(
    ends.map(({ data }) => [data.turnId, data.reason]),
    [[stopped.turnId, "aborted_streaming"]],
  );
  assert.equal(physicalPid.trim().split("\n").length, 1);
  const stopDisk = await diskEvidence(stopped, physicalPid.trim().split("\n").length, "external");
  console.log(
    "V2_STOP",
    JSON.stringify({
      requestId: stopping.requestId,
      physicalPid,
      ...stopDisk,
      terminal: "aborted_streaming",
    }),
  );

  step = "revoke project on the current Desktop";
  console.log("STEP", step);
  await choose(page, titleC);
  await body(page, prompts[3]).first().waitFor();
  const oldSelectionReceipt = await directCall(
    "session-v2/sessions/submitInput",
    phoneSubmit.params,
  );
  assert.deepEqual(oldSelectionReceipt.result?.receipt, phoneReceipt);
  assert.equal(
    (
      await directCall("session-v2/sessions/submitInput", {
        ...phoneSubmit.params,
        projectId: secondaryProjectId,
      })
    ).error?.code,
    -32010,
  );
  const unseen = { ...directKey, inputId: "unselected-input", operationId: "unselected-operation" };
  assert.equal(
    (
      await directCall("session-v2/sessions/submitInput", {
        ...unseen,
        channel: "mobile",
        input: { text: "No selected authority" },
      })
    ).error?.code,
    -32010,
  );
  assert.equal(
    (await directCall("session-v2/sessions/getInputReceipt", unseen)).result?.status,
    "missing",
  );
  assert.equal((await nativeFrames(unseen)).length, 0);
  console.log(
    "SELECTION_GATES",
    JSON.stringify({ recovered: phoneReceipt, unselected: unseen, code: -32010 }),
  );
  let otherView;
  [secondPhone, otherView] = await launchPhone(false);
  await pair(otherView, "V2 control work", titleC);
  await body(otherView, prompts[3]).first().waitFor();
  assert.notEqual(secondaryAuth.device.id, auth.device.id);
  const controlProgress = await waitFor(
    () => progress(page, sessionC),
    "primary device's C checkpoint",
  );
  const otherProgress = await waitFor(
    () => progress(otherView, sessionC),
    "second device's C checkpoint",
  );
  await choose(page, titleA);
  await body(page, answers[4]).first().waitFor();
  assert.ok(await progress(page, sessionId));
  assert.ok(await progress(page, sessionB));
  holdOutput = true;
  const live = await readDesktop();
  new SessionOutputJournal(root, sessionId, live.turns.at(-1).turnId).append({
    type: "text_delta",
    text: lateText,
  });
  await waitFor(() => delayedReply, "captured authorized reply for A");
  await desk.evaluate((path) => window.codeshell.setTrust(path, "untrusted"), cwd);
  await page.getByRole("button", { name: "会话与项目", exact: true }).click();
  await page.getByRole("button", { name: "关闭面板", exact: true }).last().click();
  await page
    .getByText("工作会话授权已结束，请核对电脑、设备与项目授权。", { exact: true })
    .waitFor();
  assert.equal(
    (await directCall("session-v2/sessions/getInputReceipt", directKey)).error?.code,
    -32010,
  );
  console.log("REVOKED_RECEIPT", phoneReceipt.inputId, -32010);
  delayedReply();
  await delay(250);
  assert.equal(await body(page, lateText).count(), 0);
  assert.equal(await page.getByText(answers[4], { exact: true }).count(), 0);
  await waitFor(
    async () => !(await progress(page, sessionId)) && !(await progress(page, sessionB)),
    "both revoked project checkpoints removed",
  );
  assert.equal(await progress(page, sessionC), controlProgress);
  assert.equal(await progress(otherView, sessionC), otherProgress);
  await waitFor(
    () =>
      received.some((event) => event.type === "session.v2.reply" && event.error?.code === -32010),
    "Desktop denied resolution of the revoked project",
  );

  step = "cold RN restart after project revoke";
  await browser.close();
  [browser, page] = await launchPhone(true);
  await pair(page, "V2 control work", titleC);
  await body(page, prompts[3]).first().waitFor();
  assert.equal(received.findLast((event) => event.type === "auth.ok").device.id, auth.device.id);
  assert.equal(await body(page, answers[4]).count(), 0);
  assert.equal(await progress(page, sessionId), undefined);
  assert.equal(await progress(page, sessionB), undefined);
  assert.equal(await progress(page, sessionC), controlProgress);
  await desk.evaluate(
    (id) => window.codeshell.mobileRemote.revokeDevice(id),
    secondaryAuth.device.id,
  );
  await body(otherView, "这台手机还没有和电脑配对").waitFor();
  await waitFor(
    async () => (await saved(otherView)).length === 0,
    "revoked device had cleared its checkpoints",
  );
  assert.equal(await progress(page, sessionC), controlProgress);
  console.log(
    "REVOKE A and B cleared after late reply and cold restart; C and second device isolated",
  );
  assert.ok(
    received.some((event) => event.type === "session.v2.reply" && event.error?.code === -32010),
  );
  assert.deepEqual(failures, []);

  step = "same text actively sent twice from the production composer";
  const repeatInputs = [];
  for (let index = 0; index < 2; index++) {
    const write = await sendFromComposer(repeatText);
    const receipt = await receiptFor(write);
    assert.equal(receipt.status, "accepted");
    await waitFor(
      () => deliveries.filter((text) => text === repeatText).length === index + 1,
      "one more physical model execution",
    );
    repeatInputs.push({
      requestId: write.requestId,
      generation: write.generation,
      ...(await diskEvidence(receipt, 1)),
    });
    if (disableLegacyChat) assert.equal((await nativeFrames(receipt)).length, 1);
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    await page.getByRole("button", { name: "停止", exact: true }).waitFor({ state: "hidden" });
  }
  assert.equal(new Set(repeatInputs.map(({ receipt }) => receipt.inputId)).size, 2);
  assert.equal(new Set(repeatInputs.map(({ receipt }) => receipt.turnId)).size, 2);
  assert.equal(deliveries.filter((text) => text === repeatText).length, 2);
  console.log("SAME_TEXT_TWO_INPUTS", JSON.stringify(repeatInputs));

  step = "in-flight reservation with no acceptance and fresh Host";
  console.log("STEP", step);
  const unresolved = await sendFromComposer(unknownText);
  const { hostPid, ...unknownKey } = await waitFor(
    async () => readFile(pausedReservation, "utf8").then(JSON.parse, () => undefined),
    "Host committed the reservation but its response was lost",
  );
  assert.equal(unknownKey.inputId, unresolved.params.inputId);
  const unknownReceipt = { ...unknownKey, status: "unknown" };
  assert.deepEqual(
    (await directCall("session-v2/sessions/getInputReceipt", unknownKey)).result,
    unknownReceipt,
  );
  const retry = (query) => query("session-v2/sessions/submitInput", unresolved.params);
  assert.deepEqual((await retry(directCall)).result, { receipt: unknownReceipt });
  const noUnknownDispatch = async () => {
    const rows = (await readFile(join(root, sessionC, "transcript.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(
      rows.some(({ data }) => data?.clientMessageId === unknownKey.inputId),
      false,
    );
    assert.equal(deliveries.includes(unknownText), false);
    if (disableLegacyChat) assert.equal((await nativeFrames(unknownKey)).length, 0);
    assert.equal(
      (await cli.invocations()).some(({ prompt }) => prompt.includes(unknownText)),
      false,
    );
  };
  await noUnknownDispatch();
  hostSocket.close();
  mobileSocket.close();
  await body(page, prompts[3]).first().waitFor();
  await waitFor(
    () =>
      received.findLast(
        ({ type, generation }) => type === "auth.ok" && generation > unresolved.generation,
      ),
    "same device re-authenticated after the interrupted dispatch",
  );
  const manualCheckStart = sent.length;
  await page.getByRole("button", { name: "核对送达记录", exact: true }).click();
  const lookup = await waitFor(
    () =>
      sent
        .slice(manualCheckStart)
        .find(
          ({ method, params }) =>
            method === "session-v2/sessions/getInputReceipt" &&
            params.inputId === unknownKey.inputId,
        ),
    "RN checked its original unknown input",
  );
  await waitFor(
    () =>
      received.find(
        ({ requestId, result }) => requestId === lookup.requestId && result?.status === "unknown",
      ),
    "unknown receipt after reconnect",
  );
  assert.equal(
    await page.getByPlaceholder("给 CodeShell 发消息", { exact: true }).inputValue(),
    unknownText,
  );
  assert.equal(
    sent.filter(
      ({ method, params }) =>
        method === "session-v2/sessions/submitInput" && params.inputId === unknownKey.inputId,
    ).length,
    1,
  );

  await desktop.close();
  const restartReceipts = join(isolated.home, "restart-host");
  await mkdir(restartReceipts);
  fixture = await buildFixture(restartReceipts);
  desktop = await launchDesktop();
  desk = await findCodeShellWindow(desktop);
  await loadReaderDocument(desk);
  const reopenedMain = await verifyElectronMainIdentity(desktop, {
    home: isolated.home,
    executable: createRequire(import.meta.url)("electron"),
  });
  assert.notEqual(reopenedMain.pid, main.pid);
  assert.equal(
    (await desk.evaluate(() => window.codeshell.sessionV2.initialize())).hostId,
    scope.hostId,
  );
  const reopenedHost = JSON.parse(
    (await readFile(join(restartReceipts, "spawned-hosts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .at(-1),
  );
  assert.notEqual(reopenedHost.pid, hostPid);
  console.log(
    "IN_FLIGHT_UNKNOWN",
    JSON.stringify({
      requestId: unresolved.requestId,
      lookupId: lookup.requestId,
      receipt: unknownReceipt,
      originalHostPid: hostPid,
      reopenedHostPid: reopenedHost.pid,
    }),
  );

  step = "same Desktop session through the production loopback device relay";
  console.log("STEP", step);
  await desk.evaluate(async (cwd) => {
    await window.codeshell.setTrust(cwd, "trusted");
    await window.codeshell.mobileRemote.setPasscode("local-synthetic-passcode");
    return window.codeshell.mobileRemote.start({ mode: "relay" });
  }, cwd);
  await until(() => relay.current?.ready);
  const externalHost = new URL(relay.publicOrigin).host;
  const openHttp = async (headers = {}) => {
    const { stream } = await relay.open();
    const agent = new Agent({ keepAlive: false });
    agent.createConnection = () => stream;
    return new Promise((done, reject) => {
      const req = request(
        {
          hostname: externalHost,
          path: "/health",
          method: "GET",
          agent,
          headers: { Host: externalHost, ...headers },
        },
        (res) => {
          res.resume();
          res.once("end", () => done({ status: res.statusCode, headers: res.headers }));
        },
      );
      req.once("close", () => agent.destroy());
      req.once("error", reject);
      req.end();
    });
  };
  assert.equal((await openHttp()).status, 401);
  const http = await openHttp({ "x-access-passcode": "local-synthetic-passcode" });
  assert.equal(http.status, 200);
  const cookie = http.headers["set-cookie"][0].split(";")[0];
  const WS = createRequire(resolve(appDir, "../server/package.json"))("ws").WebSocket;
  const openRelay = async () => {
    const { stream } = await relay.open();
    const socket = new WS(`ws://${externalHost}/ws`, {
      createConnection: () => stream,
      headers: { Host: externalHost, Origin: relay.publicOrigin, Cookie: cookie },
    });
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    return socket;
  };
  const exchange = async (socket, request) => {
    const response = once(socket, "message", { signal: AbortSignal.timeout(5000) });
    socket.send(JSON.stringify(request));
    return data((await response)[0]);
  };
  let relayRequestId = 0;
  const relayRead = (socket, method, params) =>
    exchange(socket, {
      type: "session.v2.read",
      requestId: "relay-read-" + ++relayRequestId,
      method,
      params,
    });
  const login = sent.find(
    (event) => event.type === "auth.device" && event.deviceId === auth.device.id,
  );
  assert.ok(login);
  let socket = await openRelay();
  let relayInputEvidence, relayExternalEvidence;
  try {
    assert.equal(
      (await relayRead(socket, "initialize", { sessionVersions: [2] })).type,
      "auth.failed",
    );
    assert.equal((await exchange(socket, login)).sessionReadHostId, desktopHello.hostId);
    assert.equal(
      (await relayRead(socket, "initialize", { sessionVersions: [1] })).error.code,
      -32020,
    );
    assert.equal(
      (await relayRead(socket, "initialize", { sessionVersions: [2] })).result.hostId,
      desktopHello.hostId,
    );
    const original = (
      await relayRead(socket, "session-v2/sessions/readOutput", {
        ...scope,
        through: beforeRelay.cursor,
        limit: 2,
      })
    ).result;
    const historical = (
      await relayRead(socket, "session-v2/sessions/readOutput", {
        ...scope,
        history: { before: original.journal.next },
        limit: 2,
      })
    ).result;
    assert.deepEqual(historical.items, original.items);
    const detail = firstDesktop.items.find((item) => item.preview === prompts[0]).detail;
    assert.equal(
      (await relayRead(socket, "session-v2/sessions/readItem", detail)).result.text,
      prompts[0],
    );
    assert.equal(
      (
        await relayRead(socket, "session-v2/sessions/readItem", {
          ...detail,
          projectId: "project-denied",
        })
      ).error.code,
      -32010,
    );
    assert.equal(
      (await relayRead(socket, "session-v2/sessions/readItem", { ...detail, hostId: randomUUID() }))
        .error.code,
      -32010,
    );
    socket.terminate();
    socket = await openRelay();
    assert.equal((await exchange(socket, login)).sessionReadHostId, desktopHello.hostId);
    await relayRead(socket, "initialize", { sessionVersions: [2] });
    const resumedScope = {
      ...scope,
      after: original.journal.next,
      through: original.journal.through,
    };
    const tail = (await relayRead(socket, "session-v2/sessions/readOutput", resumedScope)).result;
    const duplicate = (await relayRead(socket, "session-v2/sessions/readOutput", resumedScope))
      .result;
    assert.deepEqual(tail, duplicate);
    assert.deepEqual([...original.items, ...tail.items], beforeRelay.items);
    assert.deepEqual(
      (await relayRead(socket, "session-v2/sessions/getInputReceipt", directKey)).result,
      phoneReceipt,
    );
    const relayScope = { ...scope, projectId: secondaryProjectId, sessionId: sessionC };
    const cliBeforeRelay = (await cli.invocations()).length;
    const relayKey = { ...relayScope, operationId: "relay-operation", inputId: "relay-input" };
    const selectRelaySession = () =>
      new Promise((resolve, reject) => {
        const onSelection = (raw) => {
          const reply = data(raw);
          if (reply?.type !== "permission.mode" || reply.sessionId !== sessionC) return;
          clearTimeout(timer);
          socket.off("message", onSelection);
          resolve(reply.mode);
        };
        const timer = setTimeout(() => {
          socket.off("message", onSelection);
          reject(new Error("Missing selected-session authority"));
        }, 10_000);
        socket.on("message", onSelection);
        socket.send(JSON.stringify({ type: "session.select", sessionId: sessionC }));
      });
    const relayMode = await selectRelaySession();
    assert.equal(relayMode, "default");
    const submit = {
      ...relayKey,
      channel: "mobile",
      input: { text: relayText, nativeConnectionId: "fixture-text", permissionMode: relayMode },
    };
    const correlated = (method, params) => {
      const requestId = "relay-input-" + ++relayRequestId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.off("message", onReply);
          reject(new Error("Missing " + method));
        }, 10000);
        const onReply = (raw) => {
          const reply = data(raw);
          if (reply?.requestId !== requestId) return;
          clearTimeout(timer);
          socket.off("message", onReply);
          resolve(reply);
        };
        socket.on("message", onReply);
        socket.send(JSON.stringify({ type: "session.v2.read", requestId, method, params }));
      });
    };
    assert.deepEqual(
      (await correlated("session-v2/sessions/getInputReceipt", unknownKey)).result,
      unknownReceipt,
    );
    assert.deepEqual((await retry(correlated)).result, { receipt: unknownReceipt });
    await noUnknownDispatch();
    console.log(
      "REOPENED_RECEIPTS",
      JSON.stringify({
        accepted: phoneReceipt,
        unknown: unknownReceipt,
        unknownTranscriptRows: 0,
        unknownDeliveries: 0,
      }),
    );
    // Selecting a session does not authorize a different mode. Use a separate
    // operation so the rejected receipt cannot be reused for the delivery race.
    const staleMode = await correlated("session-v2/sessions/submitInput", {
      ...submit,
      operationId: "relay-stale-mode-operation",
      inputId: "relay-stale-mode-input",
      input: { ...submit.input, permissionMode: "acceptEdits" },
    });
    assert.equal(staleMode.result?.receipt?.status, "rejected", JSON.stringify(staleMode));
    assert.match(staleMode.result.receipt.message, /会话批准方式已改变/);
    assert.equal(deliveries.includes(relayText), false);
    const [race] = await Promise.all([
      Promise.all([
        correlated("session-v2/sessions/submitInput", submit),
        correlated("session-v2/sessions/submitInput", submit),
      ]),
      fixture.assertWorker(desktop),
    ]);
    const relayedReceipt = race.find(({ result }) => result?.receipt?.status === "accepted")?.result
      .receipt;
    assert.ok(relayedReceipt, JSON.stringify(race));
    assert.deepEqual(
      (await correlated("session-v2/sessions/getInputReceipt", relayKey)).result,
      relayedReceipt,
    );
    assert.equal(
      (
        await correlated("session-v2/sessions/submitInput", {
          ...submit,
          input: { text: "conflicting relayed work input" },
        })
      ).error.code,
      -32022,
    );
    await waitFor(() => deliveries.includes(relayText), relayAnswer);
    relayInputEvidence = await diskEvidence(
      relayedReceipt,
      deliveries.filter((text) => text === relayText).length,
    );
    if (disableLegacyChat) assert.equal(relayInputEvidence.physicalSubmissions, 1);
    await waitFor(async () => {
      const { result } = await correlated("session-v2/sessions/readOutput", {
        ...relayScope,
        limit: 64,
      });
      return result?.turns.some(
        ({ turnId, status }) => turnId === relayedReceipt.turnId && status.reason === "completed",
      );
    }, "terminal journal for the native relay turn");
    if (disableLegacyChat) {
      const [run] = await nativeFrames(relayedReceipt);
      assert.equal(run.nativeConnectionId, submit.input.nativeConnectionId);
      assert.equal(run.permissionMode, submit.input.permissionMode);
      relayInputEvidence.configuredInput = {
        nativeConnectionId: run.nativeConnectionId,
        permissionMode: run.permissionMode,
      };
      await waitFor(async () => {
        const lines = (await readFile(settledRunsProbe, "utf8")).trim().split("\n");
        return lines.map(JSON.parse).includes(run.id);
      }, "Main released the actual native run admission");
    }
    const statePath = join(isolated.codeShellHome, "sessions", sessionC, "state.json");
    await waitFor(
      async () => JSON.parse(await readFile(statePath, "utf8")).status === "completed",
      "native relay turn to finish",
    );
    // A phone may continue an existing external thread. Creating it uses the
    // Desktop's explicit lifecycle command and the existing runtime recorder.
    const unavailableKey = {
      ...relayScope,
      operationId: "no-thread-operation",
      inputId: "no-thread-input",
    };
    const unavailable = await correlated("session-v2/sessions/submitInput", {
      ...unavailableKey,
      channel: "mobile",
      input: { text: "No external continuation fixture", modelKey: "claude-code/sonnet" },
    });
    assert.equal(unavailable.result?.receipt?.status, "rejected", JSON.stringify(unavailable));
    assert.equal(
      unavailable.result.receipt.message,
      "The original external runtime session binding is unavailable",
    );
    assert.deepEqual(
      (await correlated("session-v2/sessions/getInputReceipt", unavailableKey)).result,
      unavailable.result.receipt,
    );
    assert.equal((await cli.invocations()).length, cliBeforeRelay);
    const established = await desk.evaluate(
      async ({ cwd, sessionId }) => {
        const api = window.codeshell.externalRuntime;
        const started = await api.start({
          cwd,
          sessionId,
          modelKey: "claude-code/sonnet",
          permissionMode: "default",
        });
        return api.send({
          sessionId,
          submissionTarget: started.submissionTarget,
          clientMessageId: "seed-external-thread",
          text: "Establish the local fixture thread",
        });
      },
      { cwd: controlCwd, sessionId: sessionC },
    );
    assert.equal(established.reason, "completed", JSON.stringify(established));
    const externalMode = await selectRelaySession();
    assert.equal(externalMode, "default");
    const externalKey = {
      ...relayScope,
      operationId: "relay-external-operation",
      inputId: "relay-external-input",
    };
    const cliImage = await createRequire(import.meta.url)("qrcode").toBuffer(
      "external input fixture",
    );
    const imageSha256 = createHash("sha256").update(cliImage).digest("hex");
    const externalInput = {
      ...externalKey,
      channel: "mobile",
      input: {
        text: relayExternalText,
        modelKey: "claude-code/sonnet",
        permissionMode: externalMode,
        attachments: [
          {
            transport: "inline",
            clientId: "relay-image",
            name: "cli-image.png",
            mime: "image/png",
            size: cliImage.length,
            dataUrl: `data:image/png;base64,${cliImage.toString("base64")}`,
          },
        ],
      },
    };
    const external = await correlated("session-v2/sessions/submitInput", externalInput);
    assert.equal(external.result?.receipt?.status, "accepted", JSON.stringify(external));
    const externalReceipt = external.result.receipt;
    assert.deepEqual(
      (await correlated("session-v2/sessions/getInputReceipt", externalKey)).result,
      externalReceipt,
    );
    const externalRuns = await waitFor(async () => {
      const runs = (await cli.invocations()).filter(({ relayInput }) => relayInput);
      return runs.length ? runs : undefined;
    }, "relayed Claude CLI input");
    assert.deepEqual(
      externalRuns.map(({ imageDigests }) => imageDigests),
      [[imageSha256]],
    );
    assert.deepEqual(
      externalRuns.map(({ permissionMode }) => permissionMode),
      [externalMode],
    );
    const transcript = await readFile(join(root, sessionC, "transcript.jsonl"), "utf8");
    const row = transcript
      .trim()
      .split("\n")
      .map(JSON.parse)
      .find(({ data }) => data?.clientMessageId === externalReceipt.inputId);
    relayExternalEvidence = {
      requestId: external.requestId,
      ...(await diskEvidence(externalReceipt, externalRuns.length, "external")),
      imageSha256,
      permissionMode: externalRuns[0].permissionMode,
    };
    const externalHistory = await correlated("session-v2/sessions/readOutput", {
      ...relayScope,
      limit: 64,
    });
    const externalUser = externalHistory.result?.items.find(
      ({ kind, turnId }) => kind === "session_user_message" && turnId === externalReceipt.turnId,
    );
    console.log(
      "EXTERNAL_ATTACHMENT_ITEM",
      JSON.stringify({ item: externalUser, ...relayExternalEvidence }),
    );
    assert.equal(
      externalUser?.attachments?.length,
      1,
      "the accepted CLI image must own a history attachment",
    );
    assert.equal(externalUser.attachmentsUnavailable, undefined);
    assert.equal(row.data.content, relayExternalText);
    const [file] = row.data.historyAttachments.files;
    assert.equal(file.attachmentId, externalUser.attachments[0].attachmentId);
    assert.equal(file.sha256, imageSha256);
    assert.equal(
      await artifact(join(controlCwd, ".code-shell", "attachments", sessionC, file.leaf)),
      imageSha256,
    );
    if (pauseExternalInput) {
      step = "external image staged before a physical Stop";
      const id = "external-held-stop";
      const key = { ...relayScope, inputId: id, operationId: id };
      const input = { ...externalInput, ...key, input: { ...externalInput.input, text: id } };
      const calls = (await cli.invocations()).length;
      const pending = correlated("session-v2/sessions/submitInput", input);
      const gate = externalGate + id;
      try {
        await waitFor(() => readFile(gate, "utf8").catch(() => ""), "physical external gate");
        const before = (await readFile(externalStopProbe, "utf8").catch(() => "")).length;
        socket.send(JSON.stringify({ type: "run.stop", sessionId: sessionC }));
        await waitFor(
          async () =>
            (await readFile(externalStopProbe, "utf8").catch(() => ""))
              .slice(before)
              .includes(JSON.stringify(sessionC)),
          "actual Main Stop fence",
        );
      } finally {
        await writeFile(gate + ".go", "release");
      }
      const unknown = { ...key, status: "unknown" };
      assert.deepEqual((await pending).result.receipt, unknown);
      assert.deepEqual(
        (await correlated("session-v2/sessions/getInputReceipt", key)).result,
        unknown,
      );
      assert.deepEqual(
        (await correlated("session-v2/sessions/submitInput", input)).result.receipt,
        unknown,
      );
      assert.equal((await cli.invocations()).length, calls);
      assert.equal((await nativeFrames(key)).length, 0);
      const rows = (await readFile(join(root, sessionC, "transcript.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.ok(!rows.some(({ data }) => data?.clientMessageId === id));
      console.log(
        "EXTERNAL_HELD_STOP",
        JSON.stringify({ receipt: unknown, physical: 0, persisted: 0 }),
      );
    }
    await desk.evaluate((id) => window.codeshell.mobileRemote.revokeDevice(id), auth.device.id);
    const deniedSocket = await openRelay();
    try {
      assert.equal((await exchange(deniedSocket, login)).type, "auth.failed");
    } finally {
      deniedSocket.terminate();
    }
  } finally {
    socket.terminate();
  }

  console.log(
    JSON.stringify({
      ...(await loadedArtifacts()),
      transport: [
        "paired direct loopback",
        "paired WebSocket through production TLS device relay and local passcode",
      ],
      inputEvidence: {
        direct: directInputEvidence,
        relay: relayInputEvidence,
        relayExternal: relayExternalEvidence,
      },
      turnCount: secondDesktop.turns.length,
      itemCount: secondDesktop.items.length,
      assertions: [
        "catalog",
        "ordered parity",
        "clicked Item detail",
        "durable resume",
        "duplicate reply",
        "draft survives reconnect",
        "older page and first Item parity",
        "retained journal recovery with gap",
        "scoped project and device revocation, late reply, cold restart",
      ],
    }),
  );
}
try {
  await smoke();
  if (disableLegacyChat) {
    const proof = (await readFile(legacyChatProbe, "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(
      [...new Set(proof.filter(({ installed }) => installed).map(({ kind }) => kind))].sort(),
      ["handler", "parser"],
    );
    assert.equal(proof.filter(({ blocked }) => blocked).length, 0);
    console.log("LEGACY_CHAT_DISABLED", JSON.stringify(proof));
  }
} catch (error) {
  if (disableLegacyChat)
    console.error("LEGACY_CHAT_PROBE", await readFile(legacyChatProbe, "utf8").catch(() => ""));
  console.error("Session v2 production smoke failed during " + step, {
    sent: sent.slice(-12).map(({ type, method }) => method ?? type),
    received: received.slice(-12).map(({ type, error }) => error?.code ?? type),
    failures,
    screen: await page
      ?.locator("body")
      .innerText({ timeout: 2000 })
      .catch(() => undefined),
  });
  throw error;
} finally {
  phoneProviderGate.resolve();
  await browser?.close();
  await secondPhone?.close();
  if (desktop) await desktop.close();
  await provider?.close();
  await relay?.close();
  if (webServer) await new Promise((done) => webServer.close(done));
  await isolated.cleanup();
}
