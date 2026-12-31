import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

/** Real processes: one that is killed, and several that all want its commands. */
let home: string;
const children: ChildProcess[] = [];
let groups: number[] = [];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "bg-takeover-")));
});
afterEach(async () => {
  for (const child of children.splice(0)) await stopped(child, () => child.kill("SIGKILL"));
  for (const group of groups) if (alive(group)) process.kill(-group, "SIGKILL");
  groups = [];
  rmSync(home, { recursive: true, force: true });
});

async function stopped(child: ChildProcess, stop: () => void): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  stop();
  await once(child, "exit");
}

function alive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

/** Runs `script` with a `manager` of its own; `next` reads one printed value. */
function start(script: string) {
  const file = join(home, `process-${children.length}.ts`);
  writeFileSync(
    file,
    `import { existsSync } from "node:fs";
     import { BackgroundShellManager } from ${JSON.stringify(new URL("./background-shell.ts", import.meta.url).href)};
     const manager = new BackgroundShellManager();
     const print = (value: unknown) => console.log(JSON.stringify(value));
     ${script}`,
  );
  const child = spawn(process.execPath, [file], {
    cwd: home,
    env: { ...process.env, HOME: home, CODE_SHELL_HOME: join(home, ".code-shell") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value as string);
  return { child, next };
}

test("of several processes that start together, one takes over each left command", async () => {
  const owner = start(`
    for (let i = 0; i < 8; i++)
      manager.spawnBackground({ command: "sleep 600", cwd: process.cwd(), sessionId: "s-left" });
    print(manager.list().map(({ shellId, pgid }) => ({ shellId, pgid })));
    setInterval(() => {}, 1_000);
  `);
  const left = (await owner.next()) as { shellId: string; pgid: number }[];
  groups = left.map(({ pgid }) => pgid);
  expect(new Set(groups).size).toBe(8);
  await stopped(owner.child, () => owner.child.kill("SIGKILL"));

  const gate = join(home, "go");
  const rivals = Array.from({ length: 4 }, () =>
    start(`
      print("ready");
      while (!existsSync(${JSON.stringify(gate)}));
      print(manager.reapOrphansFromPidfiles().map(({ shellId }) => shellId));
      process.stdin.once("data", async () => {
        await manager.killAll();
        process.exit(0);
      });
    `),
  );
  for (const { next } of rivals) expect(await next()).toBe("ready");
  writeFileSync(gate, "");
  const taken = (await Promise.all(rivals.map(({ next }) => next()))) as string[][];
  expect(taken.flat().sort()).toEqual(left.map(({ shellId }) => shellId).sort());

  // Each one ends what it took over, and nothing else.
  let running = left;
  for (const [index, { child }] of rivals.entries()) {
    await stopped(child, () => child.stdin!.write("\n"));
    running = running.filter(({ shellId }) => !taken[index]!.includes(shellId));
    expect(left.filter(({ pgid }) => alive(pgid))).toEqual(running);
  }
  expect(running).toEqual([]);
}, 120_000);

test("withdrawal after a worker crash targets only the original input's orphan", async () => {
  const owner = start(`
    for (const id of ["task","user"])
      manager.spawnBackground({command:"sleep 60",cwd:process.cwd(), sessionId:"s-left",originClientMessageId:id});
    print(manager.list().map(({pgid})=>pgid));
    setInterval(()=>{},1000);
  `);
  groups = await owner.next();
  expect(groups).toHaveLength(2);
  await stopped(owner.child, () => owner.child.kill("SIGKILL"));
  const reader = start(`
    import { ScopedInputs } from ${JSON.stringify(new URL("../protocol/scoped-input.ts", import.meta.url).href)};
    import { NotificationQueue } from ${JSON.stringify(new URL("../tool-system/builtin/agent-notifications.ts", import.meta.url).href)};
    const inputs = new ScopedInputs(process.cwd(),new NotificationQueue(),undefined,new Set());
    print(await inputs.withdraw({get:()=>undefined} as never,"s-left","task"));
    setInterval(()=>{},1000);
  `);
  expect(await reader.next()).toMatchObject({ withdrawn: true, stopped: true });
  expect(groups.map(alive)).toEqual([false, true]);
}, 30000);
