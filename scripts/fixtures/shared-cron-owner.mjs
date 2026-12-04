import { createInterface } from "node:readline";
import { CronStore, startAutomation } from "../../packages/core/dist/automation/index.js";

const [file, host] = process.argv.slice(2);
const holds = new Map();
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const handle = startAutomation({
  store: new CronStore(file, { strictRead: true }),
  clock: host === "private" ? {} : { host },
  runner: async ({ job, triggerId, signal }) => {
    send({ event: "start", jobId: job.id, triggerId });
    if (job.prompt === "hold")
      await new Promise((resolve) => {
        holds.set(job.id, resolve);
        signal.addEventListener("abort", resolve, { once: true });
      });
    holds.delete(job.id);
    return { text: "fixture", reason: "done" };
  },
  onJobEvent: (event) => {
    if (event.type !== "job_start")
      send({ event: event.type, jobId: event.job.id, triggerId: event.triggerId });
  },
});
send({ event: "ready", pid: process.pid, leader: handle.scheduler.isTimerOwner() });
for await (const line of createInterface({ input: process.stdin })) {
  const { n, action, id, options = {} } = JSON.parse(line);
  const scheduler = handle.scheduler;
  let value;
  switch (action) {
    case "create":
      value = scheduler.create(
        "fixture",
        options.schedule ?? "1h",
        options.prompt ?? "finish",
        options.job,
      ).id;
      break;
    case "get":
      scheduler.loadJobs();
      value = scheduler.get(id) ?? null;
      break;
    case "run":
      scheduler.loadJobs();
      value = scheduler.runNow(id);
      break;
    case "release":
      holds.get(id)?.();
      break;
    case "leader":
      value = scheduler.isTimerOwner();
      break;
    case "exit":
      handle.stop();
      send({ n });
      process.exit(0);
      break;
    default:
      throw Error("Unknown fixture command");
  }
  send({ n, value });
}
handle.stop();
