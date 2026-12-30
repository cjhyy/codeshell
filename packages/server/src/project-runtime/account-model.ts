import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";

// An opaque capability for one running generation, never a provider key, account
// cookie or project login. Bind it to the existing per-project secret so that
// a control process restart does not invalidate a running container.
export function createProjectModelAccess() {
  function token(id: string, generation: number, key: string) {
    return createHmac("sha256", key)
      .update(JSON.stringify(["codeshell-project-model:v1", id, generation]))
      .digest("base64url");
  }
  return {
    matches(id: string, generation: number, key: string, bearer: string) {
      const expected = Buffer.from(token(id, generation, key));
      const supplied = Buffer.from(bearer);
      return supplied.length === expected.length && timingSafeEqual(supplied, expected);
    },
    settings(id: string, generation: number, key: string, origin: string) {
      // Low-priority, read-only managed settings. A project's own default still wins.
      const name = "codeshell-account";
      return {
        defaults: { text: name },
        credentials: [{ id: name, catalogId: "custom", apiKey: token(id, generation, key) }],
        modelConnections: [
          {
            id: name,
            catalogId: "custom",
            tag: "text",
            credentialId: name,
            model: name,
            baseUrl: origin + "/p/" + id + "/api/v1/account-model",
          },
        ],
      };
    },
  };
}

export type ProjectModelAccess = ReturnType<typeof createProjectModelAccess>;

export function projectBearer(req: IncomingMessage) {
  const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
  if (
    !token ||
    req.method !== "POST" ||
    req.headers.cookie !== undefined ||
    req.headers.origin !== undefined ||
    req.headers["sec-fetch-site"] !== undefined ||
    req.rawHeaders.filter((name, i) => i % 2 === 0 && name.toLowerCase() === "authorization")
      .length !== 1 ||
    req.headers["content-type"]?.split(";")[0] !== "application/json"
  )
    return;
  return token;
}

// Never reflect upstream errors, cookies, redirects or request headers to a worker.
export async function relayModelResponse(
  res: ServerResponse,
  response: Response,
  signal: AbortSignal,
) {
  const type = response.headers.get("content-type")?.split(";")[0];
  if (
    response.status !== 200 ||
    !response.body ||
    (type !== "application/json" && type !== "text/event-stream")
  ) {
    await response.body?.cancel();
    const status = [400, 401, 403, 409, 413, 429].includes(response.status) ? response.status : 502;
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(
      JSON.stringify({
        error: {
          message:
            status === 409 ? "请在账号中连接模型服务。" : "账号模型暂不可用，请检查模型设置。",
        },
      }),
    );
    return;
  }
  res.writeHead(200, {
    "content-type": type,
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  });
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      if ((bytes += value.length) > 16 * 1024 * 1024) throw new Error("Model response limit");
      if (!res.write(value)) await once(res, "drain", { signal });
    }
    res.end();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
