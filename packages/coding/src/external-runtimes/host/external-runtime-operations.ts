import { lstatSync } from "node:fs";
import {
  SessionManager,
  type TerminalReason,
  type CreateSessionToolHostOptions,
} from "@cjhyy/code-shell-core/extension";
import {
  UsageLedger,
  sessionsRoot,
  createSessionOperationServices,
  readOperationSessionOwner,
  type OperationLedgerTransport,
} from "@cjhyy/code-shell-core/extension/host";

type RunContext = NonNullable<
  ReturnType<NonNullable<CreateSessionToolHostOptions["captureRunContext"]>>
>;
type SourceContext = Pick<RunContext, "workspaceProfileName" | "isSourceProfileCurrent">;
/** Host custody of the operation ledger, whose key never enters the process running the CLI. */
export interface ExternalOperationLedger {
  open(
    sessionId: string,
    runId: string,
    isCurrent: () => boolean,
  ): {
    run: OperationLedgerTransport;
    /** Sealing freezes whatever the settled Run left open. */
    close(options: { seal: true }): void;
  };
}
type OperationRunInput = {
  sessionId: string;
  runId: string;
  originClientMessageId: string;
  isCurrent(): boolean;
  sourceContext?: SourceContext;
  root?: string;
  /** Absent when this process may open the ledger itself. */
  ledger?: ExternalOperationLedger;
};

export const EXTERNAL_UNVERIFIED_WRITE_NOTICE =
  "外部写操作尚未通过独立回读验证，任务未标记完成。请先确认已发送操作的实际结果，避免重复写入。";

/** A rejected accounting reference is recoverable configuration, not a dead CLI. */
export class ExternalAccountingOwnershipError extends Error {
  constructor() {
    super(
      "External accounting owner changed：此会话的费用账本归属与当前目录不匹配，已停止外部提交。请先切换 Native 运行一轮以重建当前目录归属，再重试。原账本和历史费用保留，不会自动认领其他归属。",
    );
    this.name = "ExternalAccountingOwnershipError";
  }
}

/** One Host-owned submission lease; model arguments cannot create or replace it. */
export class ExternalRuntimeOperationRun {
  readonly context: RunContext;
  private readonly abort = new AbortController();
  private readonly usage: UsageLedger;
  private readonly controller;
  private readonly incarnation: string;
  private readonly directory: { dev: number; ino: number };
  private readonly workspace: string;
  private closed = false;
  private sealed: boolean | undefined;
  /** Host custody, taken on first use so that an ordinary turn never asks for it. */
  private custody?: ReturnType<ExternalOperationLedger["open"]>;
  private owedEarlier = false;
  private readonly root: string;
  private readonly input: Readonly<OperationRunInput>;

  constructor(input: OperationRunInput) {
    this.input = input = Object.freeze({ ...input });
    this.root = input.root ?? sessionsRoot();
    const sessions = new SessionManager(this.root);
    this.usage = new UsageLedger({ sessionsRoot: this.root });
    sessions.updateSessionRunState(input.sessionId, input.runId, (state) => {
      if (state.status !== "active" || !input.isCurrent()) throw new Error("External run changed");
      const adopted = this.usage.adoptSession(input.sessionId, state.costState, this.root);
      if (!adopted && state.costState?.kind === "usage-ledger")
        throw new ExternalAccountingOwnershipError();
      // CLI turn receipts cover future observed submissions, not old history,
      // individual model calls, or the subscription's actual bill. Keep known
      // Host costs without presenting the subtotal as an exact lifetime total.
      this.usage.noteHistoricalGap(input.sessionId, this.root);
      // Admission needs an accounting owner, not a billing report: Session state
      // keeps only the reference, and history queries read the receipts.
      return {
        costState: {
          ...this.usage.sessionReference(input.sessionId, this.root),
          // Engine restores this opaque store when returning to the native loop.
          // Carry only its documented slot from a validated accounting owner.
          ...(adopted && state.costState?.legacyStore !== undefined
            ? { legacyStore: state.costState.legacyStore }
            : {}),
        },
      };
    });
    const owner = readOperationSessionOwner(this.root, input.sessionId, this.usage);
    this.incarnation = owner.incarnation;
    const directory = lstatSync(owner.directory);
    this.directory = { dev: directory.dev, ino: directory.ino };
    this.workspace = JSON.stringify([owner.state.cwd, owner.state.project, owner.state.workspace]);
    const operations = createSessionOperationServices(
      this.root,
      input.sessionId,
      input.runId,
      this.usage,
      () => this.assertCurrent(),
      input.ledger && (async (request) => this.takeCustody().run(request)),
    );
    this.controller = operations.controller;
    this.context = Object.freeze({
      ...input.sourceContext,
      operations: input.originClientMessageId
        ? {
            ...operations,
            // External submissions currently own one operation slot per trusted
            // intent. This callback only checks custody; it never mints a batch.
            batchAuthority: async () => {
              this.assertCurrent();
              return { kind: "single" as const };
            },
            onToolFailure: async () => {
              if (this.hasUnverifiedWrites())
                this.abort.abort("An external write requires independent verification");
            },
          }
        : undefined,
      originClientMessageId: input.originClientMessageId,
      signal: this.abort.signal,
      assertCurrent: () => this.assertCurrent(),
    });
  }

  private ownsRun(): boolean {
    if (!this.input.isCurrent()) return false;
    try {
      const owner = readOperationSessionOwner(this.root, this.input.sessionId, this.usage);
      const directory = lstatSync(owner.directory);
      return (
        owner.incarnation === this.incarnation &&
        directory.dev === this.directory.dev &&
        directory.ino === this.directory.ino &&
        owner.state.runId === this.input.runId &&
        owner.state.status === "active" &&
        JSON.stringify([owner.state.cwd, owner.state.project, owner.state.workspace]) ===
          this.workspace
      );
    } catch {
      return false;
    }
  }

  assertCurrent(): void {
    if (this.closed || this.abort.signal.aborted || !this.ownsRun())
      throw new Error("External tool submission is no longer current");
  }

  capture(): RunContext | undefined {
    try {
      this.assertCurrent();
      return this.context;
    } catch {
      return undefined;
    }
  }

  private takeCustody() {
    if (this.closed) throw new Error("External tool submission is no longer current");
    const { ledger, sessionId, runId, isCurrent } = this.input;
    return (this.custody ??= ledger!.open(sessionId, runId, () => !this.closed && isCurrent()));
  }

  /**
   * Ask the Host once, before the provider starts, whether an earlier write still awaits
   * verification. Undefined when no Session has one, so that an ordinary turn never waits.
   * The Host may be waiting for the keychain, so the end of the submission ends the wait too.
   */
  checkEarlierWrites(): Promise<void> | undefined {
    const { controller, input } = this;
    if (!input.ledger || controller.ledger.unresolvedReceipts()?.length === 0) return;
    return new Promise((resolve, reject) => {
      this.abort.signal.addEventListener("abort", () => resolve(), { once: true });
      controller.hasUnverifiedWrites(input.sessionId).then((owed) => {
        this.owedEarlier = owed;
        resolve();
      }, reject);
    });
  }

  hasUnverifiedWrites(): boolean {
    return (
      this.sealed ??
      (this.ownsRun() &&
        this.owes(() => this.controller.ledger.hasUnverifiedWrites(this.input.sessionId)))
    );
  }

  /**
   * Events are published synchronously, so this cannot ask the Host again. A ledger that cannot
   * be opened must not fail the turn either; it only ever stops new writes.
   */
  private owes(readLocal: () => boolean): boolean {
    const { ledger, attempts } = this.controller;
    if (this.input.ledger)
      return attempts.pending || (this.owedEarlier && ledger.unresolvedReceipts()?.length !== 0);
    try {
      return readLocal();
    } catch (error) {
      return this.controller.mayOweVerification(this.input.sessionId, error);
    }
  }

  /** Close intake before terminal publication or cancellation, and freeze pending sends. */
  finish(): boolean {
    if (this.sealed !== undefined) return this.sealed;
    const owned = this.ownsRun();
    this.closed = true;
    this.abort.abort("External submission ended");
    // A superseded lease cannot seal the newer run's receipts. Its own pending
    // receipt still prevents the next controller from sending another write.
    this.sealed =
      owned && this.owes(() => this.controller.ledger.sealForFinalization(this.input.sessionId));
    this.custody?.close({ seal: true });
    return this.sealed;
  }

  terminalReason(reason: TerminalReason): TerminalReason {
    return this.finish() && reason === "completed" ? "unverified_write" : reason;
  }
}
