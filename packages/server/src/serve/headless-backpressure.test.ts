import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const serverEntry = fileURLToPath(new URL("../../dist/serve/headless-server.js", import.meta.url));
const serverPackage = fileURLToPath(new URL("../../package.json", import.meta.url));

// Native ws exposes TCP backpressure; Bun's compatibility WebSocket does not
// provide the same socket.pause()/bufferedAmount behavior. Exercise the built
// deployment artifact in Node, after the normal build/typecheck gate.
const NATIVE_FIXTURE = String.raw`
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { startHeadlessServer } = await import(pathToFileURL(process.argv[2]).href);
const { WebSocket } = createRequire(process.argv[3])('ws');
const dir = realpathSync(process.argv[4]);
const cwd = join(dir,'workspace'); mkdirSync(cwd);
const load=async name=>import(JSON.parse(process.argv[5])[name]);
const {SessionManager}=await load('@cjhyy/code-shell-core');
const {SessionOutputJournal}=await load('@cjhyy/code-shell-core/internal');
const {SessionV2Directory}=await load('@cjhyy/code-shell-host/session-v2');
const {environmentIdentity}=await import(new URL('../environment-identity.js',pathToFileURL(process.argv[2])));
const {statSync}=await import('node:fs');
const {createHash}=await import('node:crypto');
const data=join(dir,'data'),root=join(data,'worker','sessions'),sessionId='history';
mkdirSync(root,{recursive:true});
const projectId=await environmentIdentity(data);
const {dev,ino}=statSync(cwd,{bigint:true});
const mainRootId=createHash('sha256').update(JSON.stringify([cwd,String(dev),String(ino)])).digest('hex');
const sessions=new SessionManager(root);
const {state}=sessions.create(cwd,'fixture','fixture',sessionId);
sessions.saveStateOrUpdateFields(state,{project:{projectId,mainRootId},sessionV2CreatedAt:state.startedAt});
const directory=new SessionV2Directory(join(data,'session-v2'),root);
assert(directory.register({sessionId,projectId,createdAt:state.startedAt}));
const hostId=directory.hostId;
directory.close();
const historyBytes=60*1024;
for(let i=0;i<14;i++){
 const runId='run-'+i;
 sessions.startSessionRun(state,runId);
 const journal=new SessionOutputJournal(root,sessionId,runId);
 journal.append({type:'session_started',sessionId,runId,promptTokens:0});
 journal.append({type:'text_delta',runId,text:'x'.repeat(historyBytes)});
 journal.append({type:'turn_complete',runId,reason:'completed'});
}
const query={method:'session-v2/items/list',params:{hostId,sessionId,limit:14}};
const drops=[];
const server = await startHeadlessServer({host:'127.0.0.1',port:0,cwd,dataDir:join(dir,'data'),workerEntryPath:join(dir,'unused-worker.cjs'),authMode:'hub',log:(event,data)=>{if(event==='tab.backpressure_drop')drops.push(data)}});
let slow,healthy,slowPort=0,peak=0;
const send = WebSocket.prototype.send;
WebSocket.prototype.send=function(...args){const value=send.apply(this,args);if(this._isServer&&this._socket?.remotePort===slowPort)peak=Math.max(peak,this.bufferedAmount);return value};
try {
 const setup=await fetch(server.url+'/api/v1/auth/setup',{method:'POST',headers:{origin:server.url,'content-type':'application/json'},body:JSON.stringify({token:server.bootstrapToken,username:'fixture',password:'snapshot-backpressure-fixture'})});
 assert.equal(setup.status,200);
 const cookie=setup.headers.get('set-cookie').split(';')[0];
 const connect=async()=>{const ws=new WebSocket(server.url.replace('http:','ws:')+'/ws',{headers:{cookie,origin:server.url}});ws.on('error',()=>{});await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)});return ws};
 const init=ws=>new Promise((resolve,reject)=>{
 ws.once('message',data=>{const reply=JSON.parse(data);if(reply.result?.sessionVersion===3) resolve();else reject(Error(String(data)))});
 ws.send(JSON.stringify({jsonrpc:'2.0',id:'hello',method:'initialize',params:{sessionVersions:[3]}}));
});
slow=await connect(); healthy=await connect(); await Promise.all([init(slow),init(healthy)]);slowPort=slow._socket.localPort; slow._socket.pause();
 let healthyResult;
 healthy.on('message',data=>{const message=JSON.parse(data);if(message.id==='healthy')healthyResult=message});
 for(let i=0;i<50 && !drops.length;i++) {
  slow.send(JSON.stringify({jsonrpc:'2.0',id:'slow-'+i,...query}));
  await new Promise(resolve=>setTimeout(resolve,50));
 }
 healthy.send(JSON.stringify({jsonrpc:'2.0',id:'healthy',...query}));
 const deadline=Date.now()+4000;
 while((!healthyResult||server.tabCount()!==1)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
 assert.equal(healthyResult?.result?.data.length,14,JSON.stringify({error:healthyResult?.error,peak,size:healthyResult?.result?.data.length}));
 assert.equal(drops.length,1,'repeat snapshots must hit the same outbound guard as live events');
 assert.equal(drops[0].reason,'socket-backlog');
 assert(peak<20*1024*1024,'the paused peer must not queue every requested history');
 assert.equal(server.tabCount(),1);
 assert.equal(healthy.readyState,WebSocket.OPEN);
 assert.equal(healthyResult?.error,undefined);
 assert.equal(healthyResult?.result.data[0].text.text.length,historyBytes);
 assert.equal(server.bridge.hasChild(),false,'reading history must not start an agent worker');
 console.log(JSON.stringify({peakBufferedBytes:peak,healthyHistoryBytes:historyBytes,dropReason:drops[0].reason,workerStarted:false}));
} finally {
 slow?.terminate(); healthy?.terminate(); await server.close(); WebSocket.prototype.send=send;
}
`;

test.skipIf(!existsSync(serverEntry))(
  "native Hub bounds repeated large snapshots while a healthy peer receives its complete history",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-hub-native-backpressure-"));
    const entry = join(dir, "fixture.mjs");
    const isolatedHome = join(dir, "home");
    mkdirSync(isolatedHome);
    writeFileSync(entry, NATIVE_FIXTURE);
    try {
      const result = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = spawn(
            "node",
            [
              entry,
              serverEntry,
              serverPackage,
              dir,
              JSON.stringify(
                Object.fromEntries(
                  [
                    "@cjhyy/code-shell-core",
                    "@cjhyy/code-shell-core/internal",
                    "@cjhyy/code-shell-host/session-v2",
                  ].map((name) => [name, import.meta.resolve(name)]),
                ),
              ),
            ],
            {
              // The deployment fixture must not discover a developer's user settings or plugins.
              env: {
                ...process.env,
                HOME: isolatedHome,
                USERPROFILE: isolatedHome,
                CODE_SHELL_HOME: join(isolatedHome, ".code-shell"),
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let output = "";
          const capture = (part: Buffer) => {
            output = (output + part.toString()).slice(-20_000);
          };
          child.stdout.on("data", capture);
          child.stderr.on("data", capture);
          const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
          child.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.once("close", (code) => {
            clearTimeout(timer);
            resolve({ code, output });
          });
        },
      );
      expect(result.code, result.output).toBe(0);
      expect(result.output).toContain('"healthyHistoryBytes":61440');
      expect(result.output).toContain('"workerStarted":false');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
