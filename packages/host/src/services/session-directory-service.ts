import { unavailableDirectoryModels } from "@cjhyy/code-shell-core/internal";
import {
  sessionV3,
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionInputConflict,
  type SessionV3Params,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  DirectoryCandidate,
  DirectoryAnswer,
  DirectoryCommand,
  DirectoryChange,
  DirectorySnapshot,
  DirectoryView,
} from "./session-directory-query.js";

export class DirectoryError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
const busy = () => new DirectoryError(-32012, "会话目录尚未就绪，请稍后重试");
const denied = () => new DirectoryError(sessionAccessRevoked, "会话访问已失效");
const invalid = () => new DirectoryError(-32602, "会话目录参数无效");

export interface DirectoryAuthority {
  principal: string;
  permit?: Int32Array;
  assertCurrent(): void;
  projects(id?: string): Promise<{ ids: string[]; scope: string }>;
  authorize(
    candidate: DirectoryCandidate,
    write: boolean,
    model?: string,
  ): Promise<
    | {
        view: DirectoryView;
        assertCurrent(): void;
      }
    | undefined
  >;
  release(view: DirectoryView): Promise<void>;
}

export function directoryModels(
  mainRoot: string,
  models: (string | null | undefined)[],
  external?: (key: string) => boolean,
) {
  const keys = [...new Set(models)].filter(
    (model): model is string => !!model && !external?.(model),
  );
  return unavailableDirectoryModels(mainRoot, keys);
}

export const directoryMethods = {
  list: "session-v2/sessions/list",
  settings: "session-v2/sessions/updateSettings",
  meta: "session-v2/sessions/updateMeta",
  subscribe: "session-v2/sessions/subscribeDirectory",
  unsubscribe: "session-v2/sessions/unsubscribeDirectory",
} as const;

export type DirectoryRead =
  | typeof directoryMethods.list
  | typeof directoryMethods.settings
  | typeof directoryMethods.meta;
type List = SessionV3Params<typeof directoryMethods.list>;

// Process-local hints carry no row data. A listener always re-authorizes against
// its own physical connection. Other processes converge via reconciliation.
const listeners = new Map<string, Set<(projectId: string) => void>>();
export function observeDirectory(hostId: string, listener: (projectId: string) => void) {
  const group = listeners.get(hostId) ?? new Set<typeof listener>();
  group.add(listener);
  listeners.set(hostId, group);
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(hostId);
  };
}

/** Shared admission and completion checks for direct and worker-backed Hosts. */
export class SessionDirectoryService {
  // Just the most recent complete inventory. Never reuse authority, results,
  // credentials or visible rows. The worker verifies membership in its read
  // transaction, and a miss simply starts with a new inventory.
  private previous?: {
    scope: string;
    project: string;
    inventory: Extract<DirectoryAnswer, { kind: "inventory" }>;
  };

  constructor(
    private readonly deps: {
      hostId(): Promise<string>;
      project(sessionId: string): Promise<string | null>;
      request(command: DirectoryCommand): Promise<DirectoryAnswer | null | undefined>;
      repair(ids: string[]): Promise<void>;
      changed?(sessionId: string): void;
    },
  ) {}

  /** A trusted Host change outside `run`, such as a recovered registration. */
  announce(hostId: string, projectId: string, sessionId: string) {
    for (const notify of listeners.get(hostId) ?? []) notify(projectId);
    this.deps.changed?.(sessionId);
  }

  async snapshot(authority: DirectoryAuthority, projectId?: string): Promise<DirectorySnapshot> {
    return (await this.run(authority, projectId)) as DirectorySnapshot;
  }

  /** Open never enumerates a project or touches another session's activity. */
  async single(authority: DirectoryAuthority, sessionId: string, coverage: string) {
    const projectId = await this.deps.project(sessionId);
    if (!projectId) throw denied();
    const result = (await this.run(authority, projectId, undefined, undefined, {
      sessionId,
      coverage,
    })) as Extract<DirectoryAnswer, { kind: "single" }>;
    if (
      result.kind !== "single" ||
      result.session.projectId !== projectId ||
      result.activity.sessionId !== sessionId ||
      result.activity.coverage !== coverage
    )
      throw denied();
    return result;
  }

  async read(method: DirectoryRead, params: unknown, authority: DirectoryAuthority) {
    const parsed = sessionV3[method].params.safeParse(params);
    if (!parsed.success) throw invalid();
    const input = parsed.data;
    if (input.hostId !== (await this.deps.hostId())) throw denied();
    authority.assertCurrent();
    if ("projectId" in input) return this.run(authority, input.projectId, input);
    const projectId = await this.deps.project(input.sessionId);
    if (!projectId) throw denied();
    const change: DirectoryChange =
      method === directoryMethods.settings
        ? {
            method: "updateSettings",
            input: sessionV3[directoryMethods.settings].params.parse(input),
          }
        : { method: "updateMeta", input: sessionV3[directoryMethods.meta].params.parse(input) };
    return this.run(authority, projectId, undefined, change);
  }

  private async run(
    authority: DirectoryAuthority,
    projectId?: string,
    list?: List,
    change?: DirectoryChange,
    focus?: { sessionId: string; coverage: string },
  ): Promise<unknown> {
    let token: string | undefined;
    let repaired = false;
    let retried = false;
    let registration: string | undefined;
    let previous = list && !list.cursor ? this.previous : undefined;
    try {
      for (;;) {
        authority.assertCurrent();
        const { ids: projects, scope } = await authority.projects(projectId);
        if (projectId !== undefined && !projects.includes(projectId)) throw denied();
        const selected = focus ? [projectId!] : projects;
        const hint =
          previous && previous.scope === scope && previous.project === projectId
            ? previous.inventory
            : undefined;
        previous = undefined;
        const inventory =
          hint ??
          (await this.deps.request({
            kind: "inventory",
            projects: selected,
            sessionId: focus?.sessionId ?? change?.input.sessionId,
          }));
        if (inventory?.kind !== "inventory") throw busy();
        const views: DirectoryView[] = [];
        const guards: (() => void)[] = [];
        const model =
          change?.method === "updateSettings" ? (change.input.model ?? undefined) : undefined;
        for (const row of inventory.rows) {
          authority.assertCurrent();
          if (
            focus &&
            (row.sessionId !== focus.sessionId ||
              row.projectId !== projectId ||
              row.incarnation !== focus.coverage)
          )
            throw denied();
          const grant = await authority.authorize(row, !!change, model);
          if (!grant) continue;
          if (change) {
            registration ??= row.incarnation;
            if (registration !== row.incarnation) throw denied();
          }
          views.push(grant.view);
          guards.push(grant.assertCurrent);
        }
        const check = async () => {
          if ((await authority.projects(projectId)).scope !== scope) throw denied();
          authority.assertCurrent();
          for (const guard of guards) guard();
        };
        await check();
        const view = views[0];
        if ((change || focus) && (!view || views.length !== 1)) throw denied();
        const result = await this.deps.request(
          change
            ? {
                kind: "write",
                view: view!,
                change,
                principal: authority.principal,
                token,
                permit: authority.permit,
              }
            : {
                kind: "snapshot",
                projects: selected,
                views,
                scope,
                list,
                single: focus?.sessionId,
                versions: inventory.versions,
                ...(hint && { completeInventory: true }),
              },
        );
        if (result?.kind === "release") token = result.token;
        await check();
        switch (result?.kind) {
          case "release":
            if (!view || change?.method !== "updateMeta") throw denied();
            if (change.input.archived) await authority.release(view);
            continue; // Reacquire the workspace after release.
          case "dirty":
            if (repaired) throw busy();
            repaired = true;
            if (hint) previous = this.previous;
            await this.deps.repair(result.ids);
            continue;
          case "changed":
            if (hint) {
              this.previous = undefined;
              continue;
            }
            if (!list?.cursor && !retried) {
              retried = true;
              continue;
            }
            throw new DirectoryError(sessionDirectoryChanged, "目录已变化，请重新读取");
          case "conflict":
            throw new DirectoryError(sessionInputConflict, "操作标识已用于另一项修改");
          case "invalid":
            throw invalid();
          case "denied":
            throw denied();
          case "single":
            return result;
          case "snapshot":
            return result.snapshot;
          case "result":
            if (
              list &&
              !list.cursor &&
              views.length === inventory.rows.length &&
              views.length <= 64
            )
              this.previous = { scope, project: list.projectId, inventory };
            token = undefined;
            if (change && projectId !== undefined) {
              for (const notify of listeners.get(change.input.hostId) ?? []) notify(projectId);
              this.deps.changed?.(change.input.sessionId);
            }
            return result.result;
          default:
            throw busy();
        }
      }
    } finally {
      if (token) await this.deps.request({ kind: "cancel", token });
    }
  }
}
