import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveWritePolicy } from "@cjhyy/code-shell-core/internal";
import { WorkerBridgeCore } from "../worker-bridge-core.js";
import { createHubAutomationWorker } from "./automation-worker.js";
import {
  HubAutomationCancelledError,
  HubAutomationUncertainError,
  type HubAutomationRequest,
} from "../panels/hub-automations.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const script = `
const {createInterface}=require('node:readline');
const {existsSync}=require('node:fs');
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
let running; const approvals=[],cancels=[];
createInterface({input:process.stdin}).on('line',line=>{
 const frame=JSON.parse(line), params=frame.params||{};
 if(frame.method==='agent/run'){
  running=frame;
  if(params.task==='crash'){process.exit(7);return;}
  if(params.task==='silent'){process.on('SIGTERM',()=>{send({method:'test/silent-stopping'});setInterval(()=>{if(existsSync(exitReleasePath))process.exit(0);},5);});send({method:'test/silent-ready'});return;}
  send({method:'agent/runAccepted',params:{requestId:frame.id,sessionId:params.sessionId}});
  if(params.task==='hold')return;
  if(params.task.startsWith('ends:')){send({id:frame.id,result:{text:'What the run said',reason:params.task.slice(5)}});return;}
  const approval={method:'agent/approvalRequest',params:{sessionId:params.sessionId,requestId:'approval-1',connectionId:'worker-route',generation:42,request:{toolName:params.task==='internal'?'__panel_action__':'Write',args:{file_path:'proof.txt'},description:'test approval'}}};
  if(params.task==='explicit')approval.params.requireExplicitApproval=true;
  send(approval);send(approval);
 } else if(frame.method==='agent/approve'){
  approvals.push(params);send({id:frame.id,result:{ok:true}});
  send({id:running.id,result:{reason:'completed'}});running=undefined;
 } else if(frame.method==='agent/cancel'){
  cancels.push(params);
  send({id:frame.id,result:{ok:true}});
  setTimeout(()=>{if(running){send({id:running.id,result:{reason:'aborted_streaming'}});running=undefined;}},80);
 } else if(frame.method==='test/state')send({id:frame.id,result:{approvals,cancels,run:running?.params}});
});
`;
function fixture(timeout = 5000) {
  const root = mkdtempSync(join(tmpdir(), "automation-worker-"));
  const file = join(root, "worker.cjs");
  const exitReleasePath = join(root, "allow-exit");
  const allowExit = () => writeFileSync(exitReleasePath, "release");
  writeFileSync(file, `const exitReleasePath=${JSON.stringify(exitReleasePath)};\n${script}`);
  let held = false,
    released = 0,
    ready = false,
    stopping = false;
  const bridge = new WorkerBridgeCore({
    entryPath: file,
    execPath: "node",
    fallbackCwd: () => root,
  });
  const worker = createHubAutomationWorker({
    bridge,
    cwd: root,
    admissionTimeoutMs: timeout,
    model: () => "fixture",
    reserve: () => {
      if (held) throw Error("busy");
      held = true;
      return () => {
        held = false;
        released++;
      };
    },
  });
  const forOperator: Array<Record<string, any>> = [];
  bridge.subscribeLines((line) => {
    const message = JSON.parse(line);
    if (message.method === "agent/approvalRequest" && !worker.handleApproval(message.params))
      forOperator.push(message.params);
    if (message.method === "test/silent-ready") ready = true;
    if (message.method === "test/silent-stopping") stopping = true;
  });
  cleanup.push(async () => {
    allowExit();
    await bridge.stopAndWait();
    rmSync(root, { recursive: true, force: true });
  });
  const request = (prompt: string, signal?: AbortSignal): HubAutomationRequest => ({
    job: {
      id: "1",
      name: "test",
      schedule: "1d",
      prompt,
      enabled: true,
      runCount: 1,
      createdAt: 1,
      cwd: root,
      resumeSessionId: "session-a",
      lastRunId: "run-one",
    },
    prompt,
    signal,
    needsOperator: () => false,
    ...resolveWritePolicy("full"),
  });
  const state = async () => {
    const result = await bridge.request(
      "test/state",
      {},
      {
        id: "state",
        consume: true,
        settleOnExit: true,
        failFast: true,
        timeoutMs: 1000,
        meta: { origin: "host", producer: "test" },
      },
    );
    if (result.status !== "result") throw Error(result.status);
    return result.result as any;
  };
  return {
    root,
    bridge,
    worker,
    request,
    state,
    forOperator,
    held: () => held,
    released: () => released,
    ready: () => ready,
    stopping: () => stopping,
    allowExit,
  };
}
async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw Error("timed out");
    await Bun.sleep(5);
  }
}

test("unattended approvals use the tier once and preserve the Worker routing tuple", async () => {
  const f = fixture();
  let policyCalls = 0;
  const request = f.request("approve");
  const backend = request.approvalBackend;
  request.approvalBackend = {
    requestApproval: (input) => {
      policyCalls++;
      return backend.requestApproval(input);
    },
  };
  await f.worker.execute(request);
  const state = await f.state();
  expect(policyCalls).toBe(1);
  expect(state.approvals).toHaveLength(1);
  expect(state.approvals[0]).toMatchObject({
    sessionId: "session-a",
    requestId: "approval-1",
    connectionId: "worker-route",
    generation: 42,
    decision: { approved: true },
  });
  expect(f.held()).toBe(false);
  expect(f.released()).toBe(1);
});

test("a tool the Panel was not approved for waits for the operator, not the task's own policy", async () => {
  const f = fixture();
  const request = f.request("approve");
  request.needsOperator = (toolName) => toolName === "Write";
  request.approvalBackend = {
    requestApproval: async () => {
      throw Error("must not answer for the operator");
    },
  };
  const executing = f.worker.execute(request);
  await until(() => f.forOperator.length > 0);
  expect((await f.state()).approvals).toEqual([]);
  expect(f.held()).toBe(true);
  const [{ request: asked, ...route }] = f.forOperator;
  expect(asked).toMatchObject({ toolName: "Write" });
  await f.bridge.request(
    "agent/approve",
    { ...route, decision: { approved: true } },
    { id: "operator", consume: true, timeoutMs: 1000, meta: { origin: "host", producer: "test" } },
  );
  await executing;
  expect((await f.state()).approvals).toMatchObject([{ decision: { approved: true } }]);
});

test("full unattended permission does not stand in for personal confirmation", async () => {
  const f = fixture();
  await f.worker.execute(f.request("explicit"));
  expect((await f.state()).approvals[0].decision).toMatchObject({
    approved: false,
    failure: "unavailable",
  });
});

test("page-owned internal callbacks are denied without calling the broad permission tier", async () => {
  const f = fixture();
  const request = f.request("internal");
  request.needsOperator = () => true;
  request.approvalBackend = {
    requestApproval: async () => {
      throw Error("must not approve internal callbacks");
    },
  };
  await f.worker.execute(request);
  expect((await f.state()).approvals[0].decision).toMatchObject({
    approved: false,
    failure: "unavailable",
  });
});

test("cancellation keeps exclusive Session ownership until the actual run result", async () => {
  const f = fixture();
  const signal = new AbortController();
  const executing = f.worker.execute(f.request("hold", signal.signal));
  await until(() => f.bridge.hasChild());
  expect(f.worker.ownsSession("session-a")).toBe(true);
  const admitted = (await f.state()).run;
  await expect(f.worker.execute(f.request("approve"))).rejects.toThrow(/active automation/);
  signal.abort();
  expect(f.held()).toBe(true);
  await executing;
  expect(admitted).toMatchObject({ trigger: "host_message", displayText: "hold" });
  // Its own run only, so a person's turn and queue are left alone.
  expect((await f.state()).cancels).toEqual([
    { sessionId: "session-a", expectedClientMessageId: admitted.clientMessageId },
  ]);
  expect(f.held()).toBe(false);
  expect(f.released()).toBe(1);
});

test("a Web-initiated stop is cancellation, while worker exit is an unknown outcome", async () => {
  const f = fixture();
  const executing = f.worker.execute(f.request("hold"));
  const rejected = executing.then(
    () => undefined,
    (error) => error,
  );
  await until(() => f.bridge.hasChild());
  await f.bridge.request(
    "agent/cancel",
    { sessionId: "session-a" },
    {
      id: "external-cancel",
      consume: true,
      settleOnExit: true,
      failFast: true,
      timeoutMs: 1000,
      meta: { origin: "serve", producer: "test" },
    },
  );
  expect(await rejected).toBeInstanceOf(HubAutomationCancelledError);
  await expect(f.worker.execute(f.request("crash"))).rejects.toBeInstanceOf(
    HubAutomationUncertainError,
  );
  expect(f.held()).toBe(false);
});

test("a run that waits for a person has stopped, any other end but completion has failed", async () => {
  const f = fixture();
  const end = (reason: string) => f.worker.execute(f.request(`ends:${reason}`));
  expect(await end("completed")).toBeUndefined();
  expect(await end("needs-human")).toEqual({ stoppedReason: "What the run said" });
  await expect(end("max_turns")).rejects.toThrow("max_turns");
  await expect(end("model_error")).rejects.toThrow("model_error");
});

test("admission timeout waits for actual process exit before releasing the Session", async () => {
  const f = fixture(250);
  // Make sure the real child can observe the signal even on a cold machine.
  // The run still times out without an admission receipt.
  f.bridge.ensureWorker();
  await f.state();
  const executing = f.worker.execute(f.request("silent"));
  const rejected = executing.then(
    () => undefined,
    (error) => error,
  );
  await until(f.ready);
  // Observe SIGTERM and hold the process alive until the test releases it.
  await until(f.stopping);
  expect(f.held()).toBe(true);
  expect(f.bridge.hasChild()).toBe(true);
  f.allowExit();
  expect(await rejected).toBeInstanceOf(HubAutomationUncertainError);
  expect(f.bridge.hasChild()).toBe(false);
  expect(f.released()).toBe(1);
});
