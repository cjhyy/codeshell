import React from "react";
import { useAccountSession } from "./AccountSessionProvider.js";
import { AccountWebError } from "./account-api.js";
import { parseAccountDevices, parseAccountLogins, type AccountDevice } from "./account-devices.js";
import type { WebsiteRoute } from "./website-routes.js";

const kinds: Record<AccountDevice["kind"], string> = {
  phone: "手机 App",
  browser: "浏览器",
  desktop: "桌面 App",
  cli: "命令行",
  legacy: "旧版登录",
};
const time = (value: number) => new Date(value).toLocaleString();

export function removalWarning(item: AccountDevice): string {
  return [
    `将“${item.name}”踢下线？它会立即退出账号。`,
    item.kind === "desktop" || item.kind === "cli"
      ? "这台电脑的远程访问也会停止，需要在电脑上重新登录才能恢复。"
      : item.kind === "phone"
        ? "正在运行的任务不受影响。扫码建立的局域网配对需要在电脑上单独移除。"
        : "正在运行的任务不受影响。",
    "知道密码的人仍可再次登录。",
  ].join("\n");
}

/** Every signed-in phone, browser and computer app of this account. */
export function AccountDevices({
  canChangePassword,
  go,
}: {
  canChangePassword: boolean;
  go: (route: WebsiteRoute) => void;
}) {
  const account = useAccountSession();
  const { request } = account;
  const [listing, setListing] = React.useState<{
    devices: AccountDevice[];
    path: "/devices" | "/sessions";
  }>();
  const devices = listing?.devices;
  const [error, setError] = React.useState("");
  const [removed, setRemoved] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [editing, setEditing] = React.useState<{ id: string; name: string }>();
  const alive = React.useRef(true);
  const load = React.useCallback(async () => {
    try {
      const next = parseAccountDevices(await request("/devices"));
      if (alive.current) setListing({ devices: next, path: "/devices" });
    } catch (cause) {
      if (
        !(cause instanceof AccountWebError) ||
        cause.status !== 404 ||
        cause.code !== "account_endpoint_not_found" ||
        !alive.current
      )
        throw cause;
      const next = parseAccountLogins(await request("/sessions"));
      if (alive.current) setListing({ devices: next, path: "/sessions" });
    }
  }, [request]);
  const run = async (operation?: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await operation?.();
      await load();
    } catch (cause) {
      if (alive.current) setError((cause as Error).message);
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  React.useEffect(() => {
    alive.current = true;
    void run();
    return () => {
      alive.current = false;
    };
  }, [load]);
  const remove = (item: AccountDevice) => {
    if (item.current) {
      if (window.confirm("退出当前登录？未发送内容会被清除。")) void account.logout();
      return;
    }
    if (!listing || !window.confirm(removalWarning(item))) return;
    void run(async () => {
      await request(`${listing.path}/${item.id}`, "DELETE");
      if (alive.current) setRemoved(item.name);
    });
  };
  const rename = () => {
    const value = editing!;
    setEditing(undefined);
    void run(() => request(`/devices/${value.id}`, "PATCH", { name: value.name.trim() }));
  };
  return (
    <>
      <h2>我的设备</h2>
      <p className="website-muted">登录了这个账号的手机、浏览器和电脑。不认识的设备可以踢下线。</p>
      <button className="website-button" disabled={busy} onClick={() => void run()}>
        刷新
      </button>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {removed ? (
        <p className="website-notice" role="status">
          “{removed}”已退出账号。
          {canChangePassword ? (
            <button
              className="website-button"
              onClick={() => go({ kind: "account", section: "security" })}
            >
              同时修改密码
            </button>
          ) : null}
        </p>
      ) : null}
      {!devices && !error ? <p role="status">正在读取设备…</p> : null}
      <div className="website-list">
        {devices?.map((item) => (
          <article key={item.id}>
            <div>
              {editing?.id === item.id ? (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    rename();
                  }}
                >
                  <input
                    aria-label="设备名称"
                    maxLength={100}
                    value={editing.name}
                    onChange={(event) => setEditing({ id: item.id, name: event.target.value })}
                  />
                  <button className="website-button" disabled={!editing.name.trim()}>
                    保存
                  </button>
                </form>
              ) : (
                <strong>{item.name}</strong>
              )}
              {item.current ? <span className="website-tag">本机</span> : null}
              <p>
                {[
                  kinds[item.kind],
                  item.online
                    ? "在线"
                    : item.lastSeenAt === undefined
                      ? `登录于 ${time(item.createdAt)}`
                      : `最后活跃 ${time(item.lastSeenAt)}`,
                  item.using.length ? `正在使用 ${item.using.join("、")}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
            {item.kind === "legacy" ? null : (
              <button
                className="website-button"
                disabled={busy}
                onClick={() => setEditing({ id: item.id, name: item.name })}
              >
                改名
              </button>
            )}
            <button className="website-button" disabled={busy} onClick={() => remove(item)}>
              {item.current ? "退出" : "踢下线"}
            </button>
          </article>
        ))}
      </div>
    </>
  );
}
