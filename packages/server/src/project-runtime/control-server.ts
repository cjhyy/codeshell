import { remoteLinkHostConfiguration } from "../links/remote-configuration.js";
import type { RemoteLinkConfiguration } from "@cjhyy/code-shell-core";
import { describeEnvironment } from "../environment-identity.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { extname } from "node:path";
import { createHubAuth } from "../hub/auth-http.js";
import { createCloudAccountAuth } from "./cloud-account-auth.js";
import { createCloudBrowserAuth } from "./cloud-browser-auth.js";
import { legacyProjectAuthority, type CloudAccountAuthority } from "./control-authority.js";
import { isDiskFull } from "./control-error.js";
import { resolveSafe } from "../mobile-remote/mobile-static.js";
import { contentTypeFor, WEB_APP_FRAME_POLICY } from "../static-files.js";
import { createDockerProjectProvider, resolveProjectRuntimeLimits } from "./docker-provider.js";
import { dispatchGitHubOneShot } from "./one-shot-github.js";
import { OneShotScheduler } from "./one-shot-scheduler.js";
import { OneShotTasks, type OneShotTaskConfig } from "./one-shot.js";
import { ProjectManager } from "./manager.js";
import { createProjectModelAccess } from "./account-model.js";
import { createProjectRuntimeProxy } from "./proxy.js";
import { ProjectRegistry, ProjectRegistryError } from "./registry.js";
import type { ProjectRuntimeProvider } from "./types.js";

export interface ProjectControlServerOptions {
  host: string;
  port: number;
  dataDir: string;
  publicOrigin?: string;
  remoteLink?: RemoteLinkConfiguration;
  staticRootDir?: string;
  runtimeImage?: string;
  oneShotTasks?: OneShotTaskConfig;
  /** Trusted operator configuration, never accepted from project requests. */
  runtimeSeccompProfile?: string;
  /** Administrator-owned runtime resources; project requests cannot override these. */
  runtimeLimits?: { memoryMb?: number; cpus?: number; pids?: number };
  /** Installation and per-account project quotas from trusted server configuration. */
  projectLimits?: {
    maxRunning?: number;
    maxRunningPerOwner?: number;
    maxProjectsPerOwner?: number;
  };
  /** Dependency injection for lifecycle/transport integration tests. */
  provider?: ProjectRuntimeProvider;
  /** Trusted fixed Account-origin verifier. Requires explicit offline ownership adoption. */
  accountAuthority?: CloudAccountAuthority;
  /** Explicit fresh-install multi-account browser workspaces; never adopts old owners. */
  accountMode?: "multi-account";
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? ""))
    throw new ProjectRegistryError(415, "请使用 JSON 提交。");
  let size = 0;
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAborted = () => onError(new ProjectRegistryError(400, "请求已中断。"));
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8192) {
        cleanup();
        request.resume();
        reject(new ProjectRegistryError(413, "请求过大。"));
      } else chunks.push(Buffer.from(chunk));
    };
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    /* Invalid JSON is a client error. */
  }
  throw new ProjectRegistryError(400, "请求格式无效。");
}

/** A small account/project gateway. It never creates a worker, executes tools or mounts cwd. */
export async function startProjectControlServer(options: ProjectControlServerOptions) {
  const runtimeLimits = resolveProjectRuntimeLimits(options.runtimeLimits);
  if (
    (options.accountMode !== undefined && options.accountMode !== "multi-account") ||
    (options.accountMode === "multi-account" &&
      (!options.accountAuthority || !options.publicOrigin))
  )
    throw new Error(
      "Multi-account Cloud requires an explicit fixed Account authority and public origin.",
    );
  const remoteLink = remoteLinkHostConfiguration(options.remoteLink, options.publicOrigin);
  // Any entry is a barrier, including dangling symlinks. Only ENOENT means absent;
  // permission/I/O failures must abort before registry or Hub initialization.
  try {
    lstatSync(join(options.dataDir, "restore-in-progress"));
    throw new Error("Cloud installation restore is incomplete; do not start this directory.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const registry = new ProjectRegistry(options.dataDir, Date.now, {
    ...(options.accountMode === "multi-account"
      ? { multiAccountOrigin: options.accountAuthority!.accountOrigin }
      : {}),
  });
  let proxy: ReturnType<typeof createProjectRuntimeProxy> | undefined;
  let manager: ProjectManager | undefined;
  let provider: ProjectRuntimeProvider | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  let shuttingDown = false;
  let tasks: OneShotTasks | undefined;
  let schedules: OneShotScheduler | undefined;
  try {
    if (options.oneShotTasks) {
      tasks = new OneShotTasks(
        join(options.dataDir, "one-shot-tasks"),
        registry.installationId,
        options.oneShotTasks,
      );
      await tasks.recover();
    }
    const onRevoke = (sessionId: string) => {
      if (shuttingDown) return;
      tasks?.revokeSession(sessionId);
      // Closes the transports at once. A runtime that cannot end this login is stopped
      // through onRevocationFailure below, and only that one.
      void proxy?.revokeOwner(sessionId).catch(() => {});
    };
    const binding = registry.accountBinding;
    const multiAccount = registry.multiAccount;
    if (
      !!(binding || multiAccount) !== !!options.accountAuthority ||
      ((binding || multiAccount) && !options.publicOrigin)
    )
      throw new Error(
        "Cloud account authority requires explicit matching ownership and public origin.",
      );
    const auth = multiAccount
      ? createCloudBrowserAuth({
          ...multiAccount,
          installationId: registry.installationId,
          publicOrigin: options.publicOrigin!,
          authority: options.accountAuthority!,
          ownerForAccount: (origin, id) => registry.ensureAccountOwner(origin, id),
          onRevoke,
        })
      : binding
        ? createCloudAccountAuth({
            binding,
            installationId: registry.installationId,
            publicOrigin: options.publicOrigin!,
            authority: options.accountAuthority!,
            onRevoke,
          })
        : legacyProjectAuthority(
            await createHubAuth({
              dataDir: options.dataDir,
              publicOrigin: options.publicOrigin,
              onRevoke,
            }),
          );
    const projectModel =
      multiAccount && options.accountAuthority?.projectModel
        ? createProjectModelAccess()
        : undefined;
    let listeningOrigin = "";
    const publicOrigin = () => options.publicOrigin ?? listeningOrigin;
    provider =
      options.provider ??
      createDockerProjectProvider({
        installationId: registry.installationId,
        dataDir: options.dataDir,
        image: options.runtimeImage,
        limits: runtimeLimits,
        projectModel,
        seccompProfile: options.runtimeSeccompProfile,
        remoteLink,
      });
    manager = new ProjectManager({
      maxRunning: options.projectLimits?.maxRunning,
      maxRunningPerOwner: options.projectLimits?.maxRunningPerOwner,
      maxProjectsPerOwner: options.projectLimits?.maxProjectsPerOwner,
      registry,
      provider,
      publicOrigin,
      isSessionActive: (session) => auth.isActive(session),
      ...(binding || multiAccount
        ? {
            revalidateSession: (session: import("./control-authority.js").ProjectControlSession) =>
              auth.revalidate(session),
          }
        : {}),
      revokeProject: async (id) => {
        await proxy?.revokeProject(id);
      },
      runtimeStopped: (id, generation) => proxy?.runtimeStopped(id, generation),
    });
    const projects = manager;
    proxy = createProjectRuntimeProxy({
      projectModel,
      auth,
      publicOrigin,
      resolveTarget: (id, session) => projects.resolveTarget(session, id),
      onRevocationFailure: (id) => {
        // Ordered shutdown below owns termination of every runtime. Do not
        // launch background cleanup that could outlive registry ownership.
        if (shuttingDown) return;
        void projects.stopAfterRevocationFailure(id).catch(() => {
          console.error(
            "[project-control] could not confirm project termination after runtime revocation failed.",
          );
        });
      },
    });
    const transport = proxy;
    await projects.reconcile();

    const handle = async (request: IncomingMessage, response: ServerResponse) => {
      if (shuttingDown) throw new ProjectRegistryError(503, "项目服务正在关闭。");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "no-referrer");
      const url = new URL(request.url ?? "/", "http://localhost");
      const pathname = url.pathname;
      if (pathname === "/health" && request.method === "GET") {
        json(response, 200, { status: "ok", mode: "project-sandbox", runtime: "docker" });
        return;
      }
      const github = options.oneShotTasks?.github;
      if (pathname === "/api/v1/one-shot-webhooks/github" && github && tasks) {
        if (url.search || request.method !== "POST")
          throw new ProjectRegistryError(405, "Invalid GitHub webhook request");
        const receipt = await dispatchGitHubOneShot(request, github, tasks);
        if (receipt) json(response, 202, { id: receipt.id, state: receipt.state });
        else {
          response.writeHead(204, { "Cache-Control": "no-store" });
          response.end();
        }
        return;
      }
      if (await auth.handle(request, response)) return;
      if (await transport.handle(request, response)) return;
      if (
        pathname === "/api/v1/environment" ||
        (multiAccount && pathname === "/api/v1/cloud-browser/environment")
      ) {
        if (pathname === "/api/v1/cloud-browser/environment" && url.search)
          throw new ProjectRegistryError(400, "环境请求参数无效。");
        if (!auth.isOriginAllowed(request)) throw new ProjectRegistryError(403, "请求来源无效。");
        if (!(await auth.authenticate(request))) throw new ProjectRegistryError(401, "请先登录。");
        if (request.method !== "GET") throw new ProjectRegistryError(405, "请求方法无效。");
        json(response, 200, describeEnvironment(registry.installationId, "project-host"));
        return;
      }
      if (pathname.startsWith("/api/v1/one-shot-fork/") && tasks && auth.sandboxForkAdmission) {
        const admission = auth.sandboxForkAdmission;
        if (url.search || !admission.allows(request))
          throw new ProjectRegistryError(403, "Invalid native sandbox fork origin");
        if (pathname === "/api/v1/one-shot-fork/capabilities" && request.method === "GET") {
          json(response, 200, {
            version: 1,
            mode: "sandbox-fork",
            cloudOrigin: publicOrigin(),
            accountOrigin: options.accountAuthority!.accountOrigin,
            installationId: registry.installationId,
          });
          return;
        }
        const target = /^\/api\/v1\/one-shot-fork\/tasks\/([a-f0-9-]{36})$/.exec(pathname);
        if (request.method !== "POST" || (!target && pathname !== "/api/v1/one-shot-fork/access"))
          throw new ProjectRegistryError(404, "Native sandbox fork route not found");
        const { ticket, ...body } = await readBody(request);
        const grant = await admission.redeem(ticket);
        if (!tasks.allowed(grant.owner))
          throw new ProjectRegistryError(403, "Sandbox tasks are unavailable for this account");
        if (!target && Object.keys(body).length === 0) {
          json(response, 200, { oneShotTasks: true });
          return;
        }
        if (!target || !body.fork)
          throw new ProjectRegistryError(400, "Native sandbox submission requires fork provenance");
        const task = await tasks.start(grant.owner, target[1]!, body, grant.revalidate);
        json(response, 202, { task });
        return;
      }
      const taskRoute = /^\/api\/v1\/one-shot-tasks\/([^/]+)(\/cancel)?$/.exec(pathname);
      if ((taskRoute || pathname === "/api/v1/one-shot-tasks") && tasks) {
        if (url.search) throw new ProjectRegistryError(400, "Unexpected task query");
        if (!auth.isOriginAllowed(request))
          throw new ProjectRegistryError(403, "Invalid request origin");
        const session = await auth.authenticate(request);
        if (!session) throw new ProjectRegistryError(401, "Sign in first");
        await auth.revalidate(session);
        const owner = "kind" in session ? session.ownerId : session.username;
        if (request.method === "GET" && !taskRoute) {
          json(response, 200, { tasks: await tasks.list(owner) });
          return;
        }
        if (!taskRoute) throw new ProjectRegistryError(405, "Invalid task method");
        const id = taskRoute[1]!;
        if (request.method === "GET" && !taskRoute[2]) {
          json(response, 200, { task: await tasks.get(owner, id) });
          return;
        }
        if (request.method === "POST" && taskRoute[2]) {
          json(response, 200, { task: await tasks.cancel(owner, id) });
          return;
        }
        if (request.method === "POST" && !taskRoute[2]) {
          const body = await readBody(request);
          if (body.fork !== undefined && (!("kind" in session) || auth.sandboxForkAdmission))
            throw new ProjectRegistryError(403, "Sandbox forks require native account access");
          const task = await tasks.start(
            owner,
            id,
            body,
            () => auth.revalidate(session),
            session.id,
          );
          json(response, 202, { task });
          return;
        }
        throw new ProjectRegistryError(405, "Invalid task method");
      }
      if (pathname === "/api/v1/projects" || pathname.startsWith("/api/v1/projects/")) {
        if (!auth.isOriginAllowed(request)) throw new ProjectRegistryError(403, "请求来源无效。");
        const session = await auth.authenticate(request);
        if (!session) throw new ProjectRegistryError(401, "请先登录。");
        if (url.search) throw new ProjectRegistryError(400, "项目请求参数无效。");
        if (pathname === "/api/v1/projects" && request.method === "GET") {
          const availability = await provider!.availability();
          await auth.revalidate(session);
          json(response, 200, {
            runtime: "docker",
            ...availability,
            projects: projects.list(session),
            ...(tasks?.allowed("kind" in session ? session.ownerId : session.username)
              ? { oneShotTasks: true }
              : {}),
          });
          return;
        }
        if (pathname === "/api/v1/projects" && request.method === "POST") {
          const body = await readBody(request);
          if (Object.keys(body).some((key) => key !== "name"))
            throw new ProjectRegistryError(400, "仅支持设置项目名称。");
          await auth.revalidate(session);
          json(response, 201, { project: projects.create(session, body.name) });
          return;
        }
        const match = /^\/api\/v1\/projects\/([a-f0-9-]{36})(?:\/(start|stop|open))?$/.exec(
          pathname,
        );
        if (match && request.method === "GET" && !match[2]) {
          json(response, 200, { project: projects.get(session, match[1]!) });
          return;
        }
        if (match?.[2] && request.method === "POST") {
          const body = await readBody(request);
          if (Object.keys(body).length)
            throw new ProjectRegistryError(400, "启动和停止不接受额外参数。");
          if (match[2] === "open") {
            await projects.resolveTarget(session, match[1]!);
            json(response, 200, {
              project: projects.get(session, match[1]!),
              url: `${publicOrigin()}/?project=${match[1]!}`,
            });
            return;
          }
          const project =
            match[2] === "start"
              ? await projects.start(session, match[1]!)
              : await projects.stop(session, match[1]!);
          json(response, 200, { project });
          return;
        }
        throw new ProjectRegistryError(404, "找不到项目接口。");
      }
      if (pathname.startsWith("/api/") || pathname.startsWith("/p/") || pathname === "/ws") {
        throw new ProjectRegistryError(404, "请先选择并启动项目。");
      }
      if (request.method !== "GET" && request.method !== "HEAD")
        throw new ProjectRegistryError(405, "仅支持读取网页。");
      const root = options.staticRootDir;
      if (!root) throw new ProjectRegistryError(404, "请先构建 Web 应用。");
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        throw new ProjectRegistryError(400, "地址无效。");
      }
      let file = resolveSafe(root, decoded.replace(/^\//, ""));
      if (!file && request.headers.accept?.includes("text/html"))
        file = resolveSafe(root, "index.html");
      if (!file) throw new ProjectRegistryError(404, "找不到网页资源。");
      const bytes = readFileSync(file);
      response.writeHead(200, {
        "Content-Type": contentTypeFor(extname(file)),
        "Content-Length": bytes.length,
        "Cache-Control": "no-cache",
        "Content-Security-Policy":
          WEB_APP_FRAME_POLICY + (multiAccount ? "; frame-ancestors 'none'" : ""),
      });
      response.end(request.method === "HEAD" ? undefined : bytes);
    };
    server = createServer((request, response) => {
      void handle(request, response).catch((error) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        const failure =
          error instanceof ProjectRegistryError
            ? error
            : isDiskFull(error)
              ? new ProjectRegistryError(507, "服务器磁盘已满，请清理空间后重试。")
              : new ProjectRegistryError(503, "项目服务暂不可用，请稍后重试。");
        json(response, failure.status, { error: failure.message });
      });
    });
    server.requestTimeout = 180000;
    server.headersTimeout = 10000;
    server.on("upgrade", (request, socket, head) => {
      if (shuttingDown) {
        socket.destroy();
        return;
      }
      void transport
        .handleUpgrade(request, socket, head)
        .then((handled) => {
          if (!handled) socket.destroy();
        })
        .catch(() => socket.destroy());
    });
    const listener = server;
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(options.port, options.host, () => {
        listener.off("error", reject);
        resolve();
      });
    });
    const address = listener.address();
    if (!address || typeof address === "string")
      throw new Error("Missing project listener address");
    const host = ["0.0.0.0", "::"].includes(options.host) ? "127.0.0.1" : options.host;
    listeningOrigin = `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
    if (tasks && options.oneShotTasks?.schedules?.length) {
      schedules = new OneShotScheduler(options.oneShotTasks.schedules, tasks);
      schedules.start();
    }
    let closing: Promise<void> | undefined;
    return {
      url: listeningOrigin,
      port: address.port,
      bootstrapToken: auth.bootstrapToken,
      generatedPasscode: undefined,
      close(): Promise<void> {
        return (closing ??= (async () => {
          shuttingDown = true;
          const stopped = new Promise<void>((resolve) => listener.close(() => resolve()));
          try {
            // Revoke streams and inner sessions before stopping their servers.
            // If logout is unreachable, confirmed runtime termination is the
            // fallback; a real stop failure must still reject close().
            auth.close?.();
            await transport.close().catch(() => {});
            // Stopping needs the registry's lock, so release it only after all of them settled.
            const results = await Promise.allSettled([
              projects.close(),
              schedules?.close(),
              tasks?.close(),
            ]);
            const failure = results.find((result) => result.status === "rejected");
            if (failure?.status === "rejected") throw failure.reason;
          } finally {
            listener.closeAllConnections();
            try {
              await stopped;
            } finally {
              registry.close();
            }
          }
        })());
      },
    };
  } catch (error) {
    shuttingDown = true;
    server?.close();
    server?.closeAllConnections();
    try {
      await proxy?.close().catch(() => {});
      await schedules?.close().catch(() => {});
      await tasks?.close().catch(() => {});
      await (manager ? manager.close() : provider?.close())?.catch(() => {});
    } finally {
      registry.close();
    }
    throw error;
  }
}
