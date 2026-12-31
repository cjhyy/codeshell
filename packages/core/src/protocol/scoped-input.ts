import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { assertSafeSessionId, sessionsRoot } from "../session/session-paths.js";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import { backgroundJobRegistry } from "../tool-system/builtin/background-jobs.js";
import type { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import type { BackgroundParkHost } from "./background-park.js";
import type { ChatSessionManager } from "./chat-session-manager.js";
import { cancelRunStarts, hasPendingRunStarts } from "./run-start-claims.js";

// An input can be withdrawn before the Work Session exists. Do not create a
// phantom Session or unlink the marker when that Session is later archived.
export class WithdrawalNotSaved extends Error {
  constructor() {
    super(
      "已请求停止本机工作，但未能保存撤销记录。请修复存储后再次取消。 / Local stop requested. Withdrawal was not saved. Retry cancellation after repairing storage.",
    );
  }
}

export class ScopedInputs {
  private readonly notSaved = new Set<string>();

  constructor(
    private readonly root: string | undefined,
    private readonly mailbox: NotificationQueue,
    private readonly park: BackgroundParkHost | undefined,
    private readonly waking: ReadonlySet<string>,
  ) {}

  private path(sessionId: string, origin: string) {
    const key = createHash("sha256")
      .update(JSON.stringify([sessionId, origin]))
      .digest("hex");
    return join(this.root ?? sessionsRoot(), ".withdrawn-" + key);
  }

  withdrawn = (sessionId: string, origin: string) => {
    const path = this.path(sessionId, origin);
    if (this.notSaved.has(path)) return true;
    try {
      lstatSync(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  };

  assertCurrent(sessionId: string, origin?: string) {
    if (origin && this.withdrawn(sessionId, origin))
      throw Object.assign(Error("Input withdrawn before execution"), { name: "AbortError" });
  }

  private jobs(sid: string, origin: string) {
    return backgroundJobRegistry
      .listRunningForSession(sid)
      .filter((job) => job.originClientMessageId === origin);
  }

  private agents(sid: string, origin: string) {
    return asyncAgentRegistry
      .list()
      .filter(
        (agent) =>
          agent.sessionId === sid &&
          agent.originClientMessageId === origin &&
          (agent.status === "running" || agent.status === "cancelling"),
      );
  }

  inspect(manager: ChatSessionManager, sid: string, origin: string) {
    if (
      this.park?.waitingFor(sid, origin) ||
      this.mailbox.hasOrigin(sid, origin) ||
      backgroundShellManager.hasForInput(sid, origin) ||
      this.jobs(sid, origin).length ||
      this.agents(sid, origin).length
    )
      return "waiting";
    if (manager.get(sid)?.isBusy() || hasPendingRunStarts(manager, sid) || this.waking.has(sid))
      return "busy";
    return "clear";
  }

  async withdraw(manager: ChatSessionManager, sid: string, origin: string) {
    assertSafeSessionId(sid);
    const path = this.path(sid, origin);
    this.notSaved.add(path);
    // Never make termination conditional on writable storage. Block delivery
    // in this worker immediately, even if the durable marker fails.
    let saved = false;
    try {
      mkdirSync(this.root ?? sessionsRoot(), { recursive: true, mode: 0o700 });
      try {
        closeSync(openSync(path, "wx", 0o600));
        saved = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") saved = lstatSync(path).isFile();
      }
    } catch {
      // A non-directory at the storage root can also yield EEXIST.
    }
    if (saved) this.notSaved.delete(path);
    const starting = cancelRunStarts(manager, sid, origin);
    const queued = manager.get(sid)?.withdrawQueuedInput(origin);
    const parked = this.park?.revoke(sid, origin);
    const removed = this.mailbox.drain(
      sid,
      (item) => item.kind === "result" && item.payload.originClientMessageId === origin,
    );
    const agents = this.agents(sid, origin);
    const jobs = this.jobs(sid, origin);
    for (const agent of agents) asyncAgentRegistry.cancel(agent.agentId);
    backgroundShellManager.reapOrphansFromPidfiles(sid);
    const [shells] = await Promise.all([
      backgroundShellManager.killForInput(sid, origin),
      ...jobs.map((job) => backgroundJobRegistry.cancel(job.jobId)),
    ]);
    if (!saved) throw new WithdrawalNotSaved();
    const stopped = !!(
      starting ||
      queued ||
      parked ||
      removed.length ||
      agents.length ||
      jobs.length ||
      shells
    );
    return { withdrawn: true, stopped, idle: this.inspect(manager, sid, origin) === "clear" };
  }
}
