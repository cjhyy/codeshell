import type { PetRuleSchedulerDeps } from "../pet/pet-rule-schedule.js";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";

/** Native power events and already-claimed notification effects. Occurrence ownership stays in Host. */
export class NativeMimiScheduler {
  private fire?: PetRuleSchedulerDeps["fire"];
  private listening = false;
  private started = false;
  private closed = false;
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private readonly pending = new Set<Promise<void>>();
  private readonly onPower = () => {
    if (this.listening) void this.request("reconcile").catch(this.report);
  };
  constructor(
    private readonly call: CallShellBusiness,
    private readonly power: NonNullable<PetRuleSchedulerDeps["powerEvents"]>,
    private readonly report: (error: unknown) => void,
  ) {}
  private request(command: "prepare" | "start" | "reconcile") {
    if (this.closed) return Promise.resolve();
    const work = this.call("mimi/ruleScheduler", command);
    this.pending.add(work);
    return work.finally(() => this.pending.delete(work));
  }
  private start() {
    if (this.closed || this.started) return Promise.resolve();
    if (!this.listening) {
      this.listening = true;
      this.power.on("resume", this.onPower);
      this.power.on("unlock-screen", this.onPower);
    }
    return (this.starting ??= this.request("start")
      .then(() => {
        this.started = !this.closed;
      })
      .finally(() => {
        this.starting = undefined;
      }));
  }
  configure(fire: PetRuleSchedulerDeps["fire"]) {
    if (!this.closed) this.fire = fire;
    return {
      prepare: () => this.request("prepare"),
      start: () => this.start(),
      stop: () => this.stop(),
    };
  }
  reconnect() {
    if (!this.listening) return;
    this.started = false;
    void this.start().catch(this.report);
  }
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closed = true;
    this.listening = false;
    this.power.removeListener("resume", this.onPower);
    this.power.removeListener("unlock-screen", this.onPower);
    // A late start must not overtake stop. Keep fire available until Host
    // has settled any occurrences that were already durably claimed.
    this.stopping = Promise.allSettled([...this.pending])
      .then(async () => {
        if (this.fire) await this.call("mimi/ruleScheduler", "stop");
        this.fire = undefined;
      })
      .catch((error) => {
        this.stopping = undefined;
        throw error;
      });
    return this.stopping;
  }
  effect(...args: Parameters<PetRuleSchedulerDeps["fire"]>) {
    if (!this.fire) throw Error("Mimi notification services unavailable");
    return this.fire(...args);
  }
}
