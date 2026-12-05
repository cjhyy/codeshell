/* global window */
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

/** Pair one synthetic device with the fixture's loopback-only Desktop gateway. */
export async function verifyPairedHostTerminal(application, page, terminalId, pid, project) {
  const observation = await application.evaluateHandle(({ powerSaveBlocker }) => {
    const original = powerSaveBlocker.start;
    const starts = [];
    powerSaveBlocker.start = function (mode) {
      const id = original.call(this, mode);
      starts.push({ mode, id });
      return id;
    };
    return {
      status: () =>
        starts.map(({ mode, id }) => ({ mode, active: powerSaveBlocker.isStarted(id) })),
      restore: () => {
        powerSaveBlocker.start = original;
      },
    };
  });
  try {
    const remoteId = await exercisePairedTerminal(page, terminalId, pid, observation, project);
    assert.deepEqual(await observation.evaluate((record) => record.status()), [
      { mode: "prevent-app-suspension", active: false },
    ]);
    console.log("Paired device held a native application power assertion until disconnect.");
    return remoteId;
  } finally {
    await observation.evaluate((record) => record.restore());
    await observation.dispose();
  }
}

async function exercisePairedTerminal(page, terminalId, pid, observation, { projectId, cwd }) {
  const pairing = await page.evaluate(() => window.codeshell.mobileRemote.start({ mode: "lan" }));
  const url = new URL(pairing.pairingUrl);
  assert.equal(url.hostname, "127.0.0.1");
  const socket = new WebSocket(`ws://${url.host}/ws`);
  const messages = [];
  socket.addEventListener("message", ({ data }) => messages.push(JSON.parse(data)));
  const send = (value) => socket.send(JSON.stringify(value));
  async function receive(type, predicate = () => true) {
    const deadline = Date.now() + 7000;
    do {
      const index = messages.findIndex((event) => event.type === type && predicate(event));
      if (index >= 0) return messages.splice(index, 1)[0];
      await delay(15);
    } while (Date.now() < deadline);
    throw new Error(
      `Missing ${type} from paired terminal. Received ${messages.map(({ type }) => type)}`,
    );
  }
  try {
    await once(socket, "open", { signal: AbortSignal.timeout(5000) });
    assert.deepEqual(await observation.evaluate((record) => record.status()), []);
    send({
      type: "pair.complete",
      token: url.searchParams.get("pairing"),
      name: "Host smoke phone",
      secretHash: "synthetic-host-terminal-fixture",
    });
    await receive("pair.ok");
    assert.deepEqual(await observation.evaluate((record) => record.status()), [
      { mode: "prevent-app-suspension", active: true },
    ]);
    send({ type: "terminal.list" });
    const off = await receive("terminal.list.ok");
    assert.equal(off.enabled, false);
    assert.deepEqual(off.terminals, []);
    assert.equal(
      await page.evaluate(() => window.codeshell.mobileRemote.setTerminalAccess(true)),
      true,
    );
    const list = await receive("terminal.list.ok", (event) => event.enabled);
    assert.equal(list.terminals.find((term) => term.id === terminalId)?.pid, pid);
    await page.evaluate((id) => {
      window.hostRemoteViewers = [];
      window.codeshell.onPtyRemoteViewers((event) => {
        if (event.sessionId === id) window.hostRemoteViewers.push(event.count);
      });
    }, terminalId);
    send({ type: "terminal.open", terminalId, requestId: "attach-desktop", cols: 80, rows: 24 });
    const opened = await receive(
      "terminal.opened",
      (event) => event.requestId === "attach-desktop",
    );
    assert.equal(opened.terminal.pid, pid);
    assert.match(opened.replay, /HOST_TERMINAL_READY/);
    await page.waitForFunction(() => window.hostRemoteViewers.at(-1) === 1);
    send({
      type: "terminal.input",
      terminalId,
      data: "node -p \"['PAIRED_SHELL','ECHO'].join('_')\"\r",
    });
    await page.waitForFunction(() => window.hostTerminalText.includes("PAIRED_SHELL_ECHO"));
    let output = "";
    while (!output.includes("PAIRED_SHELL_ECHO"))
      output += (await receive("terminal.data", (event) => event.terminalId === terminalId)).data;
    send({ type: "terminal.open", projectId, requestId: "new-on-phone", cols: 80, rows: 24 });
    const phoneShell = (
      await receive("terminal.opened", (event) => event.requestId === "new-on-phone")
    ).terminal;
    assert.equal(phoneShell.origin, "remote");
    const handle = "term:shared:desktop-smoke";
    const entries = await page.evaluate((path) => window.codeshell.ptyRemoteList(path), cwd);
    assert.ok(entries.some((entry) => entry.id === phoneShell.id && entry.live));
    const attached = await page.evaluate(
      ({ cwd, handle, remoteId }) => {
        window.phoneShellText = "";
        window.codeshell.onPtyData((event) => {
          if (event.sessionId === handle) window.phoneShellText += event.data;
        });
        return window.codeshell.ptyRemoteAttach({
          sessionId: handle,
          remoteId,
          cwd,
          cols: 80,
          rows: 24,
        });
      },
      { cwd, handle, remoteId: phoneShell.id },
    );
    assert.deepEqual(attached, { ok: true, live: true });
    await page.evaluate(
      (id) =>
        window.codeshell.ptyWrite(id, "node -p \"['PHONE_ORIGIN','SCROLLBACK'].join('_')\"\r"),
      handle,
    );
    let remoteOutput = "";
    while (!remoteOutput.includes("PHONE_ORIGIN_SCROLLBACK"))
      remoteOutput += (
        await receive("terminal.data", (event) => event.terminalId === phoneShell.id)
      ).data;
    await page.waitForFunction(() => window.phoneShellText.includes("PHONE_ORIGIN_SCROLLBACK"));
    await page.evaluate((id) => window.codeshell.ptyRemoteDetach(id), handle);
    await page.evaluate(() => window.codeshell.mobileRemote.setTerminalAccess(false));
    await receive("terminal.list.ok", (event) => !event.enabled);
    const archive = await page.evaluate(
      async ({ cwd, handle, remoteId }) => {
        const entries = await window.codeshell.ptyRemoteList(cwd);
        window.phoneShellText = "";
        const result = await window.codeshell.ptyRemoteAttach({
          sessionId: handle,
          remoteId,
          cwd,
          cols: 80,
          rows: 24,
        });
        return {
          ended: entries.some((entry) => entry.id === remoteId && !entry.live),
          result,
          text: window.phoneShellText,
        };
      },
      { cwd, handle, remoteId: phoneShell.id },
    );
    assert.ok(archive.ended);
    assert.deepEqual(archive.result, { ok: true, live: false });
    assert.ok(archive.text.includes("PHONE_ORIGIN_SCROLLBACK"));
    await page.waitForFunction(() => window.hostRemoteViewers.at(-1) === 0);
    send({ type: "terminal.open", terminalId, requestId: "after-revoke", cols: 80, rows: 24 });
    assert.equal(
      (await receive("terminal.error", (event) => event.requestId === "after-revoke")).code,
      "disabled",
    );
    const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
    socket.close();
    await closed;
    const deadline = Date.now() + 5000;
    while (await observation.evaluate((record) => record.status().some((entry) => entry.active))) {
      assert.ok(Date.now() < deadline, "Last socket closed but Desktop still prevents suspension");
      await delay(25);
    }
    console.log(
      "Paired loopback device verified Desktop and phone-created shells, shared output, archived scrollback and access revocation.",
    );
    return phoneShell.id;
  } finally {
    socket.close();
    await page.evaluate(() => window.codeshell.mobileRemote.stop());
  }
}
