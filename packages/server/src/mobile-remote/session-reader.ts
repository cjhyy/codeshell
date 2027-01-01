import {
  mobilePrepareInputAttachments,
  isSessionSubscriptionMethod,
  mobileReadWorkspaceFile,
  sessionAccessRevoked,
  type SessionNegotiation,
  sessionUpgradeRequired,
  type MobileSessionReadReply,
  sessionPayload,
} from "@cjhyy/code-shell-core/session-v2";
import {
  fitsSessionOpen,
  fitsSessionChanges,
  directoryMethods,
  DirectoryError,
  SessionDirectorySubscriptions,
} from "@cjhyy/code-shell-host/session-v2";
import { MobileSessionStream, mobileOffer } from "./session-live-reader.js";
import type { RemoteHostManagerOptions } from "./remote-host-manager.js";

export type SessionReader = {
  lifetime: AbortController;
  pending: Set<string>;
  stream?: MobileSessionStream;
  session: SessionNegotiation;
  modernRooms: boolean;
  directory?: SessionDirectorySubscriptions;
  writes?: AbortController;
};
export async function readMobileSession(
  host: {
    device: () => string | undefined;
    viewer: () => string | undefined;
    reader: () => SessionReader | undefined;
    service: RemoteHostManagerOptions["sessionRead"];
    hostId?: string;
    relay: boolean;
    trusts: (id: string) => boolean;
    isTrustedDevice: (id: string) => boolean;
    backlogged: () => boolean;
    send: (payload: string, drained?: () => void) => boolean;
    checkSessionHost: () => Promise<void>;
    invalidate: () => void;
  },
  event: Extract<import("./types.js").MobileClientEvent, { type: "session.v2.read" }>,
): Promise<void> {
  const deviceId = host.device();
  const viewer = host.viewer();
  if (!deviceId || !viewer) return;
  const reply = (response: MobileSessionReadReply) => {
    if (host.device() === deviceId && host.viewer() === viewer)
      return host.send(
        JSON.stringify({ type: "session.v2.reply", requestId: event.requestId, ...response }),
      );
  };
  const refuse = (code: number, message: string) => {
    reply({ error: { code, message } });
  };
  const stillTrusted = () => {
    try {
      if (host.trusts(deviceId)) return true;
      refuse(sessionAccessRevoked, "Device authorization expired");
    } catch {
      // Not a revocation: the phone keeps what it shows and may ask again.
      refuse(-32603, "Trusted device store is unavailable");
    }
    return false;
  };
  if (!stillTrusted()) return;
  const service = host.service;
  if (!service || !host.hostId) {
    refuse(sessionUpgradeRequired, "Upgrade the phone and Host to matching versions");
    return;
  }
  const reader = host.reader();
  const { method, params } = event;
  if (!reader || (!reader.session.version && method !== "initialize")) {
    refuse(-32600, "Initialize the session reader first");
    return;
  }
  if (reader.pending.has(event.requestId)) return;
  if (reader.pending.size >= 8) {
    refuse(-32012, "Session reader is busy");
    return;
  }
  const { session } = reader;
  // A phone uses a device-bound selection to authorize its first input.
  // Never expose the workbench draft lifecycle through this transport.
  const viewCommand =
    method === "session-v2/sessions/resolveWriter" ||
    method === "session-v2/sessions/openQuickChat" ||
    method === "session-v2/sessions/closeQuickChat" ||
    method === "session-v2/sessions/stop" ||
    method === "session-v2/sessions/inputCapabilities";
  const viewGrant = viewCommand && session.readGrant("session-v2/sessions/open");
  // Desktop controls cannot travel over the phone read channel. The
  // authenticated event path binds the viewer and device before dispatch.
  if (
    method === "session-v2/sessions/runtimeCapabilities" ||
    method === "session-v2/sessions/control" ||
    method === "session-v2/sessions/prepareDraft" ||
    method === "session-v2/sessions/discardDraft" ||
    (viewCommand && !viewGrant)
  )
    return refuse(-32601, "Session method not available");
  const mobileOnly = method === mobilePrepareInputAttachments || method === mobileReadWorkspaceFile;
  if (method !== "initialize" && !mobileOnly && !session.methodAvailable(method)) {
    refuse(-32601, "Session method not available");
    return;
  }
  reader.pending.add(event.requestId);
  try {
    const finish = method === "initialize" ? session.begin(params) : undefined;
    const readMethod = method === mobileReadWorkspaceFile ? "session-v2/items/read" : method;
    const grant = session.readGrant(readMethod);
    if (method === mobileReadWorkspaceFile && !grant)
      return refuse(-32601, "Session method not available");
    const version = session.version;
    const push = !!service.directorySnapshot && !host.relay;
    const sessionPush = !!service.openLive && !host.relay;
    if (isSessionSubscriptionMethod(method)) {
      if (!reader.stream || !sessionPush) return refuse(-32601, "Session push unavailable");
      await reader.stream.handle(method, params, reply);
      return;
    }
    const write =
      method === directoryMethods.settings ||
      method === directoryMethods.meta ||
      method === directoryMethods.queue ||
      method === "session-v2/sessions/resolveWriter";
    const signal = write
      ? AbortSignal.any([reader.lifetime.signal, (reader.writes ??= new AbortController()).signal])
      : reader.lifetime.signal;
    const delivered =
      method === directoryMethods.list && version ? reader.directory?.captureList() : undefined;
    let response: MobileSessionReadReply;
    if (method === directoryMethods.subscribe || method === directoryMethods.unsubscribe) {
      if (!reader.directory) return refuse(-32601, "Session push unavailable");
      response = { result: await reader.directory.handle(method, params) };
    } else {
      response = await service.read(
        {
          deviceId,
          viewerId: viewer,
          method,
          params,
          ...(method === "initialize"
            ? { push, ...(sessionPush && { sessionPush }) }
            : // One set of methods inside the Host. A newer version only adds fields
              // to what this connection is sent; see `sessionPayload`.
              { sessionVersion: version && 3 }),
        },
        signal,
      );
    }
    if (reader.lifetime.signal.aborted) return;
    if (!stillTrusted()) return;
    if ("error" in response && response.error.code === sessionAccessRevoked)
      void host.checkSessionHost();
    if (
      !finish &&
      method !== mobilePrepareInputAttachments &&
      (session.version !== version ||
        session.readGrant(readMethod) !== grant ||
        (viewGrant && session.readGrant("session-v2/sessions/open") !== viewGrant))
    ) {
      refuse(-32601, "Session method not available");
      return;
    }
    if ("result" in response) {
      if (finish) response = { result: mobileOffer(response.result, push, sessionPush) };
      if (finish && !finish(response.result, host.hostId)) {
        refuse(-32600, "Session initialization superseded");
        return;
      }
      if (finish) {
        reader.stream?.close();
        reader.stream = session.version
          ? new MobileSessionStream({
              identity: { hostId: host.hostId, deviceId, viewerId: viewer },
              session,
              open: sessionPush ? service.openLive : undefined,
              current: () =>
                host.reader() === reader &&
                host.viewer() === viewer &&
                host.isTrustedDevice(deviceId),
              retireDirectory: () => reader.directory?.close(),
              backlogged: host.backlogged,
              write: (line, drained) => host.send(line, drained),
            })
          : undefined;
        if (!session.version || !session.readGrant(directoryMethods.settings)) {
          reader.writes?.abort();
          reader.writes = undefined;
        }
        if (!push || !session.readGrant(directoryMethods.subscribe)) {
          reader.directory?.close();
          reader.directory = undefined;
        } else if (!reader.directory) {
          reader.directory = new SessionDirectorySubscriptions({
            hostId: host.hostId,
            current: () =>
              !reader.lifetime.signal.aborted &&
              host.viewer() === viewer &&
              !!session.readGrant(directoryMethods.subscribe) &&
              host.isTrustedDevice(deviceId),
            snapshot: (projectId) =>
              service.directorySnapshot!(
                { deviceId, viewerId: viewer, projectId },
                reader.lifetime.signal,
              ),
            send: (notice) => reader.stream?.send(notice) ?? false,
          });
        }
      }
      if (!finish && !mobileOnly && !session.acceptsResult(method, response.result, grant)) {
        refuse(-32601, "Session method not available");
        return;
      }
      if (!finish && !mobileOnly)
        response = { ...response, result: sessionPayload(session.version, response.result) };
    }
    if (
      (method === "session-v2/sessions/open" || method === "session-v2/sessions/changes") &&
      "result" in response
    ) {
      const envelope =
        Buffer.byteLength(
          JSON.stringify({ type: "session.v2.reply", requestId: event.requestId, result: null }),
        ) - 4;
      if (
        Object.keys(response).length !== 1 ||
        !(method === "session-v2/sessions/open" ? fitsSessionOpen : fitsSessionChanges)(
          params,
          response.result,
          envelope,
        )
      )
        return refuse(-32603, "Invalid session page");
    }
    if (write && "result" in response) {
      // The write may have committed in a different process. Signal only,
      // then let each viewer capture its own grants and visible rows.
      host.invalidate();
    }
    if (reply(response) && "result" in response)
      delivered?.(response.result as Parameters<SessionDirectorySubscriptions["listed"]>[0]);
  } catch (error) {
    if (error instanceof DirectoryError) return refuse(error.code, error.message);
    if (!reader.lifetime.signal.aborted) refuse(-32603, "Session read failed");
  } finally {
    reader.pending.delete(event.requestId);
  }
}
