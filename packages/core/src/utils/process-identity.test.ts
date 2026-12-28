import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { uptime } from "node:os";
import { Worker } from "node:worker_threads";
import {
  currentProcessMark,
  parseProcessMark,
  processGroupMembers,
  processMarkStatus,
  readProcessMark,
} from "./process-identity.js";

const children: ChildProcess[] = [];
const realPlatform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, "platform", { value, configurable: true });
// macOS and Linux report a start value; elsewhere only the time rules apply.
const hasStart = realPlatform === "darwin" || realPlatform === "linux";

afterEach(async () => {
  setPlatform(realPlatform);
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "exit");
  }
});

async function child(): Promise<ChildProcess & { pid: number }> {
  const started = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  children.push(started);
  await once(started, "spawn");
  return started as ChildProcess & { pid: number };
}

describe("process identity", () => {
  test("a mark written by this process stays alive, also from another thread", async () => {
    const mine = currentProcessMark();
    expect(mine.pid).toBe(process.pid);
    expect(Boolean(mine.start)).toBe(hasStart);
    expect(processMarkStatus(mine)).toBe("alive");
    expect({ ...(await readProcessMark()), at: 0 }).toEqual({ ...mine, at: 0 });

    const worker = new Worker(
      `import { parentPort, workerData } from "node:worker_threads";
       const { currentProcessMark, processMarkStatus } = await import(workerData.module);
       parentPort.postMessage({ mark: currentProcessMark(), status: processMarkStatus(workerData.mine) });`,
      {
        eval: true,
        workerData: {
          mine,
          module: new URL("./process-identity.ts", import.meta.url).href,
        },
      },
    );
    try {
      const [answer] = (await once(worker, "message")) as [{ mark: typeof mine; status: string }];
      expect(answer.status).toBe("alive");
      expect(processMarkStatus(answer.mark)).toBe("alive");
    } finally {
      await worker.terminate();
    }
  });

  test("a mark left by an earlier process with this pid is dead", () => {
    const mine = currentProcessMark();
    if (hasStart) {
      expect(processMarkStatus({ ...mine, start: `${mine.start}0` })).toBe("dead");
      expect(processMarkStatus({ ...mine, start: "linux:another-boot:1" })).toBe("dead");
    }
    // Without a start value the write time decides: it predates this process.
    expect(processMarkStatus({ pid: process.pid, at: Date.now() - 86_400_000 })).toBe("dead");
    expect(processMarkStatus({ pid: process.pid, at: Date.now() })).toBe("alive");
  });

  test("a child is alive until it exits, and its pid is not enough to keep it alive", async () => {
    const running = await child();
    const mark = await readProcessMark(running.pid);
    expect(mark.pid).toBe(running.pid);
    expect(processMarkStatus(mark)).toBe(hasStart ? "alive" : "unknown");
    if (hasStart) {
      // The pid is in use, but by a process that started after this mark.
      expect(processMarkStatus({ ...mark, start: `${mark.start}0` })).toBe("dead");
      expect(processMarkStatus({ pid: running.pid, at: Date.now() - 86_400_000 })).toBe("dead");
      expect(processMarkStatus({ pid: running.pid, at: Date.now() })).toBe("alive");
    }
    running.kill("SIGKILL");
    await once(running, "exit");
    expect(processMarkStatus(mark)).toBe("dead");
  });

  test.if(realPlatform !== "win32")(
    "a process that exited but was never collected by its parent is dead",
    async () => {
      const parent = spawn("/bin/sh", ["-c", "sleep 0 & echo $!; exec sleep 30"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      children.push(parent);
      const [line] = (await once(parent.stdout!, "data")) as [Buffer];
      const pid = Number(line.toString());
      const until = Date.now() + 10_000;
      while (processMarkStatus({ pid, at: Date.now() }) === "alive" && Date.now() < until)
        await Bun.sleep(20);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(processMarkStatus({ pid, at: Date.now() })).toBe("dead");
    },
  );

  test.if(hasStart)("a group's programs are listed after its first process has ended", async () => {
    const before = Date.now();
    const leader = spawn("/bin/sh", ["-c", "sleep 30 > /dev/null & echo $!"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const closed = once(leader, "close");
    const [line] = (await once(leader.stdout!, "data")) as [Buffer];
    const pid = Number(line.toString());
    await closed;
    const [member, ...others] = await processGroupMembers(leader.pid!);
    process.kill(pid, "SIGKILL");
    expect(others).toEqual([]);
    expect(member!.pid).toBe(pid);
    // Start times are rounded.
    expect(member!.startedAt!).toBeGreaterThan(before - 2_000);
    expect(member!.startedAt!).toBeLessThan(Date.now() + 2_000);

    const until = Date.now() + 10_000;
    while ((await processGroupMembers(leader.pid!)).length && Date.now() < until)
      await Bun.sleep(20);
    expect(await processGroupMembers(leader.pid!)).toEqual([]);
  });

  test("without a start value only an earlier boot proves another process dead", async () => {
    const running = await child();
    setPlatform("win32");
    expect(await readProcessMark(running.pid)).toEqual({
      pid: running.pid,
      at: expect.any(Number),
    });
    expect(processMarkStatus({ pid: running.pid, at: Date.now() })).toBe("unknown");
    const beforeBoot = Date.now() - uptime() * 1_000 - 60_000;
    expect(processMarkStatus({ pid: running.pid, at: beforeBoot })).toBe("dead");
  });

  test("a platform without start values still recognizes its own earlier marks", async () => {
    const script = `
      Object.defineProperty(process, "platform", { value: "win32" });
      const { currentProcessMark, processMarkStatus } =
        await import(${JSON.stringify(new URL("./process-identity.ts", import.meta.url).href)});
      const mine = currentProcessMark();
      console.log(JSON.stringify([
        "start" in mine,
        processMarkStatus(mine),
        processMarkStatus({ ...mine, at: mine.at - 86_400_000 }),
      ]));`;
    const run = Bun.spawn([process.execPath, "--eval", script], { stdout: "pipe" });
    expect(JSON.parse(await new Response(run.stdout).text())).toEqual([false, "alive", "dead"]);
  });

  test("stored marks are checked before use", () => {
    expect(parseProcessMark({ pid: 7, at: 5, start: "linux:b:1", nonce: "x" })).toEqual({
      pid: 7,
      at: 5,
      start: "linux:b:1",
    });
    expect(parseProcessMark({ pid: 7, nonce: "x" }, 9)).toEqual({ pid: 7, at: 9 });
    expect(parseProcessMark({ pid: 7 })).toBeUndefined();
    for (const pid of [undefined, "7", 0, -1, 1.5, Number.NaN])
      expect(parseProcessMark({ pid, at: 5 })).toBeUndefined();
    expect(parseProcessMark({ pid: 7, at: 5, start: 3 })).toBeUndefined();
    expect(parseProcessMark(null)).toBeUndefined();
    expect(processMarkStatus({ pid: 0, at: Date.now() })).toBe("unknown");
    expect(processMarkStatus({ pid: 2_147_483_647, at: Date.now() })).toBe("dead");
  });
});
