import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { PanelAppDirectoryBookmarks } from "./directory-bookmarks.js";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PanelAppProcessService,
  resolvePanelExecutable,
  type PanelProcessOwner,
} from "./process-service.js";
import { PanelResourceService } from "./resources/service.js";
import { createPanelToolExecutor } from "./tool-executor.js";
import { PanelTaskCookieService } from "./task-cookies.js";
import { PanelToolJobService, type ToolJob } from "./tool-jobs.js";
import { PanelModelTraceService } from "./model-traces.js";
import type { Credential } from "@cjhyy/code-shell-core";

const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const scope = { appId: "fixture", projectPath: "/fixture-workspace", revision: "r1" };
const readRequest =
  'let text="";process.stdin.setEncoding("utf8");for await(const c of process.stdin)text+=c;const request=JSON.parse(text);';
async function eventually(check: () => boolean | Promise<boolean>) {
  const until = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() >= until) throw new Error("native executor fixture timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("reviewed native tool executor", () => {
  const cleanups: Array<() => Promise<void>> = [];
  type FixtureOptions = {
    directRead?: boolean;
    cookies?: boolean;
    modelTraces?: boolean;
    confirmExecution?: () => Promise<boolean>;
  };
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });
  async function fixture(
    source: string,
    dropEvents: boolean | ((event: string, payload: Record<string, unknown>) => boolean) = false,
    settings: boolean | FixtureOptions = false,
  ) {
    const options: FixtureOptions =
      typeof settings === "boolean" ? { cookies: settings } : settings;
    const root = await realpath(await mkdtemp(join(tmpdir(), "panel-tool-executor-")));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workDir = join(root, "work"),
      appData = join(root, "app-data"),
      bin = join(root, "bin");
    await Promise.all([workDir, appData, bin].map((path) => mkdir(path)));
    const entryPath = join(root, "entry.mjs");
    await writeFile(entryPath, source);
    const node = await resolvePanelExecutable("node");
    if (!node) throw new Error("Node fixture runtime is unavailable");
    await symlink(node, join(bin, "node"));
    let authorized = true;
    const owners = new Map<number, PanelProcessOwner>();
    const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const processes = new PanelAppProcessService({
      env: { PATH: bin },
      ...(options.modelTraces
        ? {
            modelTraces: new PanelModelTraceService({ storageDir: join(root, "traces") }),
            modelTraceOwner: (owner: PanelProcessOwner) => ({
              appId: owner.appId,
              revision: owner.revision,
              workspacePath: scope.projectPath,
            }),
          }
        : {}),
      confirmExecution: options.confirmExecution ?? (async () => true),
      isOwnerAuthorized: (owner) => authorized && owners.has(owner.guestId),
      resolvePackageEntry: async () => ({ path: entryPath, sha256: hash(source) }),
    });
    const resources = new PanelResourceService({
      rootDirectory: join(root, "assets"),
      isScopeAuthorized: () => authorized,
    });
    cleanups.push(async () => {
      processes.close();
      await resources.shutdown();
    });
    const bookmarks = new PanelAppDirectoryBookmarks(join(root, "bookmarks.json"));
    const cookieState = {
      allowed: true,
      credentials: [
        {
          id: "fixture-cookie",
          type: "cookie",
          label: "Fixture account",
          meta: { domain: "example.com" },
          secret: JSON.stringify([
            { domain: ".example.com", name: "session", value: "fixture-secret" },
          ]),
        },
      ] as Credential[],
    };
    const cookies = new PanelTaskCookieService({
      rootDirectory: join(root, "private-cookies"),
      revisionKey: randomBytes(32),
      authorize: async () => {
        if (!cookieState.allowed) throw new Error("Cookie permission revoked");
      },
      credentials: async () => cookieState.credentials,
    });
    let nextOwner = 1;
    const executor = createPanelToolExecutor({
      processes,
      resources,
      sealedRoot: join(root, "sealed"),
      ...(options.cookies ? { cookies } : {}),
      owner: (_job, send) => {
        const owner: PanelProcessOwner = {
          guestId: nextOwner++,
          ...scope,
          appTitle: "Fixture",
          send: (event, payload) => {
            events.push({ event, payload });
            const dropped =
              typeof dropEvents === "function" ? dropEvents(event, payload) : dropEvents;
            if (!dropped) send(event, payload);
          },
        };
        owners.set(owner.guestId, owner);
        return owner;
      },
      releaseOwner: (owner) => {
        owners.delete(owner.guestId);
      },
      appDataDirectory: async () => appData,
      resolveDirectoryBookmark: async (scope, id) =>
        bookmarks.restore(scope.appId, scope.projectPath, id),
      authorize: async () => {
        if (!authorized) throw new Error("revoked");
      },
      authorizeConnections: async () => {
        throw new Error("No test connections");
      },
      authorizeDirectRead: async () => {
        if (!options.directRead) throw new Error("Tool requires direct read permission");
      },
    });
    const controller = new AbortController();
    cleanups.push(async () => {
      controller.abort();
    });
    const progress: unknown[] = [];
    const context = {
      workDir,
      signal: controller.signal,
      reportProgress: async (value: unknown) => {
        progress.push(value);
      },
    };
    const job = {
      id: "fixture-job",
      scope,
      entry: { name: "fixture", sha256: hash(source) },
      input: { request: { text: "你好" } } as unknown,
    };
    return {
      root,
      bookmarks,
      workDir,
      appData,
      processes,
      resources,
      owners,
      events,
      executor,
      controller,
      context,
      job,
      progress,
      cookies,
      cookieState,
      revoke() {
        authorized = false;
      },
      revokeDirectRead() {
        options.directRead = false;
      },
    };
  }

  async function cookieInput(f: Awaited<ReturnType<typeof fixture>>) {
    const account = (await f.cookies.list(scope, "https://example.com/watch")).accounts[0];
    return {
      request: { text: "safe-request" },
      cookieArgument: {
        credentialId: account.id,
        revision: account.revision,
        url: "https://example.com/watch",
        argumentName: "--cookies-file",
      },
    };
  }

  test("real reviewed process receives a private Cookie file without putting secrets in task JSON", async () => {
    const f = await fixture(
      `import {readFile,stat} from "node:fs/promises";
${readRequest}
const file=process.argv[process.argv.indexOf("--cookies-file")+1];
const content=await readFile(file,"utf8");
console.log(JSON.stringify({type:"result",result:{read:content.includes("fixture-secret"),mode:(await stat(file)).mode&0o777,inputSafe:!JSON.stringify(request).includes("fixture-secret")}}));`,
      false,
      true,
    );
    f.job.input = await f.executor.prepareInput(
      scope,
      await cookieInput(f),
      f.workDir,
      f.controller.signal,
    );
    expect(JSON.stringify(f.job.input)).not.toContain("fixture-secret");
    expect(JSON.stringify(f.job.input)).not.toContain(f.root);
    expect(await f.executor.execute(f.job, f.context)).toEqual({
      read: true,
      mode: 0o600,
      inputSafe: true,
    });
    expect(await readdir(join(f.root, "private-cookies"))).toEqual([]);
    expect(f.owners.size).toBe(0);
  });

  test("a fast Cookie child with trace FD completes a durable task after its progress receipt", async () => {
    const f = await fixture(
      `import {readFile} from "node:fs/promises";
${readRequest}
const file=process.argv[process.argv.indexOf("--cookies-file")+1];
if(!(await readFile(file,"utf8")).includes("fixture-secret"))process.exit(3);
console.log(JSON.stringify({type:"progress",progress:{message:"cookie-read",fraction:0.5}}));
setTimeout(()=>console.log(JSON.stringify({type:"result",result:{ok:true,value:request.text}})),0);`,
      false,
      { cookies: true, modelTraces: true },
    );
    let finished!: (job: ToolJob) => void;
    const terminal = new Promise<ToolJob>((resolve) => {
      finished = resolve;
    });
    const jobs = new PanelToolJobService({
      rootDir: join(f.root, "jobs"),
      ...f.executor,
      isAuthorized: async () => true,
      onEvent: (job) => {
        if (["succeeded", "failed", "cancelled", "interrupted"].includes(job.status)) finished(job);
      },
    });
    cleanups.push(() => jobs.shutdown());
    const input = await cookieInput(f);
    const admitted = await jobs.start(scope, {
      entry: f.job.entry,
      input,
      recovery: "retry",
      requestKey: "fast-cookie-result",
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([
      terminal,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Cookie terminal receipt not delivered")), 5000);
      }),
    ]).finally(() => clearTimeout(timer));
    expect(done.status, JSON.stringify(done.error)).toBe("succeeded");
    expect(done.result).toEqual({ ok: true, value: "safe-request" });
    expect(done.progress).toEqual({ message: "cookie-read", fraction: 1 });
    expect(done.requestKey).toBe("fast-cookie-result");
    const { readOnly, ...receipt } = await jobs.get(scope, admitted.id);
    expect(readOnly).toBe(false);
    expect(await jobs.find(scope, "fast-cookie-result")).toEqual(receipt);
    expect(JSON.stringify(done)).not.toContain("fixture-secret");
    expect(await readdir(join(f.root, "private-cookies"))).toEqual([]);
    expect(f.owners.size).toBe(0);
  });

  test("Cookie support is opt-in and cannot share a directory or connection argument", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"result",result:{}}));`,
    );
    const input = await cookieInput(f);
    await expect(
      f.executor.prepareInput(scope, input, f.workDir, f.controller.signal),
    ).rejects.toThrow("does not support");
    for (const extra of [
      { directoryArguments: [{ directory: "job", argumentName: "--cookies-file" }] },
      { connectionIds: ["example"], connectionArgument: "--cookies-file" },
    ])
      await expect(
        f.executor.prepareInput(scope, { ...input, ...extra }, f.workDir, f.controller.signal),
      ).rejects.toThrow("Invalid Cookie argument");
    await expect(
      f.executor.prepareInput(
        scope,
        { ...input, cookieArgument: { ...input.cookieArgument, path: "/secret" } },
        f.workDir,
        f.controller.signal,
      ),
    ).rejects.toThrow("Invalid task Cookie selection");
  });

  test("replacing a selected login while queued prevents native execution", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"result",result:{}}));`,
      false,
      true,
    );
    f.job.input = await f.executor.prepareInput(
      scope,
      await cookieInput(f),
      f.workDir,
      f.controller.signal,
    );
    f.cookieState.credentials[0].secret = JSON.stringify([
      { domain: ".example.com", name: "session", value: "new-account" },
    ]);
    await expect(f.executor.execute(f.job, f.context)).rejects.toThrow("changed or is unavailable");
    expect(f.events).toEqual([]);
    expect(f.owners.size).toBe(0);
  });

  for (const action of ["cancel", "revoke"] as const) {
    test(`Cookie file is removed after real native ${action} has stopped the process`, async () => {
      const f = await fixture(
        `import {readFile} from "node:fs/promises";
${readRequest}
const file=process.argv[process.argv.indexOf("--cookies-file")+1];
await readFile(file,"utf8");
console.log(JSON.stringify({type:"progress",progress:{fraction:0.25}}));
setInterval(()=>{},1000);`,
        false,
        true,
      );
      f.job.input = await f.executor.prepareInput(
        scope,
        await cookieInput(f),
        f.workDir,
        f.controller.signal,
      );
      const done = f.executor.execute(f.job, f.context).then(
        () => undefined,
        (error) => error as Error,
      );
      await eventually(() => f.progress.length > 0);
      expect(await readdir(join(f.root, "private-cookies"))).toHaveLength(1);
      if (action === "cancel") f.controller.abort();
      else f.cookieState.allowed = false;
      expect(await done).toBeInstanceOf(Error);
      expect(await readdir(join(f.root, "private-cookies"))).toEqual([]);
      expect(f.owners.size).toBe(0);
    });
  }

  test("native failure cleans up the Cookie file and an explicit later run creates a new lease", async () => {
    const f = await fixture(`${readRequest}process.exit(2);`, false, true);
    f.job.input = await f.executor.prepareInput(
      scope,
      await cookieInput(f),
      f.workDir,
      f.controller.signal,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(f.executor.execute(f.job, f.context)).rejects.toThrow("completed result");
      expect(await readdir(join(f.root, "private-cookies"))).toEqual([]);
      expect(f.owners.size).toBe(0);
    }
  });

  test("real Node receives sealed directories and frozen resources, then captures a verified artifact", async () => {
    const source = `import {readFile,writeFile} from "node:fs/promises";import {createHash} from "node:crypto";import {join} from "node:path";
let text="";process.stdin.setEncoding("utf8");for await(const chunk of process.stdin)text+=chunk;
let request;try{request=JSON.parse(text)}finally{console.error("fixture-input:"+Buffer.byteLength(text)+":"+(typeof request?.jobId==="string"&&typeof request?.scopeKey==="string"));}
const args=process.argv.slice(2), jobDir=args[args.indexOf("--job-dir")+1], dataDir=args[args.indexOf("--data-dir")+1];
const content=await readFile(join(jobDir,"source.txt"),"utf8");
const output=Buffer.from(content+request.text);await writeFile(join(jobDir,"result.txt"),output);await writeFile(join(dataDir,"marker"),"ran");
console.log(JSON.stringify({type:"progress",progress:{fraction:0.5,message:"处理中"}}));
const sha256=createHash("sha256").update(output).digest("hex");console.log(JSON.stringify({type:"result",result:{jobId:request.jobId,artifacts:[{assetId:"asset-"+sha256,sha256,bytes:output.length,file:"result.txt",mimeType:"text/plain"}]}}));`;
    const f = await fixture(source);
    const inputFile = join(f.root, "source.txt");
    await writeFile(inputFile, "原文");
    const asset = await f.resources.library.importFile(scope, inputFile);
    f.job.input = await f.executor.prepareInput(
      scope,
      {
        request: { text: "你好" },
        resources: [{ assetId: asset.id, path: "source.txt" }],
        directoryArguments: [
          { argumentName: "--job-dir", directory: "job" },
          { argumentName: "--data-dir", directory: "app-data", path: "runtime" },
        ],
      },
      f.workDir,
      f.controller.signal,
    );
    await writeFile(inputFile, "原文件已改变");
    const result = (await f.executor.execute(f.job, f.context).catch((error) => {
      // Linux Bun descriptor failures must remain failures. Capture only bounded,
      // content-free evidence to distinguish early EOF, a child failure and lost output.
      console.error(
        "Sealed native tool lifecycle:",
        JSON.stringify(
          f.events.slice(-64).map(({ event, payload }) => {
            const text = typeof payload.text === "string" ? payload.text : "";
            const input =
              payload.stream === "stderr" ? text.match(/fixture-input:(\d+):(true|false)/) : null;
            return {
              event,
              sequence: payload.sequence,
              ...(event === "process.exit"
                ? { code: payload.code, signal: payload.signal }
                : { stream: payload.stream, bytes: Buffer.byteLength(text) }),
              ...(input && {
                receivedBytes: Number(input[1]),
                requestComplete: input[2] === "true",
              }),
            };
          }),
        ),
      );
      throw error;
    })) as any;
    expect(result.jobId).toBe("fixture-job");
    expect(result.artifacts[0].asset).toMatchObject({
      id: `asset-${hash("原文你好")}`,
      bytes: Buffer.byteLength("原文你好"),
    });
    expect(
      await readFile(
        await f.resources.library.resolvePath(scope, result.artifacts[0].asset.id),
        "utf8",
      ),
    ).toBe("原文你好");
    expect(await readFile(join(f.appData, "runtime", "marker"), "utf8")).toBe("ran");
    expect(f.owners.size).toBe(0);
    expect(f.progress).toContainEqual({ fraction: 0.5, message: "处理中" });
  });

  test("recovers all dropped transport events from bounded process receipts", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"progress",progress:{fraction:0.5}}));console.log(JSON.stringify({type:"result",result:{received:request.text}}));`,
      true,
    );
    expect(await f.executor.execute(f.job, f.context)).toEqual({ received: "你好" });
    expect(f.progress).toContainEqual({ fraction: 0.5 });
    expect(f.owners.size).toBe(0);
  });

  test("a delivered terminal event cannot bypass a missing final stdout receipt", async () => {
    let dropFinalOutput = false;
    const delivered: Array<{ event: string; sequence: number }> = [];
    const f = await fixture(
      `import {watch,existsSync} from "node:fs";import {join} from "node:path";
${readRequest}
const release=join(process.cwd(),"release-result");
const released=new Promise(resolve=>{const watcher=watch(process.cwd(),()=>{if(existsSync(release)){watcher.close();resolve();}});if(existsSync(release)){watcher.close();resolve();}});
console.log(JSON.stringify({type:"progress",progress:{stage:"awaiting-host"}}));
await released;console.log(JSON.stringify({type:"result",result:{received:request.text}}));`,
      (event, payload) => {
        if (dropFinalOutput && event === "process.output" && payload.stream === "stdout")
          return true;
        delivered.push({ event, sequence: Number(payload.sequence) });
        return false;
      },
    );
    const result = await f.executor.execute(f.job, {
      ...f.context,
      reportProgress: async (progress) => {
        expect(progress).toEqual({ stage: "awaiting-host" });
        dropFinalOutput = true;
        // An actual filesystem barrier: the native child cannot emit its result
        // until the Host is ready to drop that push, with no timing or retry loop.
        await writeFile(join(f.workDir, "release-result"), "release", { flag: "wx" });
      },
    });
    expect(result).toEqual({ received: "你好" });
    const exit = delivered.find((item) => item.event === "process.exit")!;
    expect(exit).toBeDefined();
    const finalOutput = f.events.find(
      ({ event, payload }) =>
        event === "process.output" &&
        payload.stream === "stdout" &&
        String(payload.text).includes('"type":"result"'),
    )!;
    expect(finalOutput).toBeDefined();
    expect(Number(finalOutput.payload.sequence)).toBeLessThan(exit.sequence);
    expect(delivered.some((item) => item.sequence === finalOutput.payload.sequence)).toBe(false);
    expect(f.owners.size).toBe(0);
  });

  test("external references materialize only into the job and keep original paths out of tool input", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"result",result:{ok:true}}));`,
    );
    const original = join(f.root, "original.wav");
    await writeFile(original, "original reference content");
    const reference = await f.resources.references.createFromSelectedPath(scope, original);
    const input = await f.executor.prepareInput(
      scope,
      {
        request: { file: "input.wav" },
        resources: [{ assetId: reference.id, path: "input.wav" }],
      },
      f.workDir,
      f.controller.signal,
    );
    expect(await readFile(join(f.workDir, "input.wav"), "utf8")).toBe("original reference content");
    expect(await f.resources.library.list(scope)).toEqual([]);
    expect(JSON.stringify(input)).not.toContain(original);
    await writeFile(original, "changed");
    await expect(
      f.executor.prepareInput(
        scope,
        {
          request: {},
          resources: [{ assetId: reference.id, path: "changed.wav" }],
        },
        f.workDir,
        f.controller.signal,
      ),
    ).rejects.toThrow();
    await expect(
      f.executor.prepareInput(
        scope,
        {
          request: {},
          resources: [{ assetId: original, path: "raw.wav" }],
        },
        f.workDir,
        f.controller.signal,
      ),
    ).rejects.toThrow("Invalid tool resource");
  });

  // Reviewed tools read the Host's sealed manifest; the Guest only names keys.
  const readOriginals =
    'const args=process.argv.slice(2);const originals=JSON.parse(await readFile(args[args.indexOf("--originals")+1],"utf8")).originals;';
  const reportInput = `import{readFile,readdir}from"node:fs/promises";${readRequest}${readOriginals}console.log(JSON.stringify({type:"result",result:{content:await readFile(originals["input.wav"].path,"utf8"),bytes:originals["input.wav"].bytes,job:await readdir(".")}}));`;
  const directInput = (assetId: string) => ({
    request: {},
    resources: [{ assetId, path: "input.wav", access: "read" }],
    originalsArgument: "--originals",
  });
  async function originalReference(f: Awaited<ReturnType<typeof fixture>>, content: string) {
    const original = join(f.root, "original.wav");
    await writeFile(original, content);
    return {
      original,
      reference: await f.resources.references.createFromSelectedPath(scope, original),
    };
  }

  test("direct read hands the verified original to the tool without copying it", async () => {
    const f = await fixture(reportInput, false, { directRead: true });
    const { original, reference } = await originalReference(f, "original reference content");
    f.job.input = await f.executor.prepareInput(
      scope,
      directInput(reference.id),
      f.workDir,
      f.controller.signal,
    );
    expect(await readdir(f.workDir)).toEqual([]);
    expect(JSON.stringify(f.job.input)).not.toContain(original);
    expect(await f.executor.execute(f.job, f.context)).toEqual({
      content: "original reference content",
      bytes: Buffer.byteLength("original reference content"),
      job: [],
    });
    expect(f.owners.size).toBe(0);
    // The sealed manifest is removed with the run.
    await eventually(async () => (await readdir(join(f.root, "sealed"))).length === 0);
    // A retry re-verifies and hands the same original again.
    expect(await f.executor.execute(f.job, f.context)).toMatchObject({
      content: "original reference content",
    });
  });

  test("originals, Cookie credentials and saved output directories coexist without exposing paths", async () => {
    const f = await fixture(
      `import{readFile,writeFile}from"node:fs/promises";import{join}from"node:path";${readRequest}${readOriginals}
const cookies=await readFile(args[args.indexOf("--cookies-file")+1],"utf8");
const content=await readFile(originals["input.wav"].path,"utf8");
await writeFile(join(args[args.indexOf("--output-dir")+1],"result.txt"),content);
console.log(JSON.stringify({type:"result",result:{cookieRead:cookies.includes("fixture-secret"),content}}));`,
      false,
      { directRead: true, cookies: true },
    );
    const { reference } = await originalReference(f, "original content");
    const destination = join(f.root, "output");
    await mkdir(destination);
    const bookmark = f.bookmarks.remember(scope.appId, scope.projectPath, destination);
    const input = {
      ...directInput(reference.id),
      ...(await cookieInput(f)),
      directoryArguments: [{ argumentName: "--output-dir", directory: "bookmark", bookmark }],
    };
    await expect(
      f.executor.prepareInput(
        scope,
        {
          ...input,
          cookieArgument: { ...input.cookieArgument, argumentName: "--originals" },
        },
        f.workDir,
        f.controller.signal,
      ),
    ).rejects.toThrow("Invalid Cookie argument");
    f.job.input = await f.executor.prepareInput(scope, input, f.workDir, f.controller.signal);
    expect(JSON.stringify(f.job.input)).not.toContain(f.root);
    expect(JSON.stringify(f.job.input)).not.toContain("fixture-secret");
    expect(await f.executor.execute(f.job, f.context)).toEqual({
      cookieRead: true,
      content: "original content",
    });
    expect(await readFile(join(destination, "result.txt"), "utf8")).toBe("original content");
    expect(await readdir(f.workDir)).toEqual([]);
    expect(await readdir(join(f.root, "private-cookies"))).toEqual([]);
    await eventually(async () => (await readdir(join(f.root, "sealed"))).length === 0);
  });

  test("a legal __proto__ resource key survives the sealed originals manifest", async () => {
    const f = await fixture(
      `import{readFile}from"node:fs/promises";${readRequest}${readOriginals}console.log(JSON.stringify({type:"result",result:{keys:Object.keys(originals),own:Object.hasOwn(originals,"__proto__"),content:await readFile(originals["__proto__"].path,"utf8")}}));`,
      false,
      { directRead: true },
    );
    const { original, reference } = await originalReference(f, "prototype-named content");
    f.job.input = await f.executor.prepareInput(
      scope,
      {
        ...directInput(reference.id),
        resources: [{ assetId: reference.id, path: "__proto__", access: "read" }],
      },
      f.workDir,
      f.controller.signal,
    );
    expect(JSON.stringify(f.job.input)).not.toContain(original);
    expect(await f.executor.execute(f.job, f.context)).toEqual({
      keys: ["__proto__"],
      own: true,
      content: "prototype-named content",
    });
    expect(await readdir(f.workDir)).toEqual([]);
    expect(await readdir(join(f.root, "sealed"))).toEqual([]);
  });

  test("forgetting a reference stops its running native reader and clears the sealed manifest", async () => {
    const f = await fixture(
      `import{readFile,writeFile}from"node:fs/promises";${readRequest}${readOriginals}await readFile(originals["input.wav"].path,"utf8");process.on("SIGTERM",()=>{void writeFile("stopped","yes").then(()=>process.exit(0))});console.log(JSON.stringify({type:"progress",progress:{stage:"reading-original"}}));setInterval(()=>{},1000);`,
      false,
      { directRead: true },
    );
    const { original, reference } = await originalReference(f, "still on disk");
    f.job.input = await f.executor.prepareInput(
      scope,
      directInput(reference.id),
      f.workDir,
      f.controller.signal,
    );
    const done = f.executor.execute(f.job, f.context).then(
      () => undefined,
      (error: unknown) => error,
    );
    await eventually(() => f.progress.length > 0);
    expect(await readdir(join(f.root, "sealed"))).toHaveLength(1);
    await f.resources.references.forget(scope, reference.id);
    expect(await readFile(original, "utf8")).toBe("still on disk");
    expect(await done).toBeInstanceOf(Error);
    expect(f.events.some((event) => event.event === "process.exit")).toBe(true);
    // POSIX cancellation gives the reviewed process a chance to finish its cleanup.
    if (process.platform !== "win32")
      expect(await readFile(join(f.workDir, "stopped"), "utf8")).toBe("yes");
    expect(f.owners.size).toBe(0);
    expect(await readdir(join(f.root, "sealed"))).toEqual([]);
  });

  for (const change of ["forget", "relink"] as const) {
    test(`a reference ${change} while process approval is pending prevents any native launch`, async () => {
      let approvalRequested = false;
      let approve!: (allowed: boolean) => void;
      const approval = new Promise<boolean>((resolve) => {
        approve = resolve;
      });
      const f = await fixture(
        `import{writeFile}from"node:fs/promises";await writeFile("spawned","yes");${readRequest}console.log(JSON.stringify({type:"result",result:{unexpected:true}}));`,
        false,
        {
          directRead: true,
          confirmExecution: () => {
            approvalRequested = true;
            return approval;
          },
        },
      );
      const { original, reference } = await originalReference(f, "selected original");
      f.job.input = await f.executor.prepareInput(
        scope,
        directInput(reference.id),
        f.workDir,
        f.controller.signal,
      );
      const done = f.executor.execute(f.job, f.context).then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await eventually(() => approvalRequested);
        expect(f.events).toEqual([]);
        expect(await readdir(join(f.root, "sealed"))).toHaveLength(1);
        if (change === "forget") {
          await f.resources.references.forget(scope, reference.id);
        } else {
          const relocated = join(f.root, "relocated.wav");
          await rename(original, relocated);
          await f.resources.references.relinkFromSelectedPath(scope, reference.id, relocated);
          expect(await f.resources.references.get(scope, reference.id)).toMatchObject({
            state: "available",
          });
          expect(await f.resources.references.location(scope, reference.id)).toBe(relocated);
        }
      } finally {
        approve(true);
      }
      expect(await done).toBeInstanceOf(Error);
      expect(f.events).toEqual([]);
      expect(await readdir(f.workDir)).toEqual([]);
      expect(f.owners.size).toBe(0);
      expect(await readdir(join(f.root, "sealed"))).toEqual([]);
    });
  }

  test("revoking direct-read permission stops an already running tool and clears its manifest", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"progress",progress:{fraction:0.1}}));setInterval(()=>{},1000);`,
      false,
      { directRead: true },
    );
    const { reference } = await originalReference(f, "content");
    f.job.input = await f.executor.prepareInput(
      scope,
      directInput(reference.id),
      f.workDir,
      f.controller.signal,
    );
    const running = f.executor.execute(f.job, f.context);
    const outcome = running.then(
      () => {
        throw new Error("Revoked tool unexpectedly completed");
      },
      (error: unknown) => error,
    );
    await eventually(() => f.progress.length > 0);
    f.revokeDirectRead();
    expect(await outcome).toMatchObject({ code: "APP_REVOKED", retryable: false });
    expect(f.owners.size).toBe(0);
    await eventually(async () => (await readdir(join(f.root, "sealed"))).length === 0);
    await expect(f.executor.execute(f.job, f.context)).rejects.toThrow("direct read permission");
  });

  test("a tool stopped by the process input check still reports the revocation", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"progress",progress:{fraction:0.1}}));setInterval(()=>{},1000);`,
      false,
      { directRead: true },
    );
    const { reference } = await originalReference(f, "content");
    f.job.input = await f.executor.prepareInput(
      scope,
      directInput(reference.id),
      f.workDir,
      f.controller.signal,
    );
    const outcome = f.executor.execute(f.job, f.context).catch((error: unknown) => error);
    await eventually(() => f.progress.length > 0);
    f.revokeDirectRead();
    // The process service ends it before the executor's own timer looks again.
    f.processes.cancel([...f.owners.values()][0]!, {
      processId: f.events[0]!.payload.processId,
    });
    expect(await outcome).toMatchObject({ code: "APP_REVOKED", retryable: false });
  });

  test("a tool gets its request only after its process is on record", async () => {
    const f = await fixture(
      `${readRequest}await import("node:fs/promises").then((fs)=>fs.writeFile("got-request","yes"));console.log(JSON.stringify({type:"result",result:{}}));`,
    );
    const marks: Array<{ pid: number }> = [];
    let requested: unknown = "not checked";
    const recordProcess = async (mark: { pid: number }) => {
      marks.push(mark);
      await new Promise((resolve) => setTimeout(resolve, 300));
      requested = await stat(join(f.workDir, "got-request")).catch(() => "none");
    };
    expect(await f.executor.execute(f.job, { ...f.context, recordProcess })).toEqual({});
    expect(marks).toHaveLength(1);
    expect(requested).toBe("none");
    await stat(join(f.workDir, "got-request"));

    await rm(join(f.workDir, "got-request"));
    const refused = f.executor.execute(f.job, {
      ...f.context,
      recordProcess: async (mark) => {
        marks.push(mark);
        throw new Error("record refused");
      },
    });
    await expect(refused).rejects.toThrow("record refused");
    expect(() => process.kill(marks[1]!.pid, 0)).toThrow();
    await expect(stat(join(f.workDir, "got-request"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a Panel cannot steer a tool's writes onto an original", async () => {
    // The tool writes its output to the name the Panel used for the input.
    const f = await fixture(
      `import{writeFile}from"node:fs/promises";${readRequest}await writeFile("input.wav","tool output");console.log(JSON.stringify({type:"result",result:{ok:true}}));`,
      false,
      { directRead: true },
    );
    const { original, reference } = await originalReference(f, "original");
    f.job.input = directInput(reference.id);
    expect(await f.executor.execute(f.job, f.context)).toEqual({ ok: true });
    expect(await readFile(original, "utf8")).toBe("original");
    expect(await readFile(join(f.workDir, "input.wav"), "utf8")).toBe("tool output");
  });

  test("direct read needs its permission, a manifest argument and an external reference", async () => {
    const denied = await fixture(reportInput);
    const { reference } = await originalReference(denied, "content");
    await expect(
      denied.executor.prepareInput(
        scope,
        directInput(reference.id),
        denied.workDir,
        denied.controller.signal,
      ),
    ).rejects.toThrow("direct read permission");
    // Denied at launch too, e.g. for a job admitted before the grant was dropped.
    denied.job.input = directInput(reference.id);
    await expect(denied.executor.execute(denied.job, denied.context)).rejects.toThrow(
      "direct read permission",
    );
    const f = await fixture(reportInput, false, { directRead: true });
    const file = join(f.root, "library.wav");
    await writeFile(file, "library content");
    const asset = await f.resources.library.importFile(scope, file);
    const { reference: external } = await originalReference(f, "content");
    for (const input of [
      directInput(asset.id),
      { ...directInput(external.id), originalsArgument: undefined },
      { ...directInput(external.id), originalsArgument: "originals" },
      { request: {}, originalsArgument: "--originals" },
      {
        ...directInput(external.id),
        directoryArguments: [{ argumentName: "--originals", directory: "job" }],
      },
      {
        ...directInput(external.id),
        resources: [{ assetId: external.id, path: "input.wav", access: "write" }],
      },
    ])
      await expect(
        f.executor.prepareInput(scope, input, f.workDir, f.controller.signal),
      ).rejects.toThrow(/Invalid tool|argument/);
  });

  test("direct read refuses an original that changed or went missing before launch", async () => {
    const f = await fixture(reportInput, false, { directRead: true });
    const { original, reference } = await originalReference(f, "original");
    f.job.input = await f.executor.prepareInput(
      scope,
      directInput(reference.id),
      f.workDir,
      f.controller.signal,
    );
    await writeFile(original, "edited before launch");
    await expect(f.executor.execute(f.job, f.context)).rejects.toMatchObject({
      code: "INPUT_CHANGED",
      retryable: false,
    });
    const gone = await fixture(reportInput, false, { directRead: true });
    const second = await originalReference(gone, "original");
    gone.job.input = directInput(second.reference.id);
    await rm(second.original);
    // Reconnecting the drive can make a retry succeed.
    await expect(gone.executor.execute(gone.job, gone.context)).rejects.toMatchObject({
      code: "INPUT_MISSING",
      retryable: true,
    });
  });

  test("direct read reports a tool that modified its original", async () => {
    const f = await fixture(
      `import{appendFile,readFile}from"node:fs/promises";${readRequest}${readOriginals}await appendFile(originals["input.wav"].path,"!");console.log(JSON.stringify({type:"result",result:{ok:true}}));`,
      false,
      { directRead: true },
    );
    const { reference } = await originalReference(f, "original");
    f.job.input = directInput(reference.id);
    await expect(f.executor.execute(f.job, f.context)).rejects.toMatchObject({
      code: "INPUT_CHANGED",
      retryable: false,
    });
  });

  test("saved directory grants reach native argv without persisting paths and reject scope changes", async () => {
    const f = await fixture(
      `import {writeFile} from "node:fs/promises";import {join} from "node:path";${readRequest}const output=process.argv[process.argv.indexOf("--output-dir")+1];await writeFile(join(output,"result.txt"),request.text);console.log(JSON.stringify({type:"result",result:{ok:true}}));`,
    );
    const destination = join(f.root, "picked");
    await mkdir(destination);
    const bookmark = f.bookmarks.remember(scope.appId, scope.projectPath, destination);
    const raw = {
      request: { text: "authorized output" },
      directoryArguments: [{ argumentName: "--output-dir", directory: "bookmark", bookmark }],
    };
    const input = await f.executor.prepareInput(scope, raw, f.workDir, f.controller.signal);
    expect(JSON.stringify(input)).not.toContain(destination);
    f.job.input = input;
    expect(await f.executor.execute(f.job, f.context)).toEqual({ ok: true });
    expect(await readFile(join(destination, "result.txt"), "utf8")).toBe("authorized output");
    await expect(
      f.executor.prepareInput(
        { ...scope, projectPath: "/other-project" },
        raw,
        f.workDir,
        f.controller.signal,
      ),
    ).rejects.toThrow(/unavailable/);
    await expect(
      f.executor.prepareInput(
        scope,
        {
          ...raw,
          directoryArguments: [
            { argumentName: "--output-dir", directory: "bookmark", bookmark: destination },
          ],
        },
        f.workDir,
        f.controller.signal,
      ),
    ).rejects.toThrow(/bookmark/);
  });

  test("queued tasks cannot inherit a replacement directory through an old bookmark", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"result",result:{ok:true}}));`,
    );
    const chosen = join(f.root, "picked");
    await mkdir(chosen);
    const bookmark = f.bookmarks.remember(scope.appId, scope.projectPath, chosen);
    f.job.input = await f.executor.prepareInput(
      scope,
      {
        request: {},
        directoryArguments: [{ argumentName: "--output-dir", directory: "bookmark", bookmark }],
      },
      f.workDir,
      f.controller.signal,
    );
    await import("node:fs/promises").then((fs) => fs.rename(chosen, join(f.root, "old-picked")));
    await mkdir(chosen);
    await expect(f.executor.execute(f.job, f.context)).rejects.toThrow(/changed/);
    expect(f.events).toEqual([]);
    expect(f.owners.size).toBe(0);
  });

  test("cancellation waits for native cleanup, including when exit events are dropped", async () => {
    const f = await fixture(
      `import{writeFile}from"node:fs/promises";${readRequest}process.on("SIGTERM",()=>setTimeout(async()=>{await writeFile("cleaned","yes");process.exit(0)},150));console.log(JSON.stringify({type:"progress",progress:{stage:"ready"}}));setInterval(()=>{},1000);`,
      true,
    );
    let settled = false;
    const pending = f.executor.execute(f.job, f.context).then(
      () => {
        settled = true;
      },
      (error) => {
        settled = true;
        throw error;
      },
    );
    await eventually(() =>
      f.events.some((event) => String(event.payload.text).includes('"ready"')),
    );
    f.controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    await expect(pending).rejects.toThrow();
    expect(await readFile(join(f.workDir, "cleaned"), "utf8")).toBe("yes");
    expect(f.owners.size).toBe(0);
  });

  test("authorization loss terminates the child and releases its owner", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"progress",progress:{stage:"ready"}}));setInterval(()=>{},1000);`,
    );
    const pending = f.executor.execute(f.job, f.context);
    await eventually(() =>
      f.events.some((event) => String(event.payload.text).includes('"ready"')),
    );
    f.revoke();
    await expect(pending).rejects.toThrow(/authorized|revoked/);
    expect(f.owners.size).toBe(0);
  });

  test("preserves non-retryable protocol errors and rejects incorrect artifact hashes", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"error",code:"PAYMENT_REQUIRED",message:"额度不足",retryable:false}));`,
    );
    try {
      await f.executor.execute(f.job, f.context);
      throw new Error("expected protocol failure");
    } catch (error) {
      expect(error).toMatchObject({
        message: "额度不足",
        code: "PAYMENT_REQUIRED",
        retryable: false,
      });
    }
    const other = await fixture(
      `import{writeFile}from"node:fs/promises";${readRequest}await writeFile("output.txt","actual");const sha256="a".repeat(64);console.log(JSON.stringify({type:"result",result:{artifacts:[{file:"output.txt",assetId:"asset-"+sha256,sha256,bytes:6}]}}));`,
    );
    await expect(other.executor.execute(other.job, other.context)).rejects.toThrow();
    expect(await other.resources.library.list(scope)).toEqual([]);
  });

  test("flushes a final progress line without newline before returning the result", async () => {
    const f = await fixture(
      `${readRequest}console.log(JSON.stringify({type:"result",result:{ok:true}}));process.stdout.write(JSON.stringify({type:"progress",progress:{fraction:1}}));`,
    );
    let lastProgressFinished = false;
    expect(
      await f.executor.execute(f.job, {
        ...f.context,
        reportProgress: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          lastProgressFinished = true;
        },
      }),
    ).toEqual({ ok: true });
    expect(lastProgressFinished).toBe(true);
  });
});
