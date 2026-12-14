import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { PNG } = createRequire(require.resolve("qrcode"))("pngjs");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const externalPrompts = ["External history image one", "External history image two"];

export const externalSamples = () =>
  externalPrompts.map((prompt, index) => {
    const png = new PNG({ width: 384, height: 384 });
    let value = 31 + index;
    for (let i = 0; i < png.data.length; i++) {
      value ^= value << 13;
      value ^= value >>> 17;
      value ^= value << 5;
      png.data[i] = i % 4 === 3 ? 255 : value & 255;
    }
    const buffer = PNG.sync.write(png);
    assert.ok(buffer.byteLength > 256 * 1024 && buffer.byteLength < 2 * 1024 * 1024);
    return { prompt, name: "same.png", mimeType: "image/png", buffer };
  });

export async function prepareExternalAttachmentCli(cli, kind, fixtureHome) {
  const executable = join(cli.bin, kind === "codex" ? "codex" : "claude");
  const source = await readFile(executable, "utf8");
  const marker =
    kind === "codex" ? "let interrupted = false;" : "record.prompt = input.slice(0, 400);";
  assert.equal(source.split(marker).length, 2);
  const capture =
    kind === "codex"
      ? `const blocks = message.params?.input ?? [];
      record.attachmentPrompt = ${JSON.stringify(externalPrompts)}.find((prompt) =>
        blocks.some((block) => block.type === "text" && block.text.includes(prompt)));
      if (record.attachmentPrompt) record.inputDigests = blocks.filter(({ type }) => type === "localImage").map(({ path }) => {
        if (!path.startsWith(${JSON.stringify(fixtureHome + "/")})) throw Error("fixture refused a non-fixture image");
        return createHash("sha256").update(readFileSync(path)).digest("hex");
      });`
      : `record.attachmentPrompt = ${JSON.stringify(externalPrompts)}.find((prompt) => input.includes(prompt));
      if (record.attachmentPrompt) {
        const blocks = input.trim().split("\\n").flatMap((line) => JSON.parse(line).message?.content ?? []);
        record.inputDigests = blocks.filter(({ type }) => type === "image").map(({ source }) =>
          createHash("sha256").update(Buffer.from(source.data, "base64")).digest("hex"));
      }`;
  assert.ok(kind === "codex" || source.includes('import { createHash } from "node:crypto";'));
  const patched = source.replace(marker, `${capture}\n${marker}`);
  await writeFile(
    executable,
    kind === "codex"
      ? patched.replace(
          "import { spawn }",
          'import { createHash } from "node:crypto";\nimport { spawn }',
        )
      : patched,
  );
  if (kind === "codex") await cli.scriptCodex([{}, {}, {}]);
}

export async function verifyExternalAttachmentWrite({
  prompt,
  item,
  sha256,
  cli,
  kind,
  sent,
  received,
  sessionDir,
  cwd,
  uploads,
}) {
  const method = "session-v2/sessions/submitInput";
  const requests = sent.filter(
    (frame) => frame.method === method && frame.params.input.text === prompt,
  );
  assert.equal(requests.length, 1);
  const [{ requestId, params }] = requests;
  assert.equal(params.channel, "mobile");
  const [descriptor] = params.input.attachments;
  assert.equal(descriptor.transport, "upload", "use a real, subsequently finalized spool");
  let reply;
  for (let attempt = 0; attempt < 100; attempt++) {
    reply = received.find((frame) => frame.requestId === requestId);
    if (reply) break;
    await delay(100);
  }
  const receipt = reply?.result?.receipt;
  assert.equal(receipt?.status, "accepted", JSON.stringify(reply ?? { requestId, missing: true }));
  assert.equal(receipt.turnId, item.turnId);
  assert.equal(receipt.inputId, params.inputId);
  const rows = (await readFile(join(sessionDir, "transcript.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  const owned = rows.filter(
    ({ type, data }) => type === "message" && data.clientMessageId === receipt.inputId,
  );
  assert.deepEqual(
    owned.map(({ id }) => id),
    [item.turnId],
  );
  const [file] = owned[0].data.historyAttachments.files;
  assert.equal(owned[0].data.content, prompt);
  assert.equal(file.attachmentId, item.attachments[0].attachmentId);
  assert.ok(!JSON.stringify(item).includes(cwd));
  assert.ok(!JSON.stringify(owned[0].data).includes(cwd));
  assert.equal(file.sha256, sha256);
  assert.equal(
    hash(await readFile(join(cwd, ".code-shell", "attachments", receipt.sessionId, file.leaf))),
    sha256,
  );
  let physical;
  for (let attempt = 0; attempt < 40; attempt++) {
    physical = (await (kind === "codex" ? cli.codexEvents() : cli.invocations())).filter(
      ({ attachmentPrompt }) => attachmentPrompt === prompt,
    );
    if (physical.length) break;
    await delay(100);
  }
  assert.deepEqual(
    physical.map(({ inputDigests }) => inputDigests),
    [[sha256]],
  );
  const spool = join(uploads, `${descriptor.uploadId}.upload`);
  await assert.rejects(stat(spool), { code: "ENOENT" });
  return {
    requestId,
    receipt,
    input: params,
    sha256,
    physical: physical.length,
    persisted: owned.length,
    spoolFinalized: true,
    leaf: file.leaf,
  };
}

/** A new socket has pairing authority but has never selected a work session. */
export async function recoverExternalAttachmentReceipts({ phoneOrigin, auth, sent, writes }) {
  const url = new URL("/ws", phoneOrigin);
  assert.equal(url.hostname, "127.0.0.1");
  url.protocol = "ws:";
  const paired = sent.find(({ type }) => type === "pair.complete");
  assert.ok(paired?.secretHash);
  const { WebSocket } = createRequire(new URL("../../server/package.json", import.meta.url))("ws");
  const socket = new WebSocket(url, { origin: phoneOrigin });
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const exchange = (payload, match) =>
    new Promise((resolve, reject) => {
      const expired = setTimeout(() => {
        socket.off("message", read);
        reject(Error("Missing paired external attachment reply"));
      }, 10000);
      function read(raw) {
        const event = JSON.parse(String(raw));
        if (!match(event)) return;
        clearTimeout(expired);
        socket.off("message", read);
        resolve(event);
      }
      socket.on("message", read);
      socket.send(JSON.stringify(payload));
    });
  const call = (method, params) => {
    const requestId = randomUUID();
    return exchange(
      { type: "session.v2.read", requestId, method, params },
      (e) => e.requestId === requestId,
    );
  };
  try {
    const loggedIn = await exchange(
      { type: "auth.device", deviceId: auth.device.id, secretHash: paired.secretHash },
      (e) => e.type === "auth.ok" || e.type === "auth.failed",
    );
    assert.equal(loggedIn.type, "auth.ok");
    assert.equal((await call("initialize", { sessionVersions: [2] })).result.sessionVersion, 2);
    for (const { input, receipt } of writes) {
      const { channel: _, input: body, ...key } = input;
      assert.deepEqual((await call("session-v2/sessions/getInputReceipt", key)).result, receipt);
      assert.deepEqual(
        (await call("session-v2/sessions/submitInput", input)).result.receipt,
        receipt,
      );
      assert.equal(
        (
          await call("session-v2/sessions/submitInput", {
            ...input,
            input: { ...body, attachments: [{ ...body.attachments[0], name: "other.png" }] },
          })
        ).error.code,
        -32022,
      );
    }
    const { hostId, projectId, sessionId } = writes[0].input;
    await exchange(
      { type: "session.select", sessionId },
      (e) => e.type === "permission.mode" && e.sessionId === sessionId,
    );
    const rejected = [];
    for (const [label, attachment] of [
      [
        "unsupported-pdf",
        { transport: "upload", uploadId: "fixture-missing-upload", mime: "application/pdf" },
      ],
      [
        "forged-png",
        { transport: "inline", dataUrl: "data:image/png;base64,YWJj", mime: "image/png" },
      ],
    ]) {
      const key = { hostId, projectId, sessionId, inputId: label, operationId: label };
      const input = {
        ...key,
        channel: "mobile",
        input: {
          text: label,
          attachments: [{ ...attachment, name: "fake", clientId: label, size: 3 }],
        },
      };
      const first = await call("session-v2/sessions/submitInput", input);
      assert.equal(first.result?.receipt?.status, "rejected", JSON.stringify(first));
      assert.deepEqual(
        (await call("session-v2/sessions/getInputReceipt", key)).result,
        first.result.receipt,
      );
      assert.deepEqual(
        (await call("session-v2/sessions/submitInput", input)).result.receipt,
        first.result.receipt,
      );
      rejected.push(label);
    }
    const forged = await call("session-v2/sessions/submitInput", {
      hostId,
      projectId,
      sessionId,
      channel: "mobile",
      inputId: "fake-history-ownership",
      operationId: "fake-history-ownership",
      input: { text: "not a new ownership reference", historyAttachments: { files: [{}] } },
    });
    assert.equal(forged.error.code, -32602);
    return rejected;
  } finally {
    socket.terminate();
  }
}
