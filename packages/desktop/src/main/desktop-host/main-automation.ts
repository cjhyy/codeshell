import { AutomationBrowsers } from "../browser-runtime/automation-browser.js";
import { bindNativePluginAutomations } from "../native-plugin-host-capabilities.js";
import type { PetRuleSchedulerDeps } from "../pet/pet-rule-schedule.js";
import { randomUUID } from "node:crypto";
import type { CronJob, CronRunResult } from "@cjhyy/code-shell-core/internal";
import type { PanelAutomationHost } from "@cjhyy/code-shell-server/panels";
import type { CronCalls, CronCommand } from "../../host/automation/commands.js";
import type { CronNotice } from "../../host/automation/execution-receipts.js";
import { CronPeer, electronCronPort } from "../../host/automation/peer.js";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";

export interface NativeAutomationServices {
  execute(job: CronJob, signal: AbortSignal): Promise<CronRunResult>;
  fireRule?(
    ...args: [...Parameters<PetRuleSchedulerDeps["fire"]>, AbortSignal]
  ): ReturnType<PetRuleSchedulerDeps["fire"]>;
  online?(): void;
  deliver(notice: CronNotice): Promise<void>;
  notifyBrowserHandoff?(
    sessionId: string,
    receipt: import("@cjhyy/code-shell-core").BrowserTakeoverReceipt,
  ): void;
}

export class NativeAutomationClient {
  private services?: NativeAutomationServices;
  private peer?: CronPeer;
  private online?: ReturnType<typeof Promise.withResolvers<void>>;
  private readonly grants = new Map<string, () => Promise<boolean>>();
  constructor(
    private readonly business: CallShellBusiness,
    private readonly connect: () => void,
  ) {}
  get enabled() {
    return !!this.services;
  }
  async start(services: NativeAutomationServices) {
    this.services = services;
    this.online = Promise.withResolvers<void>();
    this.connect();
    const wait = this.online;
    const timeout = setTimeout(
      () => wait.reject(Error("Automation scheduler startup timed out")),
      15000,
    );
    try {
      await wait.promise;
    } finally {
      clearTimeout(timeout);
    }
  }
  bind(port: Electron.MessagePortMain) {
    this.disconnect();
    const services = this.services;
    if (!services) {
      port.close();
      return;
    }
    const browsers = new AutomationBrowsers(services.notifyBrowserHandoff);
    const connection = new AbortController();
    const unbind = bindNativePluginAutomations(async (request, assertCurrent, invocation) => {
      const signal = AbortSignal.any([connection.signal, invocation]);
      if (signal.aborted) throw Error("CANCELLED");
      assertCurrent();
      const grantId = randomUUID();
      this.grants.set(grantId, async () => {
        if (signal.aborted) return false;
        assertCurrent();
        return true;
      });
      try {
        return await this.call("nativePlugin", { ...request, grantId }, signal);
      } finally {
        this.grants.delete(grantId);
      }
    });
    this.peer = new CronPeer(
      electronCronPort(port),
      (method, input, signal) => {
        switch (method) {
          case "browser/open":
            return browsers.open(input, signal);
          case "browser/credential":
            return browsers.inject(input, signal);
          case "browser/action":
            return browsers.act(input, signal);
          case "browser/close":
            return browsers.close(input);
          case "execute":
            return services.execute(input as CronJob, signal);
          case "fireRule":
            if (!services.fireRule || !Array.isArray(input) || input.length !== 2)
              throw Error("Mimi schedule adapter unavailable");
            return services.fireRule(
              ...(input as Parameters<PetRuleSchedulerDeps["fire"]>),
              signal,
            );
          case "deliver":
            return services.deliver(input as CronNotice);
          case "authorize":
            return this.grants.get(String(input))?.() ?? false;
          case "online":
            this.online?.resolve();
            services.online?.();
            return;
          default:
            throw Error("Unknown native automation adapter");
        }
      },
      () => {
        unbind();
        connection.abort();
        browsers.disconnect();
      },
    );
  }
  disconnect() {
    this.peer?.close();
    this.peer = undefined;
  }
  close() {
    this.services = undefined;
    this.online?.reject(Error("Automation scheduler stopped"));
    this.grants.clear();
    this.disconnect();
  }
  call<K extends keyof CronCalls>(
    method: K,
    input: CronCalls[K]["input"],
    signal?: AbortSignal,
  ): Promise<CronCalls[K]["result"]> {
    return this.business("automation/command", { method, input } as CronCommand, signal) as Promise<
      CronCalls[K]["result"]
    >;
  }
  readonly panel: PanelAutomationHost = {
    conditionalMutations: true,
    call: async (scope, method, params) => {
      if (!(await scope.isAuthorized())) throw Error("Panel automation authorization expired");
      const grantId = randomUUID();
      this.grants.set(grantId, async () => {
        if (!(await scope.isAuthorized())) return false;
        scope.assertAuthorized?.();
        return true;
      });
      try {
        const { appId, cwd, sessionId, revision } = scope;
        return await this.call(
          "panel",
          {
            grantId,
            scope: { appId, cwd, sessionId, revision },
            method,
            params,
          },
          scope.signal,
        );
      } finally {
        this.grants.delete(grantId);
      }
    },
  };
}
