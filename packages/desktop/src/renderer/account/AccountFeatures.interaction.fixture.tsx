import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { featureSnapshot } from "./accountFeatureFixture";
import type { AccountFeatureSnapshot, AccountFeatureView } from "../../shared/account-features";
let network = 0;
const deny = () => {
  network++;
  throw new Error("Feature UI fixture denies network");
};
globalThis.fetch = deny as any;
http.request = http.get = https.request = https.get = deny as any;
net.connect = net.createConnection = net.Socket.prototype.connect = tls.connect = deny as any;
Bun.connect = Bun.udpSocket = deny as any;
syncBuiltinESMExports();
ensureMiniDom();
Object.assign(window, {
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: clearTimeout,
  localStorage: { getItem: () => null, setItem() {} },
});
mock.module("../ui/ToastProvider", () => ({ useToast: () => () => {} }));
mock.module("../ui/ConfirmDialog", () => ({ useConfirm: () => async () => true }));
mock.module("@/components/ui/switch", () => ({
  Switch: ({ checked, onCheckedChange, ...props }: any) => (
    <button
      {...props}
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
    />
  ),
}));
const qrValues: string[] = [];
mock.module("qrcode", () => ({
  default: {
    toDataURL: async (url: string) => {
      qrValues.push(url);
      return "data:image/png;base64,fixture";
    },
  },
}));
const presentation = ({ children }: any) => <div>{children}</div>;
mock.module("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: any) => (open ? <div>{children}</div> : null),
  DialogContent: presentation,
  DialogHeader: presentation,
  DialogTitle: presentation,
  DialogDescription: presentation,
  DialogFooter: presentation,
}));
const { I18nProvider } = await import("../i18n/I18nProvider");
const { AccountDeviceEntry } = await import("./AccountDeviceEntry");
const { AccountFeatureEntry } = await import("./AccountFeatureEntry");
const { useAccountFeature } = await import("./useAccountFeature");
const { DeviceRelaySettings } = await import("../settings/DeviceRelaySettings");
const { AccountRemoteAccessSettings } = await import("../settings/AccountRemoteAccessSettings");
const { NewProjectDialog } = await import("../projects/NewProjectDialog");
const { CloudProjectManager } = await import("../projects/CloudProjectManager");
const { RemoteProviderSection } = await import("../credentials/RemoteLinkSection");
const { UnavailableLinkCleanup } = await import("../credentials/UnavailableLinkCleanup");
const [scenario, requestedState = "ready", pendingReason = "relay_connecting"] =
  process.argv.slice(2);
const state = scenario.startsWith("remote-cleanup")
  ? scenario.endsWith("pending")
    ? "pending"
    : "hidden"
  : requestedState;
const snapshot = featureSnapshot(state as AccountFeatureView["state"], {
  cloudOrigin: "https://cloud.example",
});
for (const view of Object.values(snapshot))
  if (view.state === "pending") view.reason = pendingReason as AccountFeatureView["reason"];
// Directory preparation remains independently available while phone business access is pending.
snapshot["devices.directory"] = { id: "devices.directory", state: "ready" };
let resolve!: (snapshot: AccountFeatureSnapshot) => void;
let reject!: (error: Error) => void;
const late = new Promise<AccountFeatureSnapshot>((yes, no) => {
  resolve = yes;
  reject = no;
});
let subscribed: ((value: AccountFeatureSnapshot) => void) | undefined;
let unsubscribed = 0,
  opened = 0,
  signIns = 0,
  closed = 0,
  _refreshed = 0,
  enrolled = 0,
  resumed = 0,
  revoked = 0;
const cloudActions: string[] = [];
const cloudOrigins: string[] = [];
const retryOrder: string[] = [];
const remoteCalls: string[] = [];
const trustedCalls: string[] = [];
let trustedPhones = [
  { id: "phone-a", name: "Alice phone", client: "native-app", lastUsedAt: 2 },
  { id: "phone-b", client: "browser", lastUsedAt: 1 },
];
let remoteListener: ((next: any) => void) | undefined;
let remoteStatus = {
  state: "stopped",
  registered: true,
  accountId: "account",
  relayOrigin: "https://account.example",
  remoteAccessEnabled: false,
  computerPasscodeEnabled: false,
};
let cloudResolve!: (result: unknown) => void;
const cloudLate = new Promise((resolve) => {
  cloudResolve = resolve;
});
const cloudProject = { id: "cloud-project", name: "Old project", status: "running" };
const listeners = new Set<(value: AccountFeatureSnapshot) => void>();
const api = {
  snapshot: () =>
    scenario.startsWith("late-") || scenario === "unmount" ? late : Promise.resolve(snapshot),
  refresh: async () => {
    _refreshed++;
    retryOrder.push("features");
    return snapshot;
  },
  onChanged: (listener: (value: AccountFeatureSnapshot) => void) => {
    subscribed = listener;
    listeners.add(listener);
    return () => {
      unsubscribed++;
      listeners.delete(listener);
    };
  },
};
window.addEventListener("codeshell:open-account-settings", () => signIns++);
window.codeshell = {
  accountFeatures: api,
  cloudAccount: {
    resume: async () => {
      resumed++;
      retryOrder.push("resume");
    },
    status: async () => ({
      state: "signed-in",
      origin: "https://account.example",
      account: { id: "account", username: "member" },
    }),
    onStatus: () => () => {},
  },
  mobileRemote: {
    start: async () => {
      remoteCalls.push("start");
      remoteStatus = { ...remoteStatus, state: "ready", remoteAccessEnabled: true };
      remoteListener?.(remoteStatus);
    },
    stop: async () => {
      remoteCalls.push("stop");
      remoteStatus = { ...remoteStatus, state: "stopped", remoteAccessEnabled: false };
      remoteListener?.(remoteStatus);
    },
    relay: {
      ...(scenario.startsWith("remote-access")
        ? {
            trustedPhones: async (request: { revoke?: string; revokeAll?: true } = {}) => {
              trustedCalls.push(JSON.stringify(request));
              if (scenario === "remote-access-old-relay") return { supported: false };
              if (request.revoke)
                trustedPhones = trustedPhones.filter((phone) => phone.id !== request.revoke);
              if (request.revokeAll) trustedPhones = [];
              return { supported: true, phones: trustedPhones };
            },
            configureComputerPasscode: async (value: string | null) => {
              assert.equal(remoteStatus.state, "ready");
              remoteCalls.push(value === null ? "disable-passcode" : "save-passcode");
              remoteStatus = { ...remoteStatus, computerPasscodeEnabled: value !== null };
              remoteListener?.(remoteStatus);
            },
            status: async () => remoteStatus,
            onStatus: (listener: (next: any) => void) => {
              remoteListener = listener;
              return () => {
                remoteListener = undefined;
              };
            },
          }
        : {}),
      enroll: async () => {
        enrolled++;
      },
      forget: async () => {},
    },
  },
  links: {
    remoteDisconnect: async () => {
      revoked++;
    },
  },
  mcpOAuth: {
    logout: async () => {
      revoked++;
      return { remoteRevoked: true };
    },
  },
  onMenuEvent: () => () => {},
  openCloudWorkbench: async (request: { action: string; cloudOrigin: string }) => {
    opened++;
    cloudActions.push(request.action);
    cloudOrigins.push(request.cloudOrigin);
    if (scenario === "cloud-target-change") return cloudLate;
    if (scenario === "cloud-stop-hidden")
      return request.action === "list"
        ? { action: "list", available: true, projects: [cloudProject] }
        : { action: request.action, project: { ...cloudProject, status: "stopped" } };
    return { action: request.action, available: true, projects: [] };
  },
} as any;
const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
const nodes = (node: any): any[] => [node, ...(node.childNodes ?? []).flatMap(nodes)];
const props = (node: any): any =>
  node?.[Object.keys(node ?? {}).find((key) => key.startsWith("__reactProps$")) ?? ""] ?? {};
const text = (node: any): string =>
  node?.nodeType === 3
    ? (node.data ?? node.textContent ?? "")
    : node?.childNodes?.length
      ? node.childNodes.map(text).join("")
      : (node?.textContent ?? "");
const button = (label: string) =>
  nodes(container).find(
    (n) => n.tagName === "BUTTON" && (text(n) === label || props(n)["aria-label"] === label),
  );
const update = async (run: () => unknown) => {
  await act(async () => {
    run();
    await flushMicrotasks();
    await flushMicrotasks();
  });
};
function FeatureLifecycleProbe() {
  const feature = useAccountFeature("devices.dispatch");
  return (
    <AccountFeatureEntry feature={feature} label="测试账号功能" onSignIn={() => signIns++}>
      <button type="button">测试账号功能</button>
    </AccountFeatureEntry>
  );
}
const render = async () =>
  update(() =>
    root.render(
      <I18nProvider>
        {scenario.startsWith("late-") || scenario === "unmount" ? (
          <FeatureLifecycleProbe />
        ) : scenario.startsWith("remote-access") ? (
          <AccountRemoteAccessSettings
            identity={{ origin: "https://account.example", accountId: "account" }}
          />
        ) : scenario.startsWith("phone") ? (
          <DeviceRelaySettings
            status={{
              state: "ready",
              registered: true,
              accountId: "account",
              relayOrigin: "https://account.example",
              name: "Laptop",
            }}
            busy={false}
            refresh={async () => {
              _refreshed++;
              retryOrder.push("relay-refresh");
            }}
          />
        ) : scenario === "cloud" || scenario === "cloud-sign-in-transition" ? (
          <NewProjectDialog
            open
            onOpenChange={(open) => {
              if (!open) closed++;
            }}
            onCreateLocal={async () => {
              opened++;
            }}
          />
        ) : scenario.startsWith("cloud-") ? (
          <CloudProjectManager
            initialAddress="https://old.example"
            onBack={() => {}}
            onOpened={() => {}}
            onBusyChange={() => {}}
          />
        ) : scenario === "credential-cleanup" ? (
          <UnavailableLinkCleanup
            cwd="/fixture"
            credentials={[{ id: "oauth", label: "OAuth account", type: "oauth", hasSecret: true }]}
            reload={async () => {}}
            onChanged={() => {}}
          />
        ) : scenario.startsWith("remote") ? (
          <RemoteProviderSection
            cwd="/fixture"
            providerId="github"
            snapshot={
              {
                providers: [],
                connections: scenario.startsWith("remote-cleanup")
                  ? [
                      {
                        id: "remote-account",
                        providerId: "github",
                        label: "GitHub account",
                        editable: true,
                        authSource: "remote-link",
                        revision: "v1",
                      },
                    ]
                  : [],
                revision: "fixture",
                capabilities: {},
              } as any
            }
            provider={
              {
                id: "github",
                displayName: "GitHub",
                description: { zh: "fixture", en: "fixture" },
                connectionMethods: [],
                authModes: [{ id: "remote-link", methodId: "remote-link", available: true }],
              } as any
            }
            loadError=""
            reload={async () => {}}
            onChanged={() => {}}
          />
        ) : (
          <AccountDeviceEntry onOpen={() => opened++} />
        )}
      </I18nProvider>,
    ),
  );
try {
  await render();
  if (scenario === "remote-access") {
    const control = () => button("允许远程访问这台电脑");
    assert.equal(props(control())["aria-checked"], false);
    assert.equal(props(control()).disabled, false);
    assert.deepEqual(remoteCalls, []);
    assert.equal(button("重试连接"), undefined);
    await update(() => props(control()).onClick());
    assert.equal(props(control())["aria-checked"], true);
    await update(() => props(control()).onClick());
    assert.equal(props(control())["aria-checked"], false);
    assert.deepEqual(remoteCalls, ["start", "stop"]);
    const input = () =>
      nodes(container).find((n) => n.tagName === "INPUT" && props(n).type === "password");
    const form = () => nodes(container).find((n) => n.tagName === "FORM");
    assert.equal(props(button("开启电脑口令")).disabled, true);
    // A new passcode needs at least 10 characters.
    await update(() => props(input()).onChange({ target: { value: "short-123" } }));
    assert.equal(props(button("开启电脑口令")).disabled, true);
    assert.ok(text(container).includes("电脑口令至少 10 个字符。"));
    await update(() => props(form()).onSubmit({ preventDefault() {} }));
    assert.equal(props(input()).value, "short-123");
    await update(() => props(input()).onChange({ target: { value: "fixture-001" } }));
    await update(() => props(form()).onSubmit({ preventDefault() {} }));
    assert.equal(props(control())["aria-checked"], true);
    assert.equal(props(input()).value, "");
    assert.ok(button("更换电脑口令"));
    await update(() => props(input()).onChange({ target: { value: "fixture-002" } }));
    await update(() => props(form()).onSubmit({ preventDefault() {} }));
    await update(() => props(button("关闭电脑口令")).onClick());
    assert.ok(button("开启电脑口令"));
    assert.deepEqual(remoteCalls, [
      "start",
      "stop",
      "start",
      "save-passcode",
      "save-passcode",
      "disable-passcode",
    ]);
    assert.equal(enrolled, 0);
    assert.equal(resumed, 0);
    // Registering this computer again never turns access back on, but says so.
    const lost = "需要你重新允许远程访问";
    assert.ok(!text(container).includes(lost));
    const allowed = remoteStatus;
    const calls = remoteCalls.length;
    await update(() =>
      remoteListener?.({
        ...allowed,
        state: "stopped",
        remoteAccessEnabled: false,
        remoteAccessNeedsConsent: true,
      }),
    );
    assert.ok(text(container).includes(lost));
    assert.equal(props(control())["aria-checked"], false);
    assert.equal(remoteCalls.length, calls);
    await update(() => remoteListener?.(allowed));
    assert.ok(!text(container).includes(lost));
    // Trusted phones reload after every passcode change, then revoke one and all.
    assert.ok(trustedCalls.length >= 3);
    assert.ok(text(container).includes("Alice phone"));
    assert.ok(text(container).includes("手机浏览器"));
    await update(() => props(button("撤销受信手机 Alice phone")).onClick());
    assert.equal(button("撤销受信手机 Alice phone"), undefined);
    assert.equal(button("全部撤销"), undefined);
    trustedPhones = [...trustedPhones, { id: "phone-c", client: "native-app", lastUsedAt: 3 }];
    await update(() => props(input()).onChange({ target: { value: "fixture-003" } }));
    await update(() => props(form()).onSubmit({ preventDefault() {} }));
    assert.ok(button("全部撤销"));
    await update(() => props(button("全部撤销")).onClick());
    await update(() => {});
    assert.ok(text(container).includes("暂无受信手机。"));
    assert.deepEqual(
      trustedCalls.filter((call) => call !== "{}"),
      ['{"revoke":"phone-a"}', '{"revokeAll":true}'],
    );
  } else if (scenario === "remote-access-old-relay") {
    assert.ok(text(container).includes("当前中继不支持受信手机管理。"));
    assert.equal(
      nodes(container).find((n) => props(n).role === "alert"),
      undefined,
    );
    assert.deepEqual(trustedCalls, ["{}"]);
  } else if (scenario.startsWith("late-")) {
    assert.equal(button("测试账号功能"), undefined);
    await update(() => subscribed!(featureSnapshot("sign-in")));
    if (scenario === "late-failure") await update(() => reject(new Error("old response")));
    else await update(() => resolve(featureSnapshot("hidden")));
    assert.ok(button("测试账号功能"));
    await update(() => props(button("测试账号功能")).onClick());
    assert.equal(signIns, 1);
  } else if (scenario === "unmount") {
    await update(() => root.unmount());
    assert.equal(unsubscribed, 1);
    await update(() => {
      resolve(featureSnapshot("ready"));
      subscribed!(featureSnapshot("ready"));
    });
    assert.equal(container.childNodes.length, 0);
  } else if (scenario.startsWith("remote-cleanup")) {
    assert.ok(text(container).includes("已有授权的清理"));
    assert.equal(button("连接"), undefined);
    await update(() => props(button("断开")).onClick());
    await update(() => props(button("确认断开")).onClick());
    assert.equal(revoked, 1);
  } else if (scenario === "credential-cleanup") {
    await update(() => props(button("退出")).onClick());
    assert.equal(revoked, 1);
  } else if (scenario === "cloud-target-change") {
    const form = nodes(container).find((node) => node.tagName === "FORM");
    await update(() => props(form).onSubmit({ preventDefault() {} }));
    await update(() => {
      for (const listener of listeners)
        listener(featureSnapshot("ready", { cloudOrigin: "https://new.example" }));
    });
    await update(() => cloudResolve({ action: "list", available: true, projects: [cloudProject] }));
    const input = nodes(container).find(
      (node) => node.tagName === "INPUT" && props(node).inputMode === "url",
    );
    assert.equal(props(input).value, "https://new.example");
    assert.equal(text(container).includes("Old project"), false);
    assert.equal(props(button("连接并加载项目")).disabled, false);
  } else if (scenario === "cloud-stop-hidden") {
    const form = nodes(container).find((node) => node.tagName === "FORM");
    await update(() => props(form).onSubmit({ preventDefault() {} }));
    await update(() => {
      for (const listener of listeners) listener(featureSnapshot("hidden"));
    });
    assert.equal(props(button("停止")).disabled, false);
    await update(() => props(button("停止")).onClick());
    assert.deepEqual(cloudActions, ["list", "stop"]);
    assert.deepEqual(cloudOrigins, ["https://cloud.example", "https://cloud.example"]);
  } else if (scenario === "cloud-sign-in-transition") {
    await update(() => props(button("云端")).onClick());
    await update(() => {
      for (const listener of listeners) listener(featureSnapshot("sign-in"));
    });
    await update(() => props(button("云端")).onClick());
    assert.equal(signIns, 1);
    assert.equal(closed, 1, "The chooser closes before navigating to Account settings");
  } else if (scenario === "cloud-revoke-cleanup") {
    const form = nodes(container).find((node) => node.tagName === "FORM");
    await update(() => props(form).onSubmit({ preventDefault() {} }));
    assert.deepEqual(cloudActions, ["list"]);
    await update(() => {
      for (const listener of listeners) listener(featureSnapshot("hidden"));
    });
    assert.equal(button("连接并加载项目"), undefined);
    await update(() => props(button("退出此云端")).onClick());
    await update(() => props(button("确认退出此云端")).onClick());
    assert.deepEqual(cloudActions, ["list", "logout"]);
  } else if (scenario === "cloud-default") {
    const input = nodes(container).find(
      (n) => n.tagName === "INPUT" && props(n).inputMode === "url",
    );
    assert.equal(props(input).value, "https://cloud.example");
    assert.ok(text(container).includes("高级：手动填写云端地址"));
  } else {
    const label =
      scenario === "devices"
        ? "我的电脑"
        : scenario === "cloud"
          ? "云端"
          : scenario === "remote"
            ? "远程连接"
            : "手机访问入口";
    const gated = nodes(container).find((n) => props(n)["data-account-feature"]);
    if (scenario === "devices") {
      assert.ok(button(label), "Computer selection remains available without account features");
      assert.notEqual(props(button(label)).disabled, true);
      assert.equal(gated, undefined, "Only remote computer access is account-gated");
      await update(() => props(button(label)).onClick());
      assert.equal(opened, 1);
      assert.equal(signIns, 0);
      assert.equal(resumed, 0);
      assert.equal(enrolled, 0);
    } else if (state === "hidden") {
      assert.equal(gated, undefined);
      if (scenario === "cloud") assert.equal(button(label), undefined);
      if (scenario === "remote")
        assert.equal(
          nodes(container).some((n) => props(n)["data-link-runtime"] === "server"),
          false,
        );
      if (scenario === "phone")
        assert.equal(
          nodes(container).some((n) => n.tagName === "IMG"),
          false,
        );
    } else if (state === "sign-in") {
      assert.equal(props(gated).disabled, false);
      await update(() => props(gated).onClick());
      assert.equal(signIns, 1);
    } else if (state === "pending") {
      assert.equal(props(gated).disabled, true);
      if (pendingReason === "relay_connecting") assert.ok(text(gated).includes("正在连接"));
      if (scenario === "phone") {
        assert.equal(button("通过当前账号登记电脑"), undefined);
        await update(() => props(button("在账号设置中管理远程访问")).onClick());
        assert.equal(signIns, 1);
        assert.equal(enrolled, 0);
      }
    } else if (scenario === "remote")
      assert.ok(nodes(container).some((n) => props(n)["data-link-runtime"] === "server"));
    else if (scenario === "phone") {
      assert.ok(
        nodes(container).some(
          (node) => node.tagName === "P" && text(node) === "https://account.example/devices",
        ),
      );
      assert.equal(
        nodes(container).some((n) => n.tagName === "IMG"),
        false,
      );
      assert.deepEqual(qrValues, []);
    } else {
      assert.ok(button(label));
      assert.equal(props(button(label)).disabled, false);
    }
    if (scenario === "cloud")
      assert.ok(button("此计算机"), "Local project remains available in every policy state");
  }
  assert.equal(network, 0);
} finally {
  if (scenario !== "unmount") await update(() => root.unmount());
  document.body.removeChild(container);
}
