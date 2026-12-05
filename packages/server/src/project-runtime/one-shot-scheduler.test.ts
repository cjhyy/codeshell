import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectRegistryError } from "./control-error.js";
import { oneShotTasksFromEnvironment } from "./one-shot-config.js";
import { OneShotScheduler, parseOneShotSchedules } from "./one-shot-scheduler.js";
import { OneShotTasks } from "./one-shot.js";

const definition = {
  id: "daily",
  owner: "fixture-owner",
  cron: "30 9 * * *",
  timezone: "Asia/Singapore",
  prompt: "Summarize the fixture",
};
const due = Date.parse("2026-12-05T01:30:00.000Z");
const image = "sha256:" + "a".repeat(64);

test("revalidates operator schedule declarations before starting a control server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "one-shot-schedule-config-"));
  const file = join(dir, "schedules.json");
  const env = {
    CODE_SHELL_ONE_SHOT_IMAGE: image,
    CODE_SHELL_ONE_SHOT_NETWORK: "fixture-egress",
    CODE_SHELL_ONE_SHOT_OWNERS: definition.owner,
    CODE_SHELL_ONE_SHOT_BROKER: "https://fixture.invalid/lease",
    CODE_SHELL_ONE_SHOT_BROKER_SECRET_FILE: join(dir, "lease"),
    CODE_SHELL_ONE_SHOT_SCHEDULES_FILE: file,
  };
  try {
    await writeFile(file, JSON.stringify([definition]), { mode: 0o600 });
    expect(oneShotTasksFromEnvironment(env)?.schedules?.[0]).toMatchObject({
      id: "daily",
      owner: definition.owner,
      timezone: "Asia/Singapore",
      body: { prompt: definition.prompt },
    });
    expect(() => oneShotTasksFromEnvironment({ ...env, CODE_SHELL_ONE_SHOT_BROKER: "" })).toThrow(
      "A one-shot broker requires",
    );
    expect(() => parseOneShotSchedules([definition], ["other"])).toThrow(
      "Invalid one-shot schedule",
    );
    expect(() => parseOneShotSchedules([definition, definition], [definition.owner])).toThrow(
      "Duplicate one-shot schedule",
    );
    expect(() =>
      parseOneShotSchedules([{ ...definition, cron: "60 * * * *" }], [definition.owner]),
    ).toThrow("Invalid one-shot schedule time");
    await chmod(file, 0o644);
    expect(() => oneShotTasksFromEnvironment(env)).toThrow(
      "Invalid one-shot schedules configuration",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retries only the current due minute when capacity is exhausted", async () => {
  const ids: string[] = [];
  const runner = new OneShotScheduler(parseOneShotSchedules([definition], [definition.owner]), {
    start: async (owner, id, body, assertAuthority) => {
      expect(owner).toBe(definition.owner);
      expect(body).toMatchObject({ prompt: definition.prompt });
      await assertAuthority();
      ids.push(id);
      if (ids.length === 1) throw new ProjectRegistryError(429, "busy");
      return { id, state: "running", startedAt: due };
    },
  });
  await runner.tick(due - 60_000);
  expect(ids).toEqual([]);
  await Promise.all([runner.tick(due), runner.tick(due + 100)]);
  expect(ids).toHaveLength(1);
  await runner.tick(due + 10_000);
  await runner.tick(due + 20_000);
  await runner.tick(due + 2 * 86_400_000 + 60_000);
  expect(ids).toEqual([ids[0], ids[0]]);
  await runner.close();
  await runner.tick(due + 3 * 86_400_000);
  expect(ids).toHaveLength(2);
});

test("uses the existing task receipt to deduplicate across scheduler instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "one-shot-schedule-receipt-"));
  const schedules = parseOneShotSchedules([definition], [definition.owner]);
  let creates = 0;
  const config = {
    owners: [definition.owner],
    image,
    command: async ([action]: string[]) => {
      if (action === "create") {
        creates++;
        return "a".repeat(64);
      }
      if (action === "inspect") return "0";
      return "";
    },
  };
  const first = new OneShotTasks(dir, "fixture-control", config);
  const second = new OneShotTasks(dir, "fixture-control", config);
  const scheduler = new OneShotScheduler(schedules, first);
  const restarted = new OneShotScheduler(schedules, second);
  try {
    await scheduler.tick(due);
    const stop = Date.now() + 2000;
    while ((await first.list(definition.owner))[0]?.state !== "succeeded") {
      if (Date.now() > stop) throw new Error("Scheduled task did not finish");
      await Bun.sleep(10);
    }
    await scheduler.close();
    await first.close();
    await second.recover();
    await restarted.tick(due + 20_000);
    expect(await second.list(definition.owner)).toHaveLength(1);
    expect(creates).toBe(1);
  } finally {
    await Promise.all([scheduler.close(), restarted.close(), first.close(), second.close()]);
    await rm(dir, { recursive: true, force: true });
  }
});
