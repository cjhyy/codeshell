/** Only completed barriers buy the Host more time. Repeated messages and
 * ordinary health replies must never keep a hung process alive. */
export const shutdownSteps = ["services", "output", "lane", "storage"] as const;
type Step = (typeof shutdownSteps)[number];
type Close = () => unknown;

/** Stop all producers before draining the journal. A failed service must
 * neither skip a sibling's cleanup nor race it by closing storage early. */
export async function closeDesktopHost(options: {
  concurrent: Close[];
  scheduler: Close;
  services: Close[];
  output: Close;
  lane: Close;
  storage: Close;
  completed(step: Step): void;
}): Promise<void> {
  const failures: unknown[] = [];
  async function attempt(close: Close) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  await Promise.all([
    ...options.concurrent.map(attempt),
    attempt(options.scheduler).then(() => Promise.all(options.services.map(attempt))),
  ]);
  await attempt(() => options.completed("services"));
  for (const step of ["output", "lane", "storage"] as const) {
    await attempt(options[step]);
    await attempt(() => options.completed(step));
  }
  if (failures.length) throw new AggregateError(failures, "Desktop Host cleanup failed");
}
