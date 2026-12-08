import {
  currentWorkbenchText,
  useWorkbenchLanguage,
  type WorkbenchMessage,
} from "./workbench-i18n.js";
import { englishLinkAuthorizationLabels } from "./link-authorization-labels.js";
import { websiteLocale } from "./website-language.js";
import { rememberRemoteLink } from "./remote-link-authorization.js";
import React from "react";
import { flushSync } from "react-dom";
import type {
  LinkAuthMode,
  LinkAuthorization,
  LinkConnectionInput,
  LinkLocalizedText,
  LinkProviderView,
  LinkSnapshot,
  MaskedLinkConnection,
} from "@cjhyy/code-shell-link";
import {
  LinkAuthorizationController,
  LinkAuthorizationStepView,
  getLinkAuthorizationStep,
  selectPreferredLinkAuthMode,
} from "../src/index.js";
import { api, ApiError } from "./auth.js";
import {
  apiUrl,
  captureApiScope,
  getApiWorkspace,
  getApiProject,
  type ApiScope,
} from "./api-context.js";
import "./hub-links.css";
import { accountLinkMethods } from "./account-link-methods.js";
import { useOptionalAccountFeature, accountFeatureMessage } from "./useAccountFeature.js";

const ROOT = "/api/v1/links";
// Link text in the interface language. Inline: the browser bundle keeps
// workspace packages type-only.
const localizeLinkText = (value: LinkLocalizedText, locale: "zh" | "en") => value[locale];
const statuses = {
  connected: "connected",
  expired: "linkExpired",
  invalid: "linkNeedsReconnect",
  unavailable: "linkCredentialUnavailable",
} as const satisfies Record<MaskedLinkConnection["status"], WorkbenchMessage>;
interface Editor {
  provider: LinkProviderView;
  methodId: string;
  label: string;
  token: string;
  original?: MaskedLinkConnection;
}
interface CliStatus {
  installed: boolean;
  authenticated: boolean;
  account?: string;
  message?: string;
}

export function safeLinkUrl(value?: string): string | undefined {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch {
    return undefined;
  }
}

interface LinkFocusLease {
  source: HTMLElement;
  cancelled: boolean;
  dialog: boolean;
}

function useLinkEditorFocus(editor: React.RefObject<HTMLElement | null>) {
  const live = React.useRef(false);
  const leases = React.useRef(new Set<LinkFocusLease>());
  React.useLayoutEffect(() => {
    live.current = true;
    const handoff = (event: Event) => {
      const target =
        event instanceof FocusEvent && event.type === "focusout"
          ? event.relatedTarget
          : event.target;
      if (!(target instanceof Node) || (target === document.body && event.type !== "pointerdown"))
        return;
      for (const lease of leases.current) {
        if (!lease.source.contains(target) && !(lease.dialog && editor.current?.contains(target)))
          lease.cancelled = true;
      }
    };
    const blur = () => {
      for (const lease of leases.current) lease.cancelled = true;
    };
    document.addEventListener("pointerdown", handoff, true);
    document.addEventListener("focusin", handoff, true);
    document.addEventListener("focusout", handoff, true);
    window.addEventListener("blur", blur);
    return () => {
      live.current = false;
      blur();
      leases.current.clear();
      document.removeEventListener("pointerdown", handoff, true);
      document.removeEventListener("focusin", handoff, true);
      document.removeEventListener("focusout", handoff, true);
      window.removeEventListener("blur", blur);
    };
  }, [editor]);
  const capture = React.useCallback(
    (source: Element | null = document.activeElement, dialog = false) => {
      if (!(source instanceof HTMLElement) || source === document.body) return null;
      const lease = { source, cancelled: false, dialog };
      leases.current.add(lease);
      return lease;
    },
    [],
  );
  const discard = React.useCallback((lease: LinkFocusLease | null) => {
    if (lease) {
      lease.cancelled = true;
      leases.current.delete(lease);
    }
  }, []);
  const finish = React.useCallback(
    (lease: LinkFocusLease | null, target: HTMLElement | null, initial = false) => {
      const active = document.activeElement;
      const owned =
        live.current &&
        lease &&
        !lease.cancelled &&
        (initial ||
          active === document.body ||
          active === lease.source ||
          !active?.isConnected ||
          (lease.dialog && editor.current?.contains(active)));
      discard(lease);
      if (owned && target?.isConnected && !target.matches(":disabled")) target.focus();
    },
    [discard, editor],
  );
  return { capture, discard, finish };
}

export function HubLinks({
  onAuthLost,
  onDirtyChange,
  host = "server",
  configurationVersion = 0,
}: {
  onAuthLost: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  host?: "desktop" | "server";
  configurationVersion?: number;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const hostLabel = translate(host);
  const remoteFeature = useOptionalAccountFeature("links.remote");
  const [snapshot, setSnapshot] = React.useState<LinkSnapshot>();
  const [editor, setEditor] = React.useState<Editor>();
  const [query, setQuery] = React.useState("");
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [loading, setLoading] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [deleting, setDeleting] = React.useState<MaskedLinkConnection>();
  const [cli, setCli] = React.useState<CliStatus>();
  const [authorization, setAuthorization] = React.useState<LinkAuthorization>();
  const [authModeId, setAuthModeId] = React.useState<string>();
  const attemptTargets = React.useRef(new Map<string, { target: string; scope: ApiScope }>());
  const handoffs = React.useRef(new Set<string>());
  const remoteGate = React.useRef({ feature: remoteFeature, providers: snapshot?.providers });
  remoteGate.current = { feature: remoteFeature, providers: snapshot?.providers };
  const [browserLaunch, setBrowserLaunch] = React.useState<{ id: string; url: string }>();
  const controller = React.useMemo(
    () =>
      new LinkAuthorizationController({
        begin: async (connectionInput, modeId) => {
          const gate = remoteGate.current;
          if (
            gate.feature &&
            gate.feature.state !== "ready" &&
            gate.providers
              ?.find((provider) => provider.id === connectionInput.providerId)
              ?.connectionMethods.some(
                (method) =>
                  method.id === connectionInput.methodId && method.executionRuntime === "server",
              )
          )
            throw new Error(
              accountFeatureMessage(gate.feature) || currentWorkbenchText("linkRemoteUnavailable"),
            );
          const scope = captureApiScope();
          const { workspace, projectId } = scope;
          const value = await api<LinkAuthorization>(
            apiUrl(`${ROOT}/authorizations`, workspace, projectId),
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...connectionInput, authModeId: modeId }),
            },
            scope,
          );
          attemptTargets.current.set(value.id, {
            target: apiUrl(
              `${ROOT}/authorizations/${encodeURIComponent(value.id)}`,
              workspace,
              projectId,
            ),
            scope,
          });
          return value;
        },
        status: (id) => {
          const attempt = attemptTargets.current.get(id)!;
          return api<LinkAuthorization>(attempt.target, {}, attempt.scope);
        },
        respond: (id, response) => {
          const attempt = attemptTargets.current.get(id)!;
          const target = new URL(attempt.target, window.location.origin);
          target.pathname += "/responses";
          return api<LinkAuthorization>(
            target.pathname + target.search,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(response),
            },
            attempt.scope,
          );
        },
        cancel: async (id) => {
          if (handoffs.current.has(id)) return;
          const attempt = attemptTargets.current.get(id);
          if (!attempt) return;
          await api(attempt.target, { method: "DELETE", keepalive: true }, attempt.scope);
          attemptTargets.current.delete(id);
        },
      }),
    [],
  );
  const flow = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const generic =
    snapshot?.capabilities.authorizationSteps === 1 && Boolean(editor?.provider.authModes);
  const genericPending = generic && flow.authorization?.state === "pending";
  const [reload, setReload] = React.useState(0);
  const mounted = React.useRef(false);
  const lifecycle = React.useRef(0);
  const editorElement = React.useRef<HTMLElement>(null);
  const editorFocus = useLinkEditorFocus(editorElement);
  const initialFocus = React.useRef<LinkFocusLease | null>(null);
  const returnFocus = React.useRef<LinkFocusLease | null>(null);
  const flowFocus = React.useRef<LinkFocusLease | null>(null);
  const editorOpener = React.useRef<{
    source: HTMLElement;
    connection?: string;
    provider: string;
  } | null>(null);
  const manageButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const addButtons = React.useRef(new Map<string, HTMLButtonElement>());
  const searchInput = React.useRef<HTMLInputElement>(null);
  const editorErrorElement = React.useRef<HTMLParagraphElement>(null);
  const [editorError, setEditorError] = React.useState("");
  const [errorFocus, setErrorFocus] = React.useState<LinkFocusLease | null>(null);
  const write = React.useRef<AbortController | undefined>(undefined);
  const authUrl = React.useRef<string | undefined>(undefined);
  const authScope = React.useRef<ApiScope | undefined>(undefined);
  const read = React.useRef<AbortController | undefined>(undefined);
  const callbacks = React.useRef({ onAuthLost, onDirtyChange });
  callbacks.current = { onAuthLost, onDirtyChange };
  const dirty =
    busy ||
    flow.busy ||
    genericPending ||
    authorization?.state === "pending" ||
    Boolean(
      editor &&
      (editor.token || editor.label !== (editor.original?.label ?? editor.provider.displayName)),
    );

  const report = React.useCallback((cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) callbacks.current.onAuthLost();
    else
      setError(cause instanceof Error ? cause.message : currentWorkbenchText("linkOperationRetry"));
  }, []);

  const captureEditorOperation = () => {
    editorFocus.discard(flowFocus.current);
    const source = document.activeElement;
    flowFocus.current = editorElement.current?.contains(source)
      ? editorFocus.capture(source)
      : editorOpener.current?.source === source
        ? editorFocus.capture(source, true)
        : null;
    setEditorError("");
    return flowFocus.current;
  };
  const reportEditor = (
    cause: unknown,
    lease: LinkFocusLease | null = null,
    scope = editorElement.current,
  ) => {
    if (
      !(cause instanceof ApiError && cause.status === 401) &&
      scope &&
      scope === editorElement.current
    ) {
      setEditorError(cause instanceof Error ? cause.message : translate("linkOperationRetry"));
      setErrorFocus(lease);
    } else {
      editorFocus.discard(lease);
      report(cause);
    }
  };
  React.useLayoutEffect(() => {
    if (editor) {
      if (initialFocus.current) {
        const lease = initialFocus.current;
        initialFocus.current = null;
        editorFocus.finish(
          lease,
          editorElement.current?.querySelector<HTMLElement>(
            "input:not(:disabled), button:not(:disabled)",
          ) ?? null,
          true,
        );
      }
      if (errorFocus && !busy && !flow.busy) {
        setErrorFocus(null);
        editorFocus.finish(errorFocus, editorErrorElement.current);
      }
    } else if (!busy && !flow.busy && authorization?.state !== "pending") {
      const lease = returnFocus.current;
      returnFocus.current = null;
      const opener = editorOpener.current;
      editorOpener.current = null;
      const target = opener?.source.isConnected
        ? opener.source
        : opener?.connection
          ? manageButtons.current.get(opener.connection)
          : opener
            ? addButtons.current.get(opener.provider)
            : null;
      editorFocus.finish(
        lease,
        target?.isConnected && !target.matches(":disabled") ? target : searchInput.current,
      );
    }
  }, [authorization?.state, busy, editor, editorFocus, errorFocus, flow.busy]);
  React.useLayoutEffect(() => {
    const scope = editorElement.current;
    if (!editor || !scope) return;
    let active = true;
    const reveal = () => {
      const focused = document.activeElement;
      if (!active || !(focused instanceof HTMLElement) || !scope.contains(focused)) return;
      const bounds = scope.getBoundingClientRect(),
        box = focused.getBoundingClientRect();
      const top = bounds.top + scope.clientTop,
        bottom = top + scope.clientHeight;
      if (box.top < top) scope.scrollTop += box.top - top;
      else if (box.bottom > bottom) scope.scrollTop += box.bottom - bottom;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(scope);
    scope.addEventListener("focusin", reveal);
    window.addEventListener("resize", reveal);
    return () => {
      active = false;
      observer.disconnect();
      scope.removeEventListener("focusin", reveal);
      window.removeEventListener("resize", reveal);
    };
  }, [Boolean(editor)]);

  React.useEffect(() => {
    callbacks.current.onDirtyChange?.(dirty);
  }, [dirty]);
  React.useEffect(() => {
    mounted.current = true;
    const instance = ++lifecycle.current;
    return () => {
      mounted.current = false;
      callbacks.current.onDirtyChange?.(false);
      write.current?.abort();
      // StrictMode reattaches this same effect synchronously.
      queueMicrotask(() => {
        if (lifecycle.current === instance) controller.dispose();
      });
      if (authUrl.current)
        void api(authUrl.current, { method: "DELETE", keepalive: true }, authScope.current).catch(
          () => {},
        );
    };
  }, [controller]);
  React.useEffect(() => {
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    void api<LinkSnapshot>(ROOT, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSnapshot(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) report(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [reload, configurationVersion, report]);

  React.useEffect(() => {
    if (!generic) return;
    if (flow.error) {
      const lease = flowFocus.current;
      flowFocus.current = null;
      reportEditor(flow.error, lease);
    } else if (!flow.busy) {
      editorFocus.discard(flowFocus.current);
      flowFocus.current = null;
    }
    if (flow.authorization?.state === "connected" && flow.authorization.connection) {
      setEditor(undefined);
      setNotice(currentWorkbenchText("linkAuthorized"));
      setReload((value) => value + 1);
    }
  }, [generic, flow.authorization, flow.error, report]);

  React.useEffect(() => {
    if (!snapshot?.remoteCleanupPending) return;
    const timer = setInterval(() => setReload((value) => value + 1), 30_000);
    return () => clearInterval(timer);
  }, [snapshot?.remoteCleanupPending]);

  React.useEffect(() => {
    if (authorization?.state !== "pending" || !authUrl.current) return;
    const url = authUrl.current;
    const scope = authScope.current;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await api<LinkAuthorization>(url, { signal: controller.signal }, scope);
        if (controller.signal.aborted || authUrl.current !== url) return;
        setAuthorization(next);
        if (next.state === "connected") {
          authUrl.current = undefined;
          setEditor(undefined);
          setNotice(currentWorkbenchText("linkAuthorized"));
          setReload((value) => value + 1);
        } else if (next.state !== "pending") {
          authUrl.current = undefined;
          setError(
            next.state === "cancelled"
              ? currentWorkbenchText("linkCancelled")
              : currentWorkbenchText("linkIncomplete"),
          );
        } else timer = setTimeout(() => void poll(), 2_000);
      } catch (cause) {
        if (controller.signal.aborted || authUrl.current !== url) return;
        report(cause);
        if (cause instanceof ApiError && [401, 404].includes(cause.status)) {
          authUrl.current = undefined;
          setAuthorization((current) => (current ? { ...current, state: "failed" } : undefined));
        } else {
          timer = setTimeout(() => void poll(), 4_000);
        }
      }
    };
    timer = setTimeout(() => void poll(), 1_000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [authorization?.id, authorization?.state, report]);

  async function operation<T>(
    run: (signal: AbortSignal) => Promise<T>,
    accept: (result: T) => void,
  ) {
    if (write.current) return;
    const controller = new AbortController();
    const scope = editorElement.current;
    const lease = scope?.contains(document.activeElement) ? editorFocus.capture() : null;
    setEditorError("");
    write.current = controller;
    read.current?.abort();
    setBusy(true);
    setLoading(false);
    setError("");
    setNotice("");
    try {
      const result = await run(controller.signal);
      if (mounted.current && !controller.signal.aborted) accept(result);
      editorFocus.discard(lease);
    } catch (cause) {
      if (mounted.current && !controller.signal.aborted) {
        reportEditor(cause, lease, scope);
        if (cause instanceof ApiError && [409, 503].includes(cause.status))
          setReload((value) => value + 1);
      }
    } finally {
      if (write.current === controller) write.current = undefined;
      if (mounted.current) setBusy(false);
    }
  }
  function mutate<T>(
    path: string,
    method: string,
    body: unknown,
    signal: AbortSignal,
    scope?: ApiScope,
  ) {
    return api<T>(
      path,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      },
      scope,
    );
  }
  function input(): LinkConnectionInput {
    return {
      providerId: editor!.provider.id,
      methodId: editor!.methodId,
      label: editor!.label.trim(),
      expectedRevision: editor!.original?.revision ?? null,
      ...(editor!.original ? { connectionId: editor!.original.id } : {}),
    };
  }
  function saved() {
    setEditor(undefined);
    setCli(undefined);
    setNotice(translate("linkSaved"));
    setReload((value) => value + 1);
  }
  function openEditor(
    provider: LinkProviderView,
    original?: MaskedLinkConnection,
    source = document.activeElement,
  ) {
    if (
      remoteFeature &&
      remoteFeature.state !== "ready" &&
      (provider.connectionMethods.every((method) => method.executionRuntime === "server") ||
        (original &&
          provider.connectionMethods.some(
            (method) => method.id === original.methodId && method.executionRuntime === "server",
          )))
    ) {
      if (remoteFeature.state === "sign-in") window.location.assign("/");
      else setNotice(accountFeatureMessage(remoteFeature) || translate("linkRemoteUnavailable"));
      return;
    }
    provider = accountLinkMethods(provider, remoteFeature);
    if (busy || flow.busy || genericPending || authorization?.state === "pending") return;
    if (dirty && !window.confirm(translate("linkDiscardCurrent"))) return;
    controller.reset();
    // A new connection follows the provider default across all methods. Managing
    // an existing connection keeps its explicit credential/runtime method.
    const preferred = original
      ? selectPreferredLinkAuthMode(provider, original.methodId)
      : selectPreferredLinkAuthMode(provider);
    const method = original
      ? provider.connectionMethods.find((item) => item.id === original.methodId)
      : (provider.connectionMethods.find((item) => item.id === preferred?.methodId) ??
        provider.connectionMethods.find(
          (item) => item.executionRuntime === "local" && item.availability === "available",
        ));
    if (!method) {
      setError(translate("linkAuthMethodUnavailable"));
      return;
    }
    editorFocus.discard(initialFocus.current);
    editorFocus.discard(returnFocus.current);
    editorFocus.discard(flowFocus.current);
    initialFocus.current = editorFocus.capture(source);
    returnFocus.current = editorFocus.capture(source, true);
    flowFocus.current = null;
    editorOpener.current =
      source instanceof HTMLElement
        ? { source, connection: original?.id, provider: provider.id }
        : null;
    setEditorError("");
    const next: Editor = {
      provider,
      original,
      methodId: method.id,
      label: original?.label ?? provider.displayName,
      token: "",
    };
    setEditor(next);
    setCli(undefined);
    setAuthorization(undefined);
    setAuthModeId(preferred?.id);
    setError("");
    setNotice("");
    if (!original && snapshot?.capabilities.authorizationSteps === 1 && preferred)
      void beginGeneric(next, preferred);
  }
  async function beginGeneric(next: Editor, mode: LinkAuthMode) {
    if (
      remoteFeature &&
      remoteFeature.state !== "ready" &&
      next.provider.connectionMethods.some(
        (method) => method.id === mode.methodId && method.executionRuntime === "server",
      )
    )
      return;
    if (!mode.available || !next.label.trim()) return;
    captureEditorOperation();
    if (controller.getSnapshot().authorization?.state === "pending") {
      await controller.cancel();
      if (controller.getSnapshot().authorization?.state === "pending") return;
    }
    setError("");
    setAuthModeId(mode.id);
    setEditor({ ...next, methodId: mode.methodId });
    const scope = { workspace: getApiWorkspace() ?? "", projectId: getApiProject() };
    const value = await controller.begin(
      {
        providerId: next.provider.id,
        methodId: mode.methodId,
        label: next.label.trim(),
        expectedRevision: next.original?.revision ?? null,
        ...(next.original ? { connectionId: next.original.id } : {}),
      },
      mode.id,
    );
    if (value?.state !== "pending" || getLinkAuthorizationStep(value)?.kind !== "redirect") return;
    try {
      if (snapshot?.capabilities.browserHandoff === 1) {
        const attempt = attemptTargets.current.get(value.id)!;
        const target = new URL(attempt.target, window.location.origin);
        target.pathname += "/browser";
        const handoff = await api<{ launchUrl: string }>(
          target.pathname + target.search,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          },
          attempt.scope,
        );
        const launch = new URL(handoff.launchUrl);
        if (
          launch.origin !== window.location.origin ||
          launch.pathname !== "/link/authorize" ||
          launch.username ||
          launch.password ||
          launch.hash ||
          launch.searchParams.size !== 1 ||
          !/^[A-Za-z0-9_-]{43}$/.test(launch.searchParams.get("ticket") ?? "")
        )
          throw new Error(translate("linkInvalidBrowserEntry"));
        if (
          controller.getSnapshot().authorization?.id === value.id &&
          controller.getSnapshot().authorization?.state === "pending"
        )
          setBrowserLaunch({ id: value.id, url: launch.href });
        return;
      }
      const issuer = snapshot?.remoteServer?.issuer;
      if (!issuer) throw new Error(translate("linkAuthorizationServiceMissing"));
      const url = rememberRemoteLink(value, issuer, scope);
      handoffs.current.add(value.id);
      flushSync(() => {
        setEditor(undefined);
        callbacks.current.onDirtyChange?.(false);
      });
      window.location.assign(url);
    } catch (cause) {
      await controller.cancel();
      reportEditor(cause);
    }
  }
  async function cancelAuthorization() {
    if (genericPending) {
      captureEditorOperation();
      await controller.cancel();
      if (controller.getSnapshot().authorization?.state === "cancelled")
        setNotice(translate("linkCancelled"));
      return;
    }
    if (!authUrl.current) return;
    const url = authUrl.current;
    const scope = authScope.current;
    await operation(
      (signal) => api(url, { method: "DELETE", signal }, scope),
      () => {
        authUrl.current = undefined;
        setAuthorization(undefined);
        setNotice(translate("linkCancelled"));
      },
    );
  }
  function closeEditor() {
    if (generic) {
      captureEditorOperation();
      void controller.cancel().then(() => {
        if (controller.getSnapshot().authorization?.state !== "pending") setEditor(undefined);
      });
    } else if (!unavailable && (!dirty || window.confirm(translate("linkDiscardChanges"))))
      setEditor(undefined);
  }
  function disconnect(connection: MaskedLinkConnection, scope = captureApiScope()) {
    if (
      generic &&
      controller.getSnapshot().authorization?.state === "pending" &&
      editor?.original?.id === connection.id
    ) {
      void controller.cancel().then(() => {
        if (controller.getSnapshot().authorization?.state !== "pending")
          disconnect(connection, scope);
      });
      return;
    }
    const pendingUrl =
      editor?.original?.id === connection.id && authorization?.state === "pending"
        ? authUrl.current
        : undefined;
    const target = apiUrl(
      `${ROOT}/connections/${encodeURIComponent(connection.id)}`,
      scope.workspace,
      scope.projectId,
    );
    const pendingScope = authScope.current;
    void operation(
      async (signal) => {
        if (pendingUrl) {
          try {
            await api(pendingUrl, { method: "DELETE", signal }, pendingScope);
          } catch (cause) {
            if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
          }
          if (mounted.current && !signal.aborted && authUrl.current === pendingUrl) {
            authUrl.current = undefined;
            setAuthorization(undefined);
          }
        }
        return mutate(target, "DELETE", { expectedRevision: connection.revision }, signal, scope);
      },
      () => {
        if (editor?.original?.id === connection.id) setEditor(undefined);
        setDeleting(undefined);
        setReload((value) => value + 1);
        setNotice(translate("linkDisconnected"));
      },
    );
  }
  const method = editor?.provider.connectionMethods.find((item) => item.id === editor.methodId);
  const pending = authorization?.state === "pending";
  const unavailable = busy || flow.busy || pending || genericPending;
  const needle = query.trim().toLowerCase();
  const providers = (snapshot?.providers ?? [])
    .map((provider) => accountLinkMethods(provider, remoteFeature))
    .filter(
      (provider) =>
        provider.connectionMethods.length > 0 &&
        (snapshot?.capabilities.authorizationSteps !== 1 ||
          (remoteFeature?.state === "pending" &&
            provider.connectionMethods.some((method) => method.executionRuntime === "server")) ||
          (remoteFeature?.state === "sign-in" &&
            provider.connectionMethods.some((method) => method.executionRuntime === "server")) ||
          provider.authModes?.some((mode) => mode.available)) &&
        `${provider.displayName} ${provider.description.zh} ${provider.description.en}`
          .toLowerCase()
          .includes(needle),
    );
  // The Host assigns new connection IDs. A legacy provider/method ID in the
  // list is another account, not the revision target of a create-only request.
  const original = editor?.original;
  const latest = original && snapshot?.connections.find((item) => item.id === original.id);
  const conflict = !!(original && snapshot && latest?.revision !== original.revision);
  React.useEffect(() => {
    if (
      remoteFeature &&
      remoteFeature.state !== "ready" &&
      editor?.provider.connectionMethods.some(
        (method) => method.id === editor.methodId && method.executionRuntime === "server",
      )
    ) {
      void controller.cancel();
      setEditor(undefined);
    }
  }, [remoteFeature?.state, editor, controller]);

  return (
    <section className="hub-links">
      <header className="links-heading">
        <div>
          <h1>Link</h1>
          <p>{translate("linkPurpose")}</p>
        </div>
        <button
          onClick={() => {
            setError("");
            setReload((value) => value + 1);
          }}
          disabled={busy || loading}
        >
          {translate("manageRefresh")}
        </button>
      </header>
      {!!snapshot?.remoteCleanupPending && (
        <p role="status" className="links-muted">
          {translate("linkCleanupPending", { count: snapshot.remoteCleanupPending })}
        </p>
      )}
      <p className="links-host">{translate("linkHostExplanation", { host: hostLabel })}</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="links-notice" role="status">
          {notice}
        </p>
      )}
      {loading && !snapshot && <p role="status">{translate("linkLoading")}</p>}
      <h2>{translate("connected")}</h2>
      {snapshot && snapshot.connections.length === 0 && (
        <p className="links-muted">{translate("linkEmpty")}</p>
      )}
      <div className="links-connections">
        {snapshot?.connections.map((connection) => {
          const provider = snapshot.providers.find((item) => item.id === connection.providerId);
          return (
            <article key={connection.id} className="links-connection">
              <div>
                <strong>{connection.label}</strong>
                <p>
                  {provider?.displayName ?? connection.providerId} ·{" "}
                  {connection.account?.label ??
                    connection.account?.id ??
                    translate("linkAuthorizedAccount")}
                </p>
                <span className={`links-state ${connection.status === "connected" ? "ready" : ""}`}>
                  {translate(statuses[connection.status])}
                </span>
                <small>
                  {connection.authSource === "remote-link"
                    ? translate("linkIndependentAuthorization")
                    : connection.authSource === "cli-session"
                      ? translate("linkCliLogin")
                      : connection.authSource === "browser-oauth"
                        ? translate("linkBrowserAuthorization")
                        : "Token"}
                  {connection.expiresAt
                    ? translate("linkExpires", {
                        0: new Date(connection.expiresAt).toLocaleString(websiteLocale()),
                      })
                    : ""}
                </small>
                {connection.account?.resources.length ? (
                  <p>{connection.account.resources.join("、")}</p>
                ) : null}
              </div>
              <div className="links-actions">
                {connection.editable ? (
                  <>
                    <button
                      disabled={
                        unavailable ||
                        !provider ||
                        (remoteFeature !== null &&
                          remoteFeature.state !== "ready" &&
                          provider.connectionMethods.some(
                            (method) =>
                              method.id === connection.methodId &&
                              method.executionRuntime === "server",
                          ))
                      }
                      ref={(node) => {
                        if (node) manageButtons.current.set(connection.id, node);
                        else manageButtons.current.delete(connection.id);
                      }}
                      onClick={(event) =>
                        provider && openEditor(provider, connection, event.currentTarget)
                      }
                    >
                      {translate("linkManageConnection")}
                    </button>
                    <button disabled={busy} onClick={() => setDeleting(connection)}>
                      {translate("linkDisconnect")}
                    </button>
                  </>
                ) : (
                  <small>{translate("linkProjectSettings")}</small>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {deleting && (
        <div
          className="links-confirm"
          role="alertdialog"
          aria-label={translate("linkDisconnectTitle")}
        >
          <p>{translate("linkDisconnectQuestion", { name: deleting.label })}</p>
          <button disabled={busy} onClick={() => disconnect(deleting)}>
            {translate("linkConfirmDisconnect")}
          </button>
          <button disabled={busy} onClick={() => setDeleting(undefined)}>
            {translate("cancel")}
          </button>
        </div>
      )}
      {editor && method && (
        <>
          <div className="links-editor-backdrop" aria-hidden="true" />
          <section
            className="links-editor"
            ref={editorElement}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape") {
                event.preventDefault();
                closeEditor();
              }
              if (event.key !== "Tab") return;
              const controls = Array.from(
                editorElement.current?.querySelectorAll<HTMLElement>(
                  'button:not(:disabled), input:not(:disabled), a[href], summary, [tabindex]:not([tabindex="-1"])',
                ) ?? [],
              ).filter(
                (node) =>
                  node.getClientRects().length > 0 &&
                  getComputedStyle(node).visibility !== "hidden",
              );
              if (!controls?.length) return;
              const first = controls[0],
                last = controls[controls.length - 1];
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
              } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
              }
            }}
            role="dialog"
            aria-modal="true"
            aria-label={translate("linkProviderSettings", { 0: editor.provider.displayName })}
          >
            <div className="links-heading">
              <h2>
                {editor.provider.displayName} ·{" "}
                {editor.original
                  ? translate("linkManageConnection")
                  : translate("manageAddConnection")}
              </h2>
              <button disabled={!generic && unavailable} onClick={closeEditor}>
                {translate("manageOff")}
              </button>
            </div>
            {editorError && (
              <p
                ref={editorErrorElement}
                className="form-error links-editor-error"
                role="alert"
                tabIndex={0}
                aria-label={translate("linkOperationFailed")}
              >
                {editorError}
              </p>
            )}
            <label>
              {translate("manageConnectionName")}
              <input
                maxLength={100}
                value={editor.label}
                disabled={unavailable}
                onChange={(event) => setEditor({ ...editor, label: event.target.value })}
              />
            </label>
            {conflict && (
              <div className="links-conflict" role="alert">
                <p>{translate("linkUpdatedElsewhere")}</p>
                <button
                  disabled={unavailable}
                  onClick={() => setEditor({ ...editor, original: latest || undefined })}
                >
                  {translate("linkReloadKeepInput")}
                </button>
              </div>
            )}
            {generic ? (
              <div className="links-authorization">
                <p className="links-muted">
                  {method.executionRuntime === "server"
                    ? translate("linkServerKeepsAuthorization")
                    : translate("linkSavedOnHost", { 0: hostLabel })}
                </p>
                {flow.authorization ? (
                  <LinkAuthorizationStepView
                    authorization={flow.authorization}
                    labels={language === "en" ? englishLinkAuthorizationLabels : undefined}
                    busy={
                      flow.busy ||
                      !!conflict ||
                      (snapshot?.capabilities.browserHandoff === 1 &&
                        getLinkAuthorizationStep(flow.authorization)?.kind === "redirect" &&
                        browserLaunch?.id !== flow.authorization.id)
                    }
                    onRespond={(response) => {
                      captureEditorOperation();
                      void controller.respond(response);
                    }}
                    onOpenUrl={(url) => {
                      const external =
                        snapshot?.capabilities.browserHandoff === 1 &&
                        getLinkAuthorizationStep(flow.authorization!)?.kind === "redirect";
                      const target = external
                        ? browserLaunch && browserLaunch.id === flow.authorization?.id
                          ? browserLaunch.url
                          : undefined
                        : url;
                      if (target) window.open(target, "_blank", "noopener,noreferrer");
                    }}
                    onCopy={(value) => {
                      void navigator.clipboard?.writeText(value).catch(report);
                    }}
                  />
                ) : (
                  <button
                    disabled={flow.busy || !!conflict || !editor.label.trim()}
                    onClick={() => {
                      const selected =
                        editor.provider.authModes?.find(
                          (mode) => mode.id === authModeId && mode.available,
                        ) ?? selectPreferredLinkAuthMode(editor.provider, editor.methodId);
                      if (selected) void beginGeneric(editor, selected);
                    }}
                  >
                    {flow.busy
                      ? translate("linkConnecting")
                      : editor.original
                        ? translate("linkReconnect")
                        : translate("linkStartConnection")}
                  </button>
                )}
                <div className="links-actions">
                  {genericPending && (
                    <button disabled={flow.busy} onClick={() => void cancelAuthorization()}>
                      {translate("linkCancelAuthorization")}
                    </button>
                  )}
                  {flow.authorization && flow.authorization.state !== "pending" && (
                    <button
                      disabled={flow.busy || !!conflict || !editor.label.trim()}
                      onClick={() => {
                        const selected = editor.provider.authModes?.find(
                          (mode) => mode.id === authModeId && mode.available,
                        );
                        if (selected) void beginGeneric(editor, selected);
                      }}
                    >
                      {translate("linkReconnect")}
                    </button>
                  )}
                </div>
                <details className="links-other-methods">
                  <summary>{translate("linkOtherMethods")}</summary>
                  <div className="links-methods">
                    {editor.provider.authModes?.map((mode) => (
                      <button
                        key={mode.id}
                        disabled={
                          flow.busy || !mode.available || !!conflict || !editor.label.trim()
                        }
                        title={mode.unavailableReason}
                        onClick={() => void beginGeneric(editor, mode)}
                      >
                        {mode.label}
                        {mode.id === authModeId ? translate("linkCurrentMethod") : ""}
                      </button>
                    ))}
                  </div>
                </details>
                {editor.original && (
                  <button
                    disabled={unavailable || !!conflict || !editor.label.trim()}
                    onClick={() =>
                      void operation(
                        (signal) =>
                          mutate(
                            `${ROOT}/connections/${encodeURIComponent(editor.original!.id)}`,
                            "PATCH",
                            {
                              label: editor.label.trim(),
                              expectedRevision: editor.original!.revision,
                            },
                            signal,
                          ),
                        saved,
                      )
                    }
                  >
                    {translate("linkSaveName")}
                  </button>
                )}
              </div>
            ) : (
              <>
                {method.browserAuth && (
                  <div className="links-auth-option">
                    <h3>{translate("linkBrowserAuthorization")}</h3>
                    {editor.provider.deviceAuth?.configured ? (
                      <button
                        disabled={unavailable || !editor.label.trim() || !!conflict}
                        onClick={() => {
                          const workspace = getApiWorkspace() ?? "";
                          const projectId = getApiProject();
                          const scope = { workspace, projectId };
                          const target = apiUrl(
                            `${ROOT}/authorizations/device`,
                            workspace,
                            projectId,
                          );
                          void operation(
                            (signal) =>
                              mutate<LinkAuthorization>(target, "POST", input(), signal, scope),
                            (value) => {
                              authUrl.current = apiUrl(
                                `${ROOT}/authorizations/${encodeURIComponent(value.id)}`,
                                workspace,
                                projectId,
                              );
                              authScope.current = scope;
                              setAuthorization(value);
                            },
                          );
                        }}
                      >
                        {translate("linkStartAuthorization")}
                      </button>
                    ) : (
                      <p className="links-muted">
                        {translate("linkBrowserUnavailable", { host: hostLabel })}
                      </p>
                    )}
                    {pending && authorization.prompt && (
                      <div className="links-device-code" role="status">
                        <p>{translate("linkCodeInstruction")}</p>
                        <strong>{authorization.prompt.userCode}</strong>
                        <p>
                          {safeLinkUrl(
                            authorization.prompt.verificationUriComplete ??
                              authorization.prompt.verificationUri,
                          ) && (
                            <a
                              href={safeLinkUrl(
                                authorization.prompt.verificationUriComplete ??
                                  authorization.prompt.verificationUri,
                              )}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {translate("linkOpenProviderPage")}
                            </a>
                          )}
                        </p>
                        <p>
                          {translate("linkAutoSaveExpiry", {
                            time: new Date(authorization.prompt.expiresAt).toLocaleTimeString(
                              websiteLocale(),
                            ),
                          })}
                        </p>
                        <button disabled={busy} onClick={() => void cancelAuthorization()}>
                          {translate("linkCancelAuthorization")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {method.quickAuth && (
                  <div className="links-auth-option">
                    <h3>{translate("linkUseCli")}</h3>
                    <p>
                      {translate("linkCliRequirement", {
                        host: hostLabel,
                        command: method.quickAuth.command,
                      })}
                    </p>
                    <button
                      disabled={unavailable}
                      onClick={() =>
                        void operation(
                          (signal) =>
                            api<CliStatus>(
                              `${ROOT}/providers/${encodeURIComponent(editor.provider.id)}/cli`,
                              { signal },
                            ),
                          setCli,
                        )
                      }
                    >
                      {translate("linkCheckLogin")}
                    </button>
                    {cli && (
                      <p role="status">
                        {cli.authenticated
                          ? cli.account
                            ? translate("linkCliAccount", { account: cli.account })
                            : translate("linkCliSignedIn")
                          : cli.installed
                            ? translate("linkCliNotSignedIn")
                            : translate("linkCliNotInstalled")}
                      </p>
                    )}
                    {cli?.authenticated && (
                      <button
                        disabled={unavailable || !editor.label.trim() || !!conflict}
                        onClick={() =>
                          void operation(
                            (signal) => mutate(`${ROOT}/connections/cli`, "POST", input(), signal),
                            saved,
                          )
                        }
                      >
                        {translate("linkBindLogin")}
                      </button>
                    )}
                  </div>
                )}
                {method.authKind === "token" && (
                  <form
                    className="links-auth-option"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (unavailable || conflict) return;
                      void operation(
                        (signal) =>
                          editor.original && !editor.token.trim()
                            ? mutate(
                                `${ROOT}/connections/${encodeURIComponent(editor.original.id)}`,
                                "PATCH",
                                {
                                  label: editor.label.trim(),
                                  expectedRevision: editor.original.revision,
                                },
                                signal,
                              )
                            : mutate(
                                `${ROOT}/connections/token`,
                                "POST",
                                { ...input(), token: editor.token.trim() },
                                signal,
                              ),
                        saved,
                      );
                    }}
                  >
                    <h3>
                      {editor.original ? translate("linkNameAndToken") : translate("linkUseToken")}
                    </h3>
                    {method.authGuide && (
                      <>
                        <p>{localizeLinkText(method.authGuide.summary, language)}</p>
                        <div className="links-actions">
                          {safeLinkUrl(method.authGuide.createCredentialUrl) && (
                            <a
                              href={safeLinkUrl(method.authGuide.createCredentialUrl)}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {translate("linkCreateCredential")}
                            </a>
                          )}
                          {safeLinkUrl(method.authGuide.docsUrl) && (
                            <a
                              href={safeLinkUrl(method.authGuide.docsUrl)}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {translate("linkAuthInstructions")}
                            </a>
                          )}
                        </div>
                        <details>
                          <summary>{translate("linkAuthPermissions")}</summary>
                          <ul>
                            {method.authGuide.permissions.map((permission) => (
                              <li key={permission.id}>
                                {permission.label}（
                                {permission.level === "required"
                                  ? translate("linkRequired")
                                  : translate("manageOptional")}
                                ）
                                {permission.description
                                  ? translate("linkPermissionDescription", {
                                      description: localizeLinkText(
                                        permission.description,
                                        language,
                                      ),
                                    })
                                  : ""}
                              </li>
                            ))}
                          </ul>
                          <ol>
                            {method.authGuide.steps.map((step, index) => (
                              <li key={index}>{localizeLinkText(step, language)}</li>
                            ))}
                          </ol>
                        </details>
                      </>
                    )}
                    <label>
                      {method.tokenLabel ?? editor.provider.tokenLabel}
                      <input
                        type="password"
                        autoComplete="off"
                        value={editor.token}
                        disabled={unavailable}
                        placeholder={
                          editor.original
                            ? translate("linkKeepAuthorization")
                            : (method.tokenPlaceholder ?? editor.provider.tokenPlaceholder)
                        }
                        onChange={(event) => setEditor({ ...editor, token: event.target.value })}
                        required={!editor.original}
                        maxLength={16384}
                      />
                    </label>
                    <button
                      type="submit"
                      className="send"
                      disabled={unavailable || !!conflict || !editor.label.trim()}
                    >
                      {busy
                        ? translate("linkValidating")
                        : editor.token.trim() || !editor.original
                          ? translate("linkValidateAndSave")
                          : translate("linkSaveName")}
                    </button>
                  </form>
                )}
              </>
            )}
            <details>
              <summary>
                {generic ? translate("linkSupportedActions") : translate("linkAvailableActions")}（
                {editor.provider.actions.length}）
              </summary>
              {generic && <p className="links-muted">{translate("linkAuthorizedActions")}</p>}
              <ul>
                {editor.provider.actions.map((action) => (
                  <li key={action.id}>
                    <strong>{action.title}</strong>
                    {action.risk === "write" ? translate("linkApprovalNeeded") : ""}
                    <p>{action.description}</p>
                  </li>
                ))}
              </ul>
            </details>
          </section>
        </>
      )}
      <div className="links-heading">
        <h2>{translate("linkAddService")}</h2>
        <input
          type="search"
          aria-label={translate("linkSearchServices")}
          ref={searchInput}
          placeholder={translate("linkSearchProvider")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="links-providers">
        {providers.map((provider) => {
          const existing = snapshot?.connections.find(
            (connection) => connection.providerId === provider.id,
          );
          return (
            <article key={provider.id} className="links-provider">
              <div className={`links-brand accent-${provider.accent}`} aria-hidden="true">
                {provider.brandText}
              </div>
              <h3>{provider.displayName}</h3>
              <p>{localizeLinkText(provider.description, language)}</p>
              <small>{translate("linkActionCount", { count: provider.actions.length })}</small>
              <button
                disabled={
                  unavailable ||
                  (remoteFeature?.state === "pending" &&
                    provider.connectionMethods.every(
                      (method) => method.executionRuntime === "server",
                    )) ||
                  (snapshot?.capabilities.authorizationSteps !== 1 &&
                    !!(existing && !existing.editable))
                }
                ref={(node) => {
                  if (node) addButtons.current.set(provider.id, node);
                  else addButtons.current.delete(provider.id);
                }}
                onClick={(event) =>
                  openEditor(
                    provider,
                    snapshot?.capabilities.authorizationSteps === 1 ? undefined : existing,
                    event.currentTarget,
                  )
                }
              >
                {remoteFeature?.state === "sign-in" &&
                provider.connectionMethods.every((method) => method.executionRuntime === "server")
                  ? translate("linkAfterSignIn")
                  : remoteFeature?.state === "pending" &&
                      provider.connectionMethods.every(
                        (method) => method.executionRuntime === "server",
                      )
                    ? translate("linkConnectionUnavailable")
                    : snapshot?.capabilities.authorizationSteps === 1
                      ? translate("manageAddConnection")
                      : existing
                        ? existing.editable
                          ? translate("linkManageConnection")
                          : translate("linkProjectSettings")
                        : translate("manageAddConnection")}
              </button>
            </article>
          );
        })}
      </div>
      {snapshot && providers.length === 0 && (
        <p className="links-muted">{translate("linkNoMatchingServices")}</p>
      )}
    </section>
  );
}
