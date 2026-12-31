import { mimiWorkerText, runMimiGatewayTurn } from "./mimi-gateway-turn.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { resolveLLMConfigForTag, SettingsManager } from "@cjhyy/code-shell-core/extension";
import type { StateStorage } from "@cjhyy/code-shell-core/extension/host";
import {
  buildPetLongTaskContext,
  formatPetPersona,
  readPetPersonaSettings,
  resolvePetPersona,
} from "../index.js";
import {
  PetDispatchService,
  type PetDispatchOptions,
  type PetDispatchCommand,
} from "./pet-dispatch-service.js";
import { createReusableSessionResolver } from "./reusable-session-resolver.js";
import {
  effectiveMimiModelKey,
  INVALID_PET_MODEL_KEY,
  isPetChatModelKey,
  petChatModelKeyFromSettings,
  petPersonalizationFromSettings,
  petPersonaSettingValue,
} from "../browser/pet-settings.js";
import {
  parseExternalRuntimeModelKey,
  defaultSessionModelKeyFromSettings,
} from "@cjhyy/code-shell-core/browser/session";
import type { MimiRecordCall, MimiRecords } from "./mimi-records-contract.js";
import { immediateWorkPrefix } from "./pet-long-task-stop.js";
import type { PetLongTask, PetLongTaskControlResult } from "../index.js";
import type {
  ListSessions,
  MimiPrivatePeer,
  MimiPrivatePeers,
  PrivatePort,
} from "./host-contracts.js";
import { mimiTurnStores, type MimiTurnStorageCommand } from "./mimi-turn-storage-contract.js";
import type { MimiTaskCommand } from "./mimi-tasks-contract.js";
import type {
  DispatchConfiguration,
  MimiNativeMethods,
  WiredMimiCommand,
} from "./mimi-dispatch-contract.js";
import { readMimiList } from "./mimi-records.js";
import type { HostedMimiTasks } from "./mimi-tasks.js";
import type { SessionDirectoryReader } from "../index.disclosure.js";

export class HostedMimiDispatch {
  private manager?: PetDispatchService;
  private peer?: MimiPrivatePeer;
  async requestImmediateDelegation(id: string, args: Record<string, unknown>) {
    if (!this.peer || !this.manager) throw Error("Mimi manager disconnected");
    return this.manager.requestImmediateDelegation(id, args);
  }
  async readSessions(id: string, args: Record<string, unknown>) {
    if (!this.peer || !this.manager) throw Error("Mimi manager disconnected");
    return this.manager.readSessions(id, args);
  }
  private stream?: Parameters<NonNullable<PetDispatchOptions["worker"]["subscribeOutbound"]>>[0];
  constructor(
    private readonly storage: Promise<StateStorage>,
    private readonly sessionsDir: string,
    private readonly listSessions: ListSessions,
    private readonly tasks: HostedMimiTasks,
    private readonly projection: PetDispatchOptions["aggregator"],
    private readonly replies: Pick<
      Parameters<typeof runMimiGatewayTurn>[1],
      "render" | "chat" | "admitTyping" | "promptHash"
    >,
    private readonly runTask: (command: MimiTaskCommand, signal?: AbortSignal) => Promise<unknown>,
    private readonly runRecord: (command: MimiRecordCall, signal?: AbortSignal) => Promise<unknown>,
    private readonly turnStorage: (
      command: MimiTurnStorageCommand,
      signal?: AbortSignal,
    ) => Promise<unknown>,
    private readonly peers: MimiPrivatePeers,
    private readonly readUserSettings: () => Promise<Record<string, unknown> | null>,
    private readonly externalWork?: PetDispatchOptions["externalWork"],
    private readonly sessionsDirectory?: SessionDirectoryReader,
    private readonly sessionPermissions?: PetDispatchOptions["sessionPermissions"],
  ) {}
  /** A message from a Desktop window: written, answered, and its answer written. */
  private async desktopTurn(
    manager: PetDispatchService,
    command: Extract<PetDispatchCommand, { type: "chat" }>,
  ) {
    const chat = this.replies.chat;
    const answers = command.clientMessageId!;
    if (
      command.recentSessions &&
      command.recentSessions.petSessionId !== (await manager.getSessionId())
    )
      return {
        ok: false as const,
        code: "invalid-command" as const,
        message: "Mimi chat changed. Select the session references again.",
      };
    await chat.owner({
      id: answers,
      text: command.message.trim(),
      from: "desktop",
      ...(command.recentSessions && { hadSessionReferences: true as const }),
    });
    let result: Awaited<ReturnType<PetDispatchService["dispatch"]>>;
    try {
      result = await manager.dispatch(command);
    } catch (thrown) {
      await chat.finishTurn({
        answers,
        result: { thrown },
        progress: false,
        render: async () => ({ text: "" }),
      });
      throw thrown;
    }
    await chat.finishTurn({
      answers,
      result,
      progress: true,
      render: (turn) =>
        this.replies.render({
          baseText: turn.authoritativeReply ?? mimiWorkerText(turn.result),
          executions: turn.hostActions,
          options: { authoritativeBaseText: !!turn.authoritativeReply },
        }),
    });
    return result;
  }
  observe(envelope: { sessionId: string; event: unknown }) {
    const event = envelope.event as { type?: string; result?: { toolName?: string } } | null;
    if (
      event?.type === "steer_injected" ||
      (event?.type === "tool_result" && event.result?.toolName === "NewContext")
    )
      this.stream?.("", envelope);
  }
  close() {
    this.peer?.close();
    this.peer = undefined;
    this.manager?.revokeTurnCapabilities();
    this.manager = undefined;
    this.stream = undefined;
  }
  bind(port: PrivatePort) {
    if (this.peer) {
      port.close();
      return;
    }
    const scope = new AsyncLocalStorage<{ signal: AbortSignal; admitted: boolean }>();
    const steerReceipts = new Map<string, () => void>();
    const gates = new Map<string, { token: string; current?: () => Promise<boolean> }>();
    let service: PetDispatchService | undefined;
    const admission = (effect = false) => {
      const ctx = scope.getStore();
      if (ctx && (effect || !ctx.admitted)) ctx.signal.throwIfAborted();
      if (ctx && effect) {
        ctx.admitted = true;
        return ctx.signal;
      }
      return ctx?.admitted ? undefined : ctx?.signal;
    };
    const native =
      <K extends keyof MimiNativeMethods>(name: K, effect = false) =>
      (...args: Parameters<MimiNativeMethods[K]>) =>
        peer.call<Awaited<ReturnType<MimiNativeMethods[K]>>>(name, args, admission(effect));
    const task = <R>(command: MimiTaskCommand, effect = false) =>
      this.runTask(command, admission(effect)) as Promise<R>;
    const configure = ({ hostCwd, actions }: DispatchConfiguration) => {
      if (
        service ||
        !isAbsolute(hostCwd) ||
        !Array.isArray(actions) ||
        actions.length > 64 ||
        actions.some((kind) => typeof kind !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(kind))
      )
        throw Error("Invalid Mimi configuration");
      const stores = mimiTurnStores((cmd) => this.turnStorage(cmd, admission()));
      const worker: PetDispatchOptions["worker"] = {
        requestWorker: async (method, params, { onSteerReady, ...options }) => {
          const send = native("worker", method !== "agent/goalGet");
          if (!onSteerReady || method !== "agent/run") return send(method, params, options);
          const token = randomUUID();
          steerReceipts.set(token, onSteerReady);
          try {
            return await send(method, params, options, token);
          } finally {
            steerReceipts.delete(token);
          }
        },
        subscribeOutbound: (listener) => {
          this.stream = listener;
          return () => {
            if (this.stream === listener) this.stream = undefined;
          };
        },
      };
      service = new PetDispatchService({
        externalWork: this.externalWork,
        hostCwd,
        sessionsRootDir: this.sessionsDir,
        sessionsDirectory: this.sessionsDirectory,
        metadata: { ensure: () => readMimiList(this.storage, "metadata") },
        attachmentContext: stores.attachmentContext,
        contextLinks: stores.contextLinks,
        hostActionReceipts: stores.receipts,
        worker,
        aggregator: this.projection,
        managerModel: async () => {
          const settings = await this.readUserSettings();
          const explicit = petChatModelKeyFromSettings(settings);
          if (isPetChatModelKey(explicit) && !parseExternalRuntimeModelKey(explicit)) {
            const resolved = resolveLLMConfigForTag(
              new SettingsManager(hostCwd, "full").get(),
              "text",
              explicit,
            );
            if (resolved?.modelKey !== explicit) return INVALID_PET_MODEL_KEY;
          }
          return effectiveMimiModelKey(settings);
        },
        chatInputState: (id, state) => void this.replies.chat.updateQuietly(id, { input: state }),
        voiceContext: async () => {
          const [settings, appearance] = await Promise.all([
            this.readUserSettings(),
            native("appearance")().catch(() => "mimi-sprite"),
          ]);
          const persona = readPetPersonaSettings(petPersonaSettingValue(settings));
          return formatPetPersona(
            resolvePetPersona(persona, appearance),
            petPersonalizationFromSettings(settings),
          );
        },
        externalRuntime: {
          run: native("externalRun", true),
          stop: native("externalStop", true),
          resetContext: native("externalReset", true),
        },
        segmentController: {
          requestContextClear: native("clear", true),
          beginTurn: native("begin"),
          completeSegmentClosure: native("complete", true),
          onDelegationClosed: native("closeDelegation", true),
        },
        longTasks: {
          context: async () => buildPetLongTaskContext((await this.tasks.snapshot()).tasks),
          get: (id) => task({ method: "get", args: [id] }),
          hasClosureReply: (key) => task({ method: "hasClosureReply", args: [key] }),
          changeClosureClaim: (...args) => task({ method: "changeClosureClaim", args }, true),
          recordQueuedInput: (...args) => task({ method: "recordQueuedInput", args }, true),
          recordClosureDecision: (...args) => task({ method: "recordClosureDecision", args }, true),
          recordContinuationStarted: (...args) =>
            task({ method: "recordContinuationStarted", args }, true),
        },
        startWorkSession: (...args) => task({ method: "startDelegation", args }, true),
        validateFollowUpContinuation: native("validateContinuation"),
        taskInbox: native("taskInbox"),
        recentProactive: native("recentProactive"),
        noticeState: native("noticeState"),
        noticeTurns: {
          isOwnerConversation: native("owner"),
          begin: async (id, allowed, current, chat) => {
            const token = randomUUID();
            gates.set(id, { token, current });
            await native("gateBegin")(id, allowed, token, chat);
          },
          end: async (id) => {
            const gate = gates.get(id);
            if (!gate) return;
            gates.delete(id);
            await native("gateEnd")(id, gate.token);
          },
        },
        hostActions: {
          ...Object.fromEntries(
            actions.map((kind) => [
              kind,
              (...args: Parameters<NonNullable<PetDispatchOptions["hostActions"]>[string]>) =>
                native("action", true)(kind, ...args),
            ]),
          ),
          longTaskControl: async (payload) => {
            const taskId = payload.taskId,
              action = payload.action;
            if (
              typeof taskId !== "string" ||
              !taskId ||
              (action !== "pause" &&
                action !== "resume" &&
                action !== "retry" &&
                action !== "cancel")
            )
              throw Error("invalid long-task control request");
            const target = await task<PetLongTask | undefined>({ method: "get", args: [taskId] });
            if (target?.originClientMessageId.startsWith(immediateWorkPrefix))
              throw Error(
                "Use DelegateWork with this turn's authorized work selector to control the original input.",
              );
            const controlled = await task<PetLongTaskControlResult>(
              { method: "control", args: [{ taskId, action }] },
              true,
            );
            if (!controlled.ok) throw Error(controlled.message);
            return { action, objective: controlled.task.objective, status: controlled.task.status };
          },
          memory: (payload, ctx) =>
            this.runRecord(
              {
                action: "memoryAction",
                args: [
                  payload,
                  ctx && { originRef: ctx.originRef, groundedTasks: ctx.groundedTasks },
                ],
              },
              admission(true),
            ) as Promise<Record<string, unknown>>,
        },
        worldContext: async (input) => {
          const [memory, remote, settings] = await Promise.all([
            this.runRecord(
              {
                action: "memoryRecall",
                args: [
                  {
                    message: input.message,
                    memoryMode: input.memoryMode,
                    memoryIndexScope: input.memoryIndexScope,
                    originRef: input.originRef,
                    groundedObjectives: input.groundedTasks.map((t) => t.objective),
                    taskIds: input.groundedTasks.map((t) => t.taskId),
                  },
                ],
              },
              admission(),
            ) as Promise<ReturnType<MimiRecords["memoryRecall"]>>,
            native("remoteContext")(),
            this.readUserSettings(),
          ]);
          return {
            ...memory,
            mobileRemote: remote,
            defaultWorkSessionModel: defaultSessionModelKeyFromSettings(settings),
          };
        },
        listWorkspaces: native("workspaces"),
        listExecutionTargets: native("executionTargets"),
        listFollowUps: native("followUps"),
        listOutboundTargets: native("targets"),
        replyAttachmentRoots: native("roots"),
        resolveReusableSessionBySelector: createReusableSessionResolver(this.sessionsDir),
        sessionPermissions: this.sessionPermissions,
        listReusableSessions: async () => {
          const { sessions } = await this.listSessions({ limit: 100 });
          return sessions
            .filter((row) => row.origin === "desktop")
            .map((row) => ({
              sessionId: row.engineSessionId,
              workspacePath: resolve(row.cwd || hostCwd) === resolve(hostCwd) ? null : row.cwd,
              title: row.title,
              updatedAt: row.updatedAt,
              status: row.status,
            }));
        },
      });
      this.manager = service;
    };
    const peer: MimiPrivatePeer = this.peers.connect(
      port,
      (method, args, signal) => {
        if (!Array.isArray(args)) throw Error("Invalid Mimi request");
        if (method === "configure") {
          configure(args[0]);
          return;
        }
        if (method === "gateCurrent") {
          for (const gate of gates.values())
            if (gate.token === args[0]) return gate.current?.() ?? false;
          return false;
        }
        const manager = service;
        if (!manager) throw Error("Mimi dispatcher unavailable");
        return scope.run({ signal, admitted: false }, () => {
          signal.throwIfAborted();
          switch (method) {
            case "requestImmediateDelegation":
              return manager.requestImmediateDelegation(args[0], args[1]);
            case "readSessions":
              return manager.readSessions(args[0], args[1]);
            case "getSessionId":
              return manager.getSessionId();
            case "wakeFollowUp":
              return manager.wakeFollowUp(args[0]);
            case "reportSessionMessage":
              return manager.reportSessionMessage(args[0], args[1]);
            case "reportLongTaskClosure":
              return manager.reportLongTaskClosure(args[0]);
            case "gatewayTurn": {
              const [input, token] = args;
              if (typeof token !== "string") throw Error("Invalid gateway turn");
              return runMimiGatewayTurn(input, {
                ...this.replies,
                manager,
                native: {
                  submitted: () => native("gatewaySubmitted")(token),
                  attachmentsSent: async () => {
                    await native("gatewayAttachmentsSent")(token);
                  },
                },
              });
            }
            case "dispatch": {
              const command = args[0] as WiredMimiCommand;
              if (command.type !== "chat" || command.hostWake || !command.clientMessageId)
                return manager.dispatch(command);
              return this.desktopTurn(manager, command);
            }
            default:
              throw Error("Unknown Mimi dispatcher operation");
          }
        });
      },
      () => {
        gates.clear();
        steerReceipts.clear();
        if (this.peer === peer) {
          this.peer = undefined;
          this.manager?.revokeTurnCapabilities();
          this.manager = undefined;
          this.stream = undefined;
        }
      },
      (method, token) => {
        if (method !== "steerReady" || typeof token !== "string") return;
        const ready = steerReceipts.get(token);
        steerReceipts.delete(token);
        ready?.();
      },
    );
    this.peer = peer;
  }
}
