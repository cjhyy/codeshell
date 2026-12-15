import type { MobileClientEvent } from "@cjhyy/code-shell-server/mobile-remote";
import type { OrchestratorCtx } from "./handle-client-event.js";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  configuredTextModelSnapshot,
  reasoningControlFor,
  readConfiguredTextModelSource,
} from "@cjhyy/code-shell-core/internal";
import type { MobileExternalRuntimeCommands } from "./external-runtime-commands.js";
import { isBuiltinRuntimeId } from "../../shared/external-runtime-models.js";

type NativeAuthority = Awaited<ReturnType<MobileExternalRuntimeCommands["authorizeNative"]>>;

function readConfiguration(sessionId: string, cwd: string) {
  const state = new SessionManager().readSessionState(sessionId);
  return readConfiguredTextModelSource(cwd, state?.profileChoice ?? state?.workspaceProfile);
}

/** A missing profile or a restrictive ceiling cannot authorize the full selector. */
export function hasUnrestrictedComposerModes(sessionId: string, cwd: string) {
  const {
    profile: { name, profile },
  } = readConfiguration(sessionId, cwd);
  return (
    !name ||
    (!!profile && (!profile.permissionCeiling || profile.permissionCeiling === "bypassPermissions"))
  );
}

/** Resolves only a configured text connection; no endpoint or credential crosses the socket. */
export function prepareMobileNativeModel(
  sessionId: string,
  connectionId: string,
  authority: NativeAuthority,
  read: typeof readConfiguration = readConfiguration,
) {
  const snapshot = () => {
    authority.assertCurrent();
    return configuredTextModelSnapshot(connectionId, read(sessionId, authority.cwd));
  };
  const captured = snapshot();
  return {
    ...authority,
    configuredModel: { id: connectionId, expectedFingerprint: captured.fingerprint },
    nativeConnectionId: connectionId,
    workspaceProfile: captured.workspaceProfile,
    assertCurrent: () => {
      if (snapshot().fingerprint !== captured.fingerprint)
        throw new Error("会话或模型配置已更新，请核对选择后重新发送。");
    },
  };
}

/**
 * The state an external runtime clears when it takes a Session over
 * (`external-runtime-state.ts`), restored for the chosen native connection.
 */
export function persistMobileNativeModel(
  sessionId: string,
  connectionId: string,
  cwd: string,
  assertCurrent: () => void,
  read: typeof readConfiguration = readConfiguration,
  sessions: Pick<SessionManager, "updateSessionState"> = new SessionManager(),
) {
  const { llm } = configuredTextModelSnapshot(connectionId, read(sessionId, cwd));
  assertCurrent();
  sessions.updateSessionState(sessionId, {
    provider: llm.provider,
    model: llm.model,
    modelConnectionId: connectionId,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
}

/** A configured text ID is also a pool key. The effort contract belongs to
 * Core's model capabilities, never the parameter currently saved on the connection. */
export function mobileTurnModels(sessionId: string, cwd: string) {
  const source = readConfiguration(sessionId, cwd);
  const original = resolveReturnModel(sessionId, source);
  return (source.settings.modelConnections ?? [])
    .flatMap(({ id, tag, catalogId, model, paramValues }) => {
      if (tag !== "text" || !id || id.trim() !== id || id.length > 512 || /[\r\n\0]/.test(id))
        return [];
      try {
        const { llm, fingerprint, turnFingerprint, supportsTurnEffort } =
          configuredTextModelSnapshot(id, source);
        if (!supportsTurnEffort) return [];
        const control = reasoningControlFor(
          (llm.providerKind ?? llm.provider) as Parameters<typeof reasoningControlFor>[0],
          llm.model,
        );
        if (control.kind !== "effort" || !control.options.length) return [];
        const preset = source.catalog
          .find((item) => item.id === catalogId)
          ?.modelPresets?.find((item) => item.value === model);
        return [
          {
            id,
            label: preset?.label ?? model,
            efforts: control.options,
            ...(id === original.id &&
              llm.reasoning?.mode === "effort" &&
              llm.reasoning.effort === paramValues?.reasoning && {
                sessionEffort: control.options.find((option) => option === paramValues?.reasoning),
              }),
            fingerprint: [original, fingerprint],
            turnFingerprint,
          },
        ];
      } catch {
        return [];
      }
    })
    .slice(0, 128);
}

/** Project only selectable text connection IDs and names from this Session's configuration. */
export function listMobileNativeModels(
  sessionId: string,
  authority: Pick<NativeAuthority, "cwd" | "assertCurrent">,
  read: typeof readConfiguration = readConfiguration,
) {
  authority.assertCurrent();
  const source = read(sessionId, authority.cwd);
  const connections = (source.settings.modelConnections ?? []).flatMap((connection) => {
    if (connection.tag !== "text") return [];
    try {
      configuredTextModelSnapshot(connection.id, source);
    } catch {
      return [];
    }
    const provider = source.catalog.find((item) => item.id === connection.catalogId);
    const preset = provider?.modelPresets?.find((item) => item.value === connection.model);
    return [{ id: connection.id, label: preset?.label ?? connection.model }];
  });
  authority.assertCurrent();
  return { sessionId, connections };
}

export async function answerMobileModelCatalog(
  ctx: Pick<OrchestratorCtx, "remote" | "externalRuntimeModels" | "externalCommands">,
  event: Extract<MobileClientEvent, { type: "runtime.models" }> & {
    viewerId: string;
    deviceId: string;
  },
  read: typeof readConfiguration = readConfiguration,
) {
  const { viewerId, deviceId, sessionId, requestId } = event;
  const external = await Promise.resolve()
    .then(() => ctx.externalRuntimeModels?.() ?? [])
    .then(
      (models) => ({
        models: models.flatMap((row) =>
          !row.runtimeId && isBuiltinRuntimeId(row.kind) ? [{ ...row, kind: row.kind }] : [],
        ),
      }),
      () => ({ models: [], message: "暂时无法读取桌面的外部运行时模型。请稍后刷新。" }),
    );
  if (!ctx.remote.hasAuthenticatedViewer(viewerId, deviceId)) return;
  let nativeCatalog: ReturnType<typeof listMobileNativeModels> | undefined;
  if (sessionId && ctx.externalCommands) {
    try {
      // A selected Codex / Claude Code Session lists them too: picking one switches it.
      const authority = ctx.externalCommands.isExternal(sessionId, viewerId)
        ? ctx.externalCommands.captureSelectedAuthority(viewerId, deviceId, sessionId)
        : await ctx.externalCommands.authorizeNative(viewerId, deviceId, sessionId);
      nativeCatalog = listMobileNativeModels(sessionId, authority, read);
    } catch {
      // The external catalog is useful even when this Session's native authority changed.
    }
  }
  if (!ctx.remote.hasAuthenticatedViewer(viewerId, deviceId)) return;
  ctx.remote.sendToViewer(viewerId, {
    type: "runtime.models.ok",
    ...external,
    ...(requestId ? { requestId } : {}),
    ...(nativeCatalog ? { nativeCatalog } : {}),
  });
}

function resolveReturnModel(sessionId: string, source: ReturnType<typeof readConfiguration>) {
  const state = new SessionManager().readSessionState(sessionId);
  let id = state?.modelConnectionId;
  if (!id) {
    const fallback = source.settings.defaults?.text;
    if (!id && state?.model) {
      const candidates = (source.settings.modelConnections ?? []).filter((item) => {
        if (item.tag !== "text" || item.model !== state.model) return false;
        try {
          const { llm } = configuredTextModelSnapshot(item.id, source);
          return !state.provider || llm.provider === state.provider;
        } catch {
          return false;
        }
      });
      id =
        candidates.length === 1 ? candidates[0].id : candidates.find((c) => c.id === fallback)?.id;
    } else if (!id) id = fallback;
  }
  if (!id) throw Error("无法核对原会话模型，请先在桌面选择模型。");
  return { id, fingerprint: configuredTextModelSnapshot(id, source).fingerprint };
}
