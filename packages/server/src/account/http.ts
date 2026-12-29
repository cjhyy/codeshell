import { PREFERENCE_PATH, validContextRevision } from "@cjhyy/code-shell-web/account";
import { request } from "node:https";
import type { ConnectionOptions } from "node:tls";
import { isRelayOrigin } from "../remote-relay/protocol.js";

function accountErrorMessage(status: number, path?: string, code?: unknown): string {
  if (path?.startsWith("/api/v1/account/remote-access/")) {
    if (code === "passkey_required") return "请在账号网页设置 Passkey，然后重新连接电脑。";
    if (code === "remote_access_denied") return "已取消远程访问验证；没有连接或发送任务。";
    if (
      [
        "remote_access_expired",
        "invalid_remote_access_receipt",
        "remote_authorization_required",
      ].includes(String(code))
    )
      return "远程访问验证已失效，请重新连接并使用 Passkey 确认。";
    if (status === 404 || status === 503)
      return "账号服务尚未启用 Passkey 远程验证，请更新服务后重试。";
  }
  if (status === 403 && code === "feature_not_entitled")
    return "此账号功能当前不可用，请刷新功能状态。";
  if (path === "/api/v1/account/profile") {
    if (status === 400 && code === "invalid_display_name")
      return "昵称需为 1–64 个字符，不能包含控制字符。";
    if (status === 400 && code === "invalid_username")
      return "用户名需为 3–64 位字母、数字、点、下划线或连字符，并以字母或数字开头。";
    if (status === 409 && code === "username_unavailable")
      return "此用户名已被使用，请换一个用户名。";
    if (status === 404) return "此云服务尚未启用账号资料编辑。";
  }
  if (path === "/api/v1/account/links" || path?.startsWith("/api/v1/account/links/")) {
    if (status === 503 && code === "link_management_disabled") return "此云服务尚未启用连接管理。";
    if (status === 503 && code === "link_management_view_too_large")
      return "连接管理列表超过服务上限，请联系服务管理员。";
    if (status === 404 && code === "link_item_not_found")
      return "此连接或授权不可用，请重新加载列表。";
    if (status === 502) return "连接服务暂时不可用，请稍后重新加载。";
  }
  if (DEVICE_PATH.test(path ?? "")) {
    if (status === 404) return "这台设备已经退出，请刷新列表。";
    if (status === 409) return "这是当前电脑，请使用“退出登录”。";
  }
  const register = path === "/api/v1/account/register";
  const login = path === "/api/v1/account/login";
  if ((register || login) && status === 400) {
    if (code === "invalid_username")
      return "用户名需为 3–64 位字母、数字、点、下划线或连字符，并以字母或数字开头。";
    if (code === "invalid_password") return "密码需为 12–1024 位字符。";
  }
  if (register && status === 409 && code === "username_unavailable")
    return "此用户名已被使用，请换一个用户名。";
  if (login && status === 401 && code === "invalid_credentials")
    return "用户名或密码错误，请重新输入。";
  if (
    (register || path === "/api/v1/account/github/poll") &&
    status === 403 &&
    code === "registration_disabled"
  )
    return "此云服务暂未开放注册，请登录已有账号。";
  const github = ["status", "start", "poll", "cancel"].some(
    (action) => path === `/api/v1/account/github/${action}`,
  );
  if (github && status === 503) {
    if (code === "github_disabled") return "此云服务尚未配置 GitHub 登录，请使用账号密码。";
    if (code === "github_unavailable") return "GitHub 登录暂时不可用，请稍后重试。";
  }
  if (path === "/api/v1/account/github/poll") {
    if (status === 409 && code === "provider_already_linked")
      return "GitHub 关联冲突：当前账号或此 GitHub 已有其他关联。";
    if (status === 401 && code === "github_login_denied")
      return "GitHub 登录未获授权，请重新发起登录。";
    if (status === 401 && code === "invalid_github_receipt")
      return "GitHub 登录请求已过期，请重新发起登录。";
    if (status === 502 && code === "github_login_failed")
      return "GitHub 登录未完成，请重新发起登录。";
  }
  const browser = ["start", "poll", "cancel"].some(
    (action) => path === `/api/v1/account/browser/${action}`,
  );
  if (browser) {
    if (
      status === 400 &&
      (code === "invalid_browser_login_request" || code === "invalid_device_name")
    )
      return "网页登录请求无效，请重新发起登录。";
    if (status === 401 && code === "invalid_browser_receipt")
      return "网页登录请求已失效，请重新发起登录。";
    if (status === 429 && code === "browser_login_limit") return "网页登录请求过多，请稍后重试。";
    if (path === "/api/v1/account/browser/poll") {
      if (status === 401 && code === "browser_login_expired")
        return "网页账号登录已失效，请在浏览器重新登录后重试。";
      if (status === 403 && code === "browser_login_denied")
        return "已取消此次桌面登录。如需登录，请重新发起。";
    }
  }
  return status === 401 || status === 403
    ? "云账号授权已失效，请重新登录。"
    : status === 409
      ? "账号或关联已存在冲突，请检查当前账号。"
      : status === 429
        ? "请求过于频繁，请稍后重试。"
        : "云服务请求未完成，请检查服务地址和网络。";
}

export class CloudAccountHttpError extends Error {
  readonly code?: string;
  constructor(
    readonly status: number,
    path?: string,
    code?: unknown,
  ) {
    super(accountErrorMessage(status, path, code));
    // Machine codes callers branch on; `account_login_required` on a device
    // credential marks a relay that predates a computer-only endpoint.
    if (
      code === "feature_not_entitled" ||
      code === "authentication_required" ||
      code === "device_revoked" ||
      code === "account_login_required" ||
      (path === "/api/v1/account/refresh" &&
        status === 401 &&
        (code === "invalid_refresh_token" || code === "refresh_token_reused")) ||
      (path === "/api/v1/remote-hosts/ensure" &&
        ((status === 409 && code === "device_credential_required") ||
          (status === 403 && code === "computer_revoked")))
    )
      this.code = code;
  }
}

const DEVICE_PATH =
  /^\/api\/v1\/account\/web\/devices\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface CloudAccountRequest {
  origin: string;
  path: string;
  method?: "GET" | "POST" | "DELETE" | "PATCH";
  body?: unknown;
  token?: string;
  preferenceRevision?: string;
  signal?: AbortSignal;
}
export type CloudAccountTransport = (input: CloudAccountRequest) => Promise<unknown>;

/** Exact-origin HTTPS, bounded JSON, no redirect/cookie inheritance or raw errors. */
export function createCloudAccountTransport(ca?: ConnectionOptions["ca"]): CloudAccountTransport {
  return (input) => {
    if (!isRelayOrigin(input.origin) || !/^\/api\/v1\/(?:account|remote-hosts)\//.test(input.path))
      return Promise.reject(new Error("无效的云服务地址。"));
    const preferenceWrite =
      input.method === "PATCH" && input.path === "/api/v1/account" + PREFERENCE_PATH;
    if (
      preferenceWrite
        ? !validContextRevision(input.preferenceRevision)
        : input.preferenceRevision !== undefined
    )
      return Promise.reject(new Error("账号偏好版本无效。"));
    const deviceWrite = DEVICE_PATH.test(input.path);
    if (
      input.method === "PATCH" &&
      input.path !== "/api/v1/account/profile" &&
      !preferenceWrite &&
      !deviceWrite
    )
      return Promise.reject(new Error("云账号资料请求无效。"));
    if (
      input.method === "DELETE" &&
      ((!deviceWrite &&
        !/^\/api\/v1\/account\/links\/(?:connections|grants)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(
          input.path,
        )) ||
        input.body !== undefined)
    )
      return Promise.reject(new Error("无效的云账号撤销请求。"));
    const maxResponseBytes =
      input.method === "GET" && input.path === "/api/v1/account/links"
        ? 1_048_576
        : input.method === "GET" &&
            (input.path === "/api/v1/account/context" ||
              input.path === "/api/v1/account/web/devices")
          ? 128 * 1024
          : 16_384;
    return new Promise((resolve, reject) => {
      const bytes = input.body === undefined ? undefined : Buffer.from(JSON.stringify(input.body));
      const req = request(
        new URL(input.path, input.origin),
        {
          method: input.method ?? "POST",
          ca,
          signal: input.signal,
          headers: {
            Origin: input.origin,
            Accept: "application/json",
            ...(preferenceWrite && { "If-Match": `"${input.preferenceRevision}"` }),
            ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
            ...(bytes
              ? { "Content-Type": "application/json", "Content-Length": bytes.length }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxResponseBytes) req.destroy(new Error("response too large"));
            else chunks.push(chunk);
          });
          res.on("error", () => reject(new CloudAccountHttpError(0)));
          res.on("end", () => {
            if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
              let code: unknown;
              try {
                const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                if (value && typeof value === "object" && !Array.isArray(value)) {
                  code = value.error;
                  if (
                    preferenceWrite &&
                    res.statusCode === 412 &&
                    code === "context_revision_mismatch"
                  ) {
                    resolve({ error: code, module: value.module });
                    return;
                  }
                }
              } catch {
                // Invalid error bodies retain their HTTP status and safe fallback text.
              }
              reject(new CloudAccountHttpError(res.statusCode ?? 0, input.path, code));
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new CloudAccountHttpError(0));
            }
          });
        },
      );
      const timer = setTimeout(() => req.destroy(new Error("deadline")), 15_000);
      req.on("close", () => clearTimeout(timer));
      req.on("error", () => reject(new CloudAccountHttpError(0)));
      req.end(bytes);
    });
  };
}
