import type {
  LinkAuthorization,
  LinkAuthorizationResponse,
  LinkConnectionInput,
  LinkOperationContext,
  LinkService,
} from "@cjhyy/code-shell-server/links";
import type {
  NativeLinkAuthorizationInput,
  NativeLinkAuthorizationWindow,
} from "./remote-link-manager.js";

interface Flow {
  ownerId: string;
  requestId: string;
  jobId?: string;
  cancelled: boolean;
  finished: boolean;
  completing: boolean;
  opening: boolean;
  /** The native callback's whole completion, including work after the grant commits. */
  completion?: Promise<boolean>;
  context: LinkOperationContext;
  window?: NativeLinkAuthorizationWindow;
  timer?: ReturnType<typeof setTimeout>;
  abort: AbortController;
}

/** Native platform adapter. Authorization state and persistence remain in the shared Host service. */
export function createNativeLinkAuthorizationManager(options: {
  service: LinkService;
  open: (
    input: NativeLinkAuthorizationInput,
  ) => NativeLinkAuthorizationWindow | Promise<NativeLinkAuthorizationWindow>;
  onConnected?: () => void | Promise<void>;
}) {
  const service = options.service;
  const flows = new Map<string, Flow>();
  const cancelled = new Map<string, { ownerId: string; expiresAt: number }>();
  let closed = false;
  const validId = (id: string) => typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
  const find = (id: string) =>
    flows.get(id) ?? [...flows.values()].find((flow) => flow.jobId === id);
  function finish(flow: Flow) {
    if (flow.finished) return;
    flow.finished = true;
    flows.delete(flow.requestId);
    clearTimeout(flow.timer);
    flow.abort.abort();
    flow.window?.close();
  }
  function cancelFlow(context: LinkOperationContext, flow: Flow) {
    flow.cancelled = true;
    if (flow.jobId) void service.cancelAuthorization(context, flow.jobId).catch(() => {});
    finish(flow);
  }
  /** Resolves when an in-flight callback settles, or once its flow is aborted. */
  function callbackSettled(flow: Flow): Promise<unknown> | undefined {
    if (!flow.completion || flow.abort.signal.aborted) return undefined;
    return Promise.race([
      flow.completion,
      new Promise((resolve) =>
        flow.abort.signal.addEventListener("abort", resolve, { once: true }),
      ),
    ]);
  }
  function guarded(flow: Flow): LinkOperationContext {
    return {
      ownerId: flow.ownerId,
      authorize: () => !closed && !flow.finished && !flow.cancelled && flow.context.authorize(),
      signal: flow.abort.signal,
    };
  }
  async function launch(
    context: LinkOperationContext,
    flow: Flow,
    job: LinkAuthorization,
    navigationUrl?: string,
  ) {
    if (job.step?.kind !== "redirect") throw new Error("找不到这个授权任务。");
    if (flow.opening || flow.window) throw new Error("请先完成或取消当前授权。");
    await service.assertAuthorized(guarded(flow));
    if (flow.finished || flow.cancelled || closed) throw new Error("授权窗口已关闭。");
    // Reserve dispatch before the external browser adapter can yield.
    if (flow.opening || flow.window) throw new Error("请先完成或取消当前授权。");
    flow.opening = true;
    const authorization = new URL(job.step.authorizationUrl);
    try {
      if (await service.openHostAuthorization(guarded(flow), job.id)) return;
      const catalog = await service.snapshotAsync();
      await service.assertAuthorized(guarded(flow));
      flow.abort.signal.throwIfAborted();
      flow.window = await options.open({
        authorizationUrl: authorization.href,
        ...(navigationUrl ? { navigationUrl } : {}),
        redirectUri: authorization.searchParams.get("redirect_uri")!,
        expiresAt: job.expiresAt ?? job.step.expiresAt,
        signal: flow.abort.signal,
        providerName: catalog.providers.find((provider) => provider.id === job.providerId)
          ?.displayName,
        onCancel: () => {
          if (!flow.finished) cancelFlow(context, flow);
        },
        onCallback: (url) => {
          if (flow.finished || flow.completing) return false;
          flow.completing = true;
          flow.completion = complete(url);
          return flow.completion;
        },
      });
      if (flow.finished) flow.window.close();
    } finally {
      flow.opening = false;
    }
    async function complete(url: string): Promise<boolean> {
      try {
        const result = await service.completeRemoteAuth(guarded(flow), job.id, url);
        try {
          if (result.state === "connected" && !flow.finished && (await guarded(flow).authorize()))
            await options.onConnected?.();
        } catch {
          /* Focus failure cannot change an adopted connection. */
        }
        return result.state === "connected";
      } catch {
        return false;
      } finally {
        finish(flow);
      }
    }
  }
  return {
    async start(
      context: LinkOperationContext,
      requestId: string,
      input: LinkConnectionInput,
      authModeId: string,
      deferBrowser = false,
    ): Promise<LinkAuthorization> {
      if (!validId(requestId)) throw new Error("授权请求标识无效。");
      await service.assertAuthorized(context);
      if (closed) throw new Error("授权窗口已关闭。");
      for (const [id, value] of cancelled) if (value.expiresAt <= Date.now()) cancelled.delete(id);
      if (cancelled.get(requestId)?.ownerId === context.ownerId)
        return {
          id: requestId,
          providerId: input.providerId,
          methodId: input.methodId,
          authModeId,
          state: "cancelled",
        };
      if (
        flows.has(requestId) ||
        [...flows.values()].some((flow) => flow.ownerId === context.ownerId)
      )
        throw new Error("请先完成或取消当前授权。");
      const flow: Flow = {
        requestId,
        ownerId: context.ownerId,
        cancelled: false,
        finished: false,
        completing: false,
        opening: false,
        context,
        abort: new AbortController(),
      };
      flows.set(requestId, flow);
      try {
        const job = await service.startAuthorization(guarded(flow), input, authModeId);
        flow.jobId = job.id;
        if (flow.cancelled || flow.finished || closed) {
          await service.cancelAuthorization(context, job.id).catch(() => {});
          return {
            ...job,
            state: "cancelled",
            step: undefined,
            prompt: undefined,
            redirect: undefined,
          };
        }
        if (job.expiresAt) {
          flow.timer = setTimeout(
            () => {
              void service
                .authorization(context, job.id)
                .catch(() => {})
                .finally(() => finish(flow));
            },
            Math.max(1, Date.parse(job.expiresAt) - Date.now()),
          );
          flow.timer.unref?.();
        }
        if (job.step?.kind === "redirect" && !deferBrowser) await launch(context, flow, job);
        return flow.finished ? await service.authorization(context, job.id) : job;
      } catch (error) {
        const interrupted = flow.finished || flow.cancelled || closed;
        cancelFlow(context, flow);
        if (interrupted) {
          if (flow.jobId) {
            try {
              return await service.authorization(context, flow.jobId);
            } catch {
              /* Owner closed. */
            }
          }
          return {
            id: flow.jobId ?? requestId,
            providerId: input.providerId,
            methodId: input.methodId,
            authModeId,
            state: "cancelled",
          };
        }
        throw error;
      }
    },
    async prepare(
      context: LinkOperationContext,
      requestId: string,
      input: LinkConnectionInput,
      authModeId: string,
    ): Promise<LinkAuthorization> {
      return this.start(context, requestId, input, authModeId, true);
    },
    async resume(context: LinkOperationContext, id: string, navigationUrl: string) {
      await service.assertAuthorized(context);
      const flow = find(id);
      if (!flow || flow.ownerId !== context.ownerId || flow.finished)
        throw new Error("找不到这个授权任务。");
      const job = await service.authorization(guarded(flow), flow.jobId!);
      if (job.state !== "pending" || job.step?.kind !== "redirect")
        throw new Error("找不到这个授权任务。");
      try {
        let target: URL;
        try {
          target = new URL(navigationUrl);
        } catch {
          throw new Error("Link 授权地址无效。");
        }
        if (
          navigationUrl.length > 2048 ||
          target.origin !== new URL(job.step.authorizationUrl).origin ||
          target.pathname !== "/oauth/account-link/claim" ||
          target.username ||
          target.password ||
          target.hash ||
          [...target.searchParams.keys()].length !== 1 ||
          !/^[A-Za-z0-9_-]{43}$/.test(target.searchParams.get("ticket") ?? "")
        )
          throw new Error("Link 授权地址无效。");
        await launch(context, flow, job, target.href);
        return flow.finished ? await service.authorization(context, job.id) : job;
      } catch (error) {
        cancelFlow(context, flow);
        throw error;
      }
    },
    async get(context: LinkOperationContext, id: string) {
      const result = await service.authorization(context, id);
      const flow = find(id);
      if (flow?.ownerId === context.ownerId && result.state !== "pending") {
        // A grant commits before its callback finishes revoking the previous
        // one, and that callback may start while this read is still in flight.
        // Never finish the flow (or let the caller close the service) under it:
        // the callback finishes and notifies once it settles, or on abort.
        if (flow.completing) {
          await callbackSettled(flow);
          return result;
        }
        try {
          if (result.state === "connected") await options.onConnected?.();
        } catch {
          /* Focus failure cannot change an adopted connection. */
        }
        finish(flow);
      }
      return result;
    },
    async respond(context: LinkOperationContext, id: string, response: LinkAuthorizationResponse) {
      const result = await service.respondAuthorization(context, id, response);
      const flow = find(id);
      if (flow?.ownerId === context.ownerId && result.state !== "pending") finish(flow);
      return result;
    },
    async cancel(context: LinkOperationContext, id: string) {
      await service.assertAuthorized(context);
      if (!validId(id)) throw new Error("授权请求标识无效。");
      const flow = find(id);
      if (flow) {
        if (flow.ownerId !== context.ownerId) throw new Error("找不到这个授权任务。");
        flow.cancelled = true;
        if (flow.jobId) await service.cancelAuthorization(context, flow.jobId);
        finish(flow);
      } else {
        try {
          await service.cancelAuthorization(context, id);
        } catch (error) {
          if ((error as { code?: string }).code !== "not_found") throw error;
        }
        if (cancelled.size >= 64) cancelled.delete(cancelled.keys().next().value!);
        cancelled.set(id, { ownerId: context.ownerId, expiresAt: Date.now() + 600_000 });
      }
    },
    async open(context: LinkOperationContext, id: string) {
      await service.assertAuthorized(context);
      const flow = find(id);
      if (!flow || flow.ownerId !== context.ownerId || flow.finished) return false;
      if (!flow.window) return service.openHostAuthorization(guarded(flow), flow.jobId!);
      await flow.window.focus?.();
      return true;
    },
    cancelOwner(ownerId: string) {
      service.cancelOwner(ownerId);
      for (const flow of [...flows.values()])
        if (flow.ownerId === ownerId) {
          flow.cancelled = true;
          finish(flow);
        }
    },
    close() {
      closed = true;
      cancelled.clear();
      for (const flow of [...flows.values()]) {
        service.cancelOwner(flow.ownerId);
        flow.cancelled = true;
        finish(flow);
      }
    },
  };
}
