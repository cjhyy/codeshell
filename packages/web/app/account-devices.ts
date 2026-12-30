import { AccountWebError } from "./account-api.js";

export type AccountDeviceKind = "phone" | "browser" | "desktop" | "cli" | "legacy";
/** One signed-in device. `legacy` is a sign-in from an app that predates device identity. */
export interface AccountDevice {
  id: string;
  kind: AccountDeviceKind;
  name: string;
  model?: string;
  appVersion?: string;
  createdAt: number;
  lastSeenAt?: number;
  current: boolean;
  online: boolean;
  using: string[];
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KINDS = ["phone", "browser", "desktop", "cli", "legacy"];
const text = (value: unknown, max = 100): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max * 2;
const time = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function parseAccountDevices(value: unknown): AccountDevice[] {
  const list = (value as { devices?: unknown } | undefined)?.devices;
  if (!Array.isArray(list) || list.length > 512) throw invalid();
  return list.map((raw) => {
    if (
      !raw ||
      !UUID.test(raw.id) ||
      !KINDS.includes(raw.kind) ||
      !text(raw.name) ||
      (raw.model !== undefined && !text(raw.model)) ||
      (raw.appVersion !== undefined && !text(raw.appVersion)) ||
      !time(raw.createdAt) ||
      (raw.lastSeenAt !== undefined && !time(raw.lastSeenAt)) ||
      typeof raw.current !== "boolean" ||
      typeof raw.online !== "boolean" ||
      !Array.isArray(raw.using) ||
      !raw.using.every((name: unknown) => text(name))
    )
      throw invalid();
    return {
      id: raw.id,
      kind: raw.kind,
      name: raw.name,
      ...(raw.model === undefined ? {} : { model: raw.model }),
      ...(raw.appVersion === undefined ? {} : { appVersion: raw.appVersion }),
      createdAt: raw.createdAt,
      ...(raw.lastSeenAt === undefined ? {} : { lastSeenAt: raw.lastSeenAt }),
      current: raw.current,
      online: raw.online,
      using: [...raw.using],
    };
  });
}
// Older Account deployments identify each login by session rather than device.
export function parseAccountLogins(value: unknown): AccountDevice[] {
  const sessions = (value as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions) || sessions.length > 64) throw invalid();
  return parseAccountDevices({
    devices: sessions.map((row) => {
      if (row?.kind !== "account" || typeof row.id !== "string") throw invalid();
      return {
        id: row.id,
        kind: "legacy",
        name: row.deviceName,
        createdAt: row.createdAt,
        current: row.current,
        online: false,
        using: [],
      };
    }),
  });
}

const invalid = () => new AccountWebError("设备列表数据无效，请刷新后重试。");

/** How this browser introduces itself. Client Hints where present, never a fingerprint. */
export function browserDevice(
  source: {
    userAgent?: string;
    userAgentData?: { brands?: Array<{ brand: string }>; platform?: string };
  } = navigator as never,
) {
  const brands = source.userAgentData?.brands?.map((item) => item.brand) ?? [];
  const agent = source.userAgent ?? "";
  const browser =
    ["Microsoft Edge", "Google Chrome", "Opera", "Brave"].find((name) => brands.includes(name)) ??
    (agent.includes("Firefox/")
      ? "Firefox"
      : agent.includes("Edg/")
        ? "Microsoft Edge"
        : agent.includes("Chrome/")
          ? "Google Chrome"
          : agent.includes("Safari/")
            ? "Safari"
            : "浏览器");
  const system =
    source.userAgentData?.platform ||
    (/iPhone|iPad/.test(agent)
      ? "iOS"
      : agent.includes("Android")
        ? "Android"
        : agent.includes("Mac OS X")
          ? "macOS"
          : agent.includes("Windows")
            ? "Windows"
            : agent.includes("Linux")
              ? "Linux"
              : "");
  return { kind: "browser" as const, name: system ? `${browser} · ${system}` : browser };
}
