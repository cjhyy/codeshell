// Actual AgentServer writes -> Desktop Session v3 Host reads -> RemoteHostManager
// `session.v2.read` -> the phone's real `useRemoteApp` (`workSessionRead`).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { act } from "react";
import {
  AgentServer,
  ChatSessionManager,
  Engine,
  sessionsRoot,
  SessionManager,
  type StreamEvent,
} from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sessionV3, type SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { RemoteHostManager, TrustedDeviceStore } from "@cjhyy/code-shell-server/mobile-remote";
import { getProjectStore } from "../../packages/desktop/src/main/project-store.js";
import { setTrust } from "@cjhyy/code-shell-host/project-trust";
import {
  ensureMiniDom,
  flushMicrotasks,
  renderHook,
} from "../../packages/web/src/test-utils/renderHook.js";
import { useRemoteApp } from "../../packages/web/src/hooks/useRemoteApp.js";
import {
  changes,
  hello,
  itemKey,
  itemsList,
  itemsRead,
  open,
  openV3Host,
  pairedSocket,
  v3Workers,
} from "./mobile-v3-host.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const SESSION = "native-mobile";
const TOOL_CALL = "call_mobile_fixture_tool";
const SUMMARY_OPEN_BYTES = 100 * 1024;
const conversational = new Set(["userMessage", "agentMessage"]);
const sorted = (items: readonly SessionItem[]) => items.map(itemKey).sort();

export async function run(origin: string, root: string, port: number, workerDir: string) {
  const startedAt = Date.now();
  const nativeNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const project = await getProjectStore().createFromPath(cwd);
  await setTrust(cwd, "trusted");
  const resolved = getProjectStore().resolveExactRootSync(cwd);
  assert.ok(resolved, "fixture project root must resolve");
  const parts = Array.from({ length: 2205 }, (_, index) => `${index}-汉🙂${"x".repeat(4096)}\n`);
  const expected = parts.join("");
  assert.ok(Buffer.byteLength(expected) > 8 * 1024 * 1024);
  const host = await openV3Host(v3Workers(workerDir));
  const hostId = host.hostId;
  const address = { hostId, sessionId: SESSION };
  const forwarded: Array<{ method: string; since?: unknown }> = [];
  const read = host.sessionRead.read.bind(host.sessionRead);
  host.sessionRead.read = (input, signal) => {
    const params = input.params as { since?: unknown };
    forwarded.push({ method: input.method, since: params?.since });
    return read(input, signal);
  };
  let modelRequests = 0;
  const toolNames: string[] = [];
  const devices = new TrustedDeviceStore(join(root, "trusted-devices.json"));
  const device = devices.addDevice({
    name: "Synthetic phone",
    secretHash: "synthetic-mobile-secret",
  });
  const routed: string[] = [];
  const chunk = (delta: object, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "gpt-4o", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const remote = new RemoteHostManager({
    devices,
    sessionRead: host.sessionRead,
    webApi: {
      start() {},
      async close() {},
      revokeDevice() {},
      async handle(request, response) {
        if (request.url !== "/api/v1/sdk/chat/completions") return false;
        let raw = "";
        for await (const piece of request) raw += piece;
        const body = JSON.parse(raw);
        assert.equal(body.stream, true);
        modelRequests++;
        response.setHeader("content-type", "text/event-stream");
        const lastAssistant = body.messages.findLast(
          (m: { role: string }) => m.role === "assistant",
        );
        if (modelRequests === 1) {
          for (const tool of body.tools ?? []) toolNames.push(tool.function?.name);
          assert.ok(toolNames.includes("ToolSearch"), "fixture tool unavailable: " + toolNames);
          response.write(
            chunk({
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: TOOL_CALL,
                  type: "function",
                  function: {
                    name: "ToolSearch",
                    arguments: JSON.stringify({ query: "select:Write" }),
                  },
                },
              ],
            }),
          );
          response.end(chunk({}, "tool_calls") + "data: [DONE]\n\n");
          return true;
        }
        const texts = lastAssistant?.tool_calls?.length ? parts : ["native-follow-up"];
        for (const text of texts)
          if (!response.write(chunk({ content: text }))) await once(response, "drain");
        response.end(chunk({}, "stop") + "data: [DONE]\n\n");
        return true;
      },
    } as never,
    async onClientEvent(raw) {
      routed.push((raw as { type: string }).type);
    },
  });
  let cleanupEngine = () => {};
  let cleanupGateway = async () => {};
  let cleanupHook = async () => {};
  try {
    await remote.start({ host: "127.0.0.1", port });
    const engine = new Engine({
      llm: {
        provider: "openai",
        model: "gpt-4o",
        apiKey: "synthetic",
        baseUrl: origin + "/api/v1/sdk",
        // The synthetic long reply must not invoke unrelated compaction models.
        maxContextTokens: 10_000_000,
      },
      cwd,
      sessionStorageDir: sessionsRoot(),
      settingsScope: "isolated",
      headless: true,
      maxTurns: 4,
      behaviorProfiles: [
        {
          id: "mobile-fixture",
          disableSessionTitle: true,
          disableHooks: true,
          disableInstructions: true,
          disableMemoryContext: true,
          disableCapabilityContext: true,
          disableSourcesContext: true,
          disableMcp: true,
        },
      ],
    });
    cleanupEngine = () => engine.dispose();
    engine.getHookRegistry().clear();
    let frames = 0,
      publishedSubmitEchoes = 0;
    let observed = Promise.resolve();
    let deliver!: (request: unknown) => void;
    const waiting = new Map<number, (message: { result?: any; error?: any }) => void>();
    const gateway = new AgentServer({
      chatManager: new ChatSessionManager({
        runtime: engine.runtime ?? ({} as never),
        engineFactory: () => engine,
      }),
      ownsBackgroundWakeups: false,
      transport: {
        onMessage(handler) {
          deliver = handler;
        },
        close() {},
        send(raw) {
          const message = raw as {
            id?: number;
            error?: { message: string };
            result?: { reason: string; text: string };
            method?: string;
            params?: { sessionId: string; event: StreamEvent & { outputCursor?: string } };
          };
          if (message.method === "agent/streamEvent" && message.params) {
            const { sessionId, event } = message.params;
            if (event.type === "error")
              console.error(JSON.stringify({ fixtureEngineError: event }));
            frames++;
            const echo = event as { type: string; clientMessageId?: string };
            if (
              echo.type === "session_user_message" &&
              echo.clientMessageId === "stable-native-submit"
            )
              publishedSubmitEchoes++;
            // Main's notifyOutput order: registration receipt, then the live source.
            observed = observed.then(() => host.observe(sessionId, event, project.id));
          }
          if (message.id !== undefined) waiting.get(message.id)?.(message);
        },
      },
    });
    cleanupGateway = () => gateway.close();
    const agentRun = async (id: number, task: string, clientMessageId: string) => {
      const reply = new Promise<{ result?: any; error?: any }>((done) => waiting.set(id, done));
      deliver({
        jsonrpc: "2.0",
        id,
        method: "agent/run",
        params: {
          task,
          displayText: task,
          sessionId: SESSION,
          clientMessageId,
          behaviorMode: "mobile-fixture",
          cwd,
          workspaceContext: resolved.workspaceContext,
          projectTrusted: true,
          // Desktop asks the creating run for the Session v2 registration receipt.
          captureSessionV2Creation: true,
        },
      });
      const message = await reply;
      await observed;
      if (message.error) throw new Error(message.error.message);
      return message.result as { reason: string; text: string };
    };
    const first = await agentRun(77, "Return local fixture output", "stable-native-submit");
    assert.equal(first.reason, "completed");
    assert.equal(
      hash(first.text),
      hash(expected),
      JSON.stringify({ length: first.text.length, head: first.text.slice(0, 200), modelRequests }),
    );
    assert.equal(modelRequests, 2, "one tool round and one long reply");
    assert.ok(frames > 2000);
    assert.equal(publishedSubmitEchoes, 1);
    const journalBytes = statSync(join(sessionsRoot(), SESSION, "output-journal.jsonl")).size;

    // Direct Host reads: the reference every phone observation is compared to.
    const directOpen = async () => {
      for (let attempt = 0; ; attempt++) {
        const page = sessionV3[open].result.parse(
          await host.direct(open, {
            ...address,
            initialTurnsPage: { limit: 20, itemsView: "summary" },
          }),
        );
        const settled = page.turns.every((turn) => turn.status !== "inProgress");
        if (settled || attempt > 200) return page;
        await sleep(20);
      }
    };
    const summary = await directOpen();
    const summaryBytes = Buffer.byteLength(JSON.stringify(summary));
    assert.ok(summaryBytes <= SUMMARY_OPEN_BYTES, "summary first page exceeds its budget");
    const [toolTurn] = summary.turns;
    assert.ok(toolTurn && toolTurn.itemsView === "summary");
    const summaryItems = summary.turns.flatMap((turn) => turn.items ?? []);
    assert.ok(
      summaryItems.every((item) => conversational.has(item.type)),
      "tool item on summary page",
    );
    // A summary names where its steps are and how many, never what they did.
    const { steps, ...withoutSteps } = toolTurn;
    assert.deepEqual(
      steps?.groups.map(({ itemId, count, byType }) => ({ itemId, count, byType })),
      [{ itemId: TOOL_CALL, count: 1, byType: { toolCall: 1 } }],
    );
    assert.ok(!JSON.stringify(withoutSteps).includes(TOOL_CALL), "tool detail on summary page");
    const reply = summaryItems.find(
      (item): item is Extract<SessionItem, { type: "agentMessage" }> =>
        item.type === "agentMessage" && item.itemId === toolTurn.finalAgentItemId,
    );
    assert.ok(reply?.text.truncated, "8 MiB reply must be cut on the summary page");
    const replyAt = { sessionId: SESSION, turnId: toolTurn.turnId, itemId: reply.itemId };
    const whole = await host.readWhole(host.direct, replyAt);
    assert.equal(hash(whole.text), hash(expected), "items/read must return the whole reply");
    assert.equal(whole.totalLength, Buffer.byteLength(expected));
    const expandedDirect = sessionV3[itemsList].result.parse(
      await host.direct(itemsList, { ...address, turnId: toolTurn.turnId, deferOutput: true }),
    );
    const toolItems = expandedDirect.data.filter((item) => !conversational.has(item.type));
    assert.ok(toolItems.length > 0 && JSON.stringify(toolItems).includes(TOOL_CALL));

    // The actual phone hook, over the actual WebSocket and Host forwarding.
    const NativeEvent = globalThis.Event;
    const NativeMessageEvent = globalThis.MessageEvent;
    ensureMiniDom();
    // One PID hosts Node and a tiny React DOM; keep the Node SDK's browser refusal.
    Reflect.deleteProperty(globalThis, "navigator");
    Object.defineProperty(globalThis, "Event", { configurable: true, value: NativeEvent });
    const storage = new Map([
      ["cs.deviceId", device.id],
      ["cs.deviceSecret", "synthetic-mobile-secret"],
      ["cs.deviceName", "Synthetic phone"],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    const NativeWebSocket = globalThis.WebSocket;
    assert.equal(typeof NativeWebSocket, "function", "Native Mobile smoke requires Node >=22.16");
    const wsUrl = origin.replace(/^http/, "ws") + "/ws";
    class FixtureWebSocket extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        assert.equal(String(url), wsUrl, "Non-fixture WebSocket refused");
        super(url, protocols);
        // The Host marks a device online before the browser consumes auth.ok.
        let delayedAuthentication = false;
        this.addEventListener("message", (event) => {
          if (delayedAuthentication || JSON.parse(String(event.data)).type !== "auth.ok") return;
          delayedAuthentication = true;
          event.stopImmediatePropagation();
          setTimeout(
            () => this.dispatchEvent(new NativeMessageEvent("message", { data: event.data })),
            100,
          );
        });
      }
    }
    assert.throws(() => new FixtureWebSocket("wss://example.com/ws"), /Non-fixture/);
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FixtureWebSocket });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin, pathname: "/mobile", search: "" },
    });
    Object.defineProperty(window, "history", { configurable: true, value: { replaceState() {} } });
    const hook = await renderHook(() => useRemoteApp());
    cleanupHook = () => hook.unmount();
    const selection = () => hook.result.current.workSessionRead.selection;
    const phone = () => selection()?.session;
    const until = async (condition: () => boolean, label: string) => {
      for (let count = 0; count < 1000; count++) {
        await act(async () => {
          await sleep(10);
          await flushMicrotasks();
        });
        if (condition()) return;
      }
      throw new Error(
        "Mobile fixture did not settle at " +
          label +
          ": " +
          JSON.stringify({
            status: hook.result.current.status,
            notice: hook.result.current.notice,
            phase: selection()?.phase,
            error: selection()?.error,
            reader: hook.result.current.workSessionRead.status,
            turns: phone()?.turns.map((turn) => [turn.turnId, turn.status]),
            visible: phone()?.visibleItems.map((item) => [item.turnId, item.itemId, item.type]),
            watermark: phone()?.watermark,
            syncing: phone()?.syncing,
            forwarded: forwarded.slice(-8),
            routed: routed.slice(-8),
          }),
      );
    };
    await until(
      () =>
        remote.onlineDeviceIds().includes(device.id) &&
        hook.result.current.status === "online" &&
        hook.result.current.workSessionRead.sessions.some((row) => row.sessionId === SESSION),
      "catalog",
    );
    await act(async () => {
      assert.equal(hook.result.current.selectSession(SESSION), true);
      await flushMicrotasks();
    });
    // Items the phone read in full replace the summary page's cut copies.
    const fuller = new Map<string, SessionItem>();
    const at = (item: SessionItem) => item.turnId + "\n" + item.itemId;
    const sameAs = (page: typeof summary) => {
      const state = phone();
      if (!state || selection()?.phase !== "ready") return false;
      const reference = page.turns
        .flatMap((turn) => turn.items ?? [])
        .map((item) => fuller.get(at(item)) ?? item);
      // What the phone shows from everything it holds, against the Host's reads.
      return JSON.stringify(sorted(state.visibleItems)) === JSON.stringify(sorted(reference));
    };
    await until(() => sameAs(summary), "summary open");
    const opened = phone()!;
    assert.deepEqual(sorted(opened.items), sorted(summaryItems));
    assert.ok(opened.visibleItems.every((item) => conversational.has(item.type)));
    assert.ok(
      !JSON.stringify([opened.items, opened.visibleItems]).includes(TOOL_CALL),
      "phone first page carries tool detail",
    );
    assert.ok(
      !forwarded.some(({ method }) => method === itemsList),
      "summary open needs no items/list",
    );
    let viaPhone!: SessionItem;
    await act(async () => {
      viaPhone = await hook.result.current.workSessionRead.readItem(replyAt.turnId, replyAt.itemId);
    });
    const viaHost = sessionV3[itemsRead].result.parse(
      await host.direct(itemsRead, {
        ...address,
        turnId: replyAt.turnId,
        itemIds: [replyAt.itemId],
      }),
    );
    assert.equal(itemKey(viaPhone), itemKey(viaHost.data[0]!));
    fuller.set(at(viaHost.data[0]!), viaHost.data[0]!);
    // Whole body through the actual Host forwarding on a paired socket.
    const wire = await pairedSocket(wsUrl, device.id, "synthetic-mobile-secret");
    for (const method of ["unknown", "__proto__", "constructor", "toString"]) {
      await assert.rejects(wire.call(method as never, {}), /Unknown mobile session method/);
      const reply = await read(
        { deviceId: device.id, viewerId: "fixture", method: method as never, params: {} },
        new AbortController().signal,
      );
      assert.deepEqual(reply, {
        error: { code: -32601, message: "Unknown mobile session method" },
      });
    }
    const wholeViaWire = await host.readWhole(wire.call, replyAt);
    assert.equal(hash(wholeViaWire.text), hash(expected));
    const wireBytes = wire.maxReplyBytes();
    assert.ok(wireBytes <= 1024 * 1024, "items/read range reply exceeds a frame");
    wire.close();
    // A second actual request lands live on the phone's subscription.
    let follow!: { reason: string };
    await act(async () => {
      follow = await agentRun(78, "Follow up", "stable-native-follow");
    });
    assert.equal(follow.reason, "completed");
    const followed = await directOpen();
    await until(() => sameAs(followed), "live follow-up");
    const followTurn = followed.turns.find((turn) => turn.turnId !== toolTurn.turnId)!;
    const followUsers = phone()!.items.filter(
      (item) => item.type === "userMessage" && item.turnId === followTurn.turnId,
    );
    assert.equal(followUsers.length, 1);
    // An idempotent retry of the first input calls no model and publishes nothing.
    const beforeRetry = { modelRequests, frames };
    let replayed!: { reason: string; text: string };
    await act(async () => {
      replayed = await agentRun(79, "Return local fixture output", "stable-native-submit");
    });
    assert.equal(replayed.reason, "completed");
    assert.equal(hash(replayed.text), hash(expected));
    assert.deepEqual({ modelRequests, frames }, beforeRetry, "Idempotent retry must not run");

    // Disconnect, write while offline, reconnect: reconcile from the watermark.
    const before = { watermark: phone()!.watermark, incarnation: phone()!.incarnation };
    assert.ok(before.watermark !== undefined && before.incarnation);
    await act(async () => {
      await remote.stop();
      await sleep(20);
    });
    await until(() => hook.result.current.status !== "online", "disconnect");
    // The model endpoint shares the stopped server, so the production journal
    // writer commits this whole turn while no phone is connected.
    const writeTurn = (runId: string, ask: string, text: string) => {
      const manager = new SessionManager();
      manager.startSessionRun(manager.readSessionState(SESSION)!, runId);
      const journal = new SessionOutputJournal(sessionsRoot(), SESSION, runId);
      const events: StreamEvent[] = [
        { type: "session_started", sessionId: SESSION, promptTokens: 0 },
        {
          type: "session_user_message",
          sessionId: SESSION,
          clientMessageId: ask,
          text: ask,
        } as never,
        { type: "text_delta", text },
        { type: "turn_complete", reason: "completed", text } as never,
      ];
      for (const event of events) journal.append({ ...event, runId } as StreamEvent);
    };
    writeTurn("native-offline", "offline-ask", "offline-tail");
    const reconnectFrom = forwarded.length;
    await act(() => remote.start({ host: "127.0.0.1", port }).then(() => {}));
    const latest = await directOpen();
    await until(() => hook.result.current.status === "online" && sameAs(latest), "reconnect");
    const resumed = forwarded.slice(reconnectFrom);
    assert.ok(
      resumed.some(
        ({ method, since }) =>
          (method === changes || method === "session-v2/sessions/subscribe") &&
          since === before.watermark,
      ),
      "reconnect must reconcile from the watermark: " + JSON.stringify(resumed),
    );
    assert.equal(phone()!.incarnation, before.incarnation);
    assert.ok(phone()!.items.some((item) => JSON.stringify(item).includes("offline-tail")));

    // An unfinished run: one live frame is dropped, its suffix still joins from
    // durable history, and the turn stays in progress.
    const manager = new SessionManager();
    const active = manager.readSessionState(SESSION)!;
    manager.startSessionRun(active, "native-tail");
    const writer = new SessionOutputJournal(sessionsRoot(), SESSION, "native-tail");
    const publish = (event: StreamEvent, live: boolean) => {
      const outputCursor = writer.append({ ...event, runId: "native-tail" } as StreamEvent);
      if (live)
        host.methods.liveSource!.publish(SESSION, {
          ...event,
          runId: "native-tail",
          outputCursor,
        } as never);
    };
    publish({ type: "session_started", sessionId: SESSION, promptTokens: 0 }, true);
    publish(
      {
        type: "session_user_message",
        sessionId: SESSION,
        clientMessageId: "tail-ask",
        text: "tail",
      } as never,
      true,
    );
    publish({ type: "text_delta", text: "missing-" }, false);
    publish({ type: "text_delta", text: "suffix" }, true);
    const tailReply = (items: readonly SessionItem[]) =>
      items.find(
        (item) => item.type === "agentMessage" && JSON.stringify(item).includes("missing-suffix"),
      );
    await until(() => !!tailReply(phone()!.items), "dropped live frame");
    const hostTail = sessionV3[open].result.parse(
      await host.direct(open, {
        ...address,
        initialTurnsPage: { limit: 20, itemsView: "summary" },
      }),
    );
    const tailTurnId = tailReply(hostTail.turns.flatMap((turn) => turn.items ?? []))?.turnId;
    assert.ok(tailTurnId, "the Host holds the joined suffix");
    const hostTurn = hostTail.turns.find((turn) => turn.turnId === tailTurnId)!;
    assert.notEqual(hostTurn.status, "completed", "EOF is not terminal");
    await until(() => sameAs(hostTail), "tail equality");
    assert.equal(
      phone()!.turns.find((turn) => turn.turnId === tailTurnId)?.status,
      hostTurn.status,
    );

    // Expanding the turn fetches tool items with deferred output, like the Host list.
    await act(async () => {
      await hook.result.current.workSessionRead.expand(toolTurn.turnId);
    });
    await until(() => phone()!.expanded.includes(toolTurn.turnId), "expand");
    const turnItems = phone()!.items.filter((item) => item.turnId === toolTurn.turnId);
    assert.deepEqual(sorted(turnItems), sorted(expandedDirect.data));
    assert.ok(phone()!.visibleItems.some((item) => !conversational.has(item.type)));
    await act(async () => {
      await hook.result.current.workSessionRead.collapse(toolTurn.turnId);
    });

    // Revocation: the project and then the device.
    await getProjectStore().remove(project.id);
    await assert.rejects(host.direct(open, address));
    await act(async () => {
      devices.revoke(device.id);
      remote.revokeDevice(device.id);
    });
    await until(() => !remote.onlineDeviceIds().length, "device revoked");
    assert.deepEqual(
      [...new Set(routed.filter((type) => type.startsWith("session.")))],
      ["session.select"],
    );
    console.log(
      JSON.stringify({
        mobileV3Read: true,
        elapsedMs: Date.now() - startedAt,
        actualPid: process.pid,
        ppid: process.ppid,
        homeHash: hash(process.env.HOME!),
        modelRequests,
        frames,
        replyBytes: Buffer.byteLength(expected),
        journalBytes,
        summaryBytes,
        rangeParts: whole.parts,
        maxWireReplyBytes: wireBytes,
        forwardedReads: host.reads(),
        stableSubmit: true,
        actualFollowUpInput: true,
        actualIdempotentRetry: true,
        summaryHasNoTools: true,
        expandedMatchesHost: true,
        authenticatedWsReconnect: true,
        reconciledFromWatermark: true,
        droppedLiveFrameJoined: true,
        unfinishedNotCompleted: true,
        projectRevoked: true,
        deviceRevoked: true,
      }),
    );
  } finally {
    await cleanupHook();
    await cleanupGateway();
    cleanupEngine();
    await remote.stop();
    await host.close();
    if (nativeNavigator) Object.defineProperty(globalThis, "navigator", nativeNavigator);
  }
}
