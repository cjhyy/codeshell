import type {
  MobileClientEvent,
  MobileComposerCatalog,
  MobileComposerTarget,
  MobileServerEvent,
  MobileRemotePermissionMode as Mode,
} from "@cjhyy/code-shell-core";
import { useEffect, useMemo, useRef, useState } from "react";
import { notifyFailure, notifyLocal } from "./useRemoteNotice.js";

type Reply = Extract<MobileServerEvent, { type: "composer.result" }>;
export type ComposerReceiver = (event: Reply, generation: number) => void;

function sameTarget(a: MobileComposerTarget | undefined, b: MobileComposerTarget) {
  return (
    a?.id === b.id &&
    a.kind === b.kind &&
    (a.kind === "work" || (b.kind !== "work" && a.sessionId === b.sessionId))
  );
}

export function useComposerCatalog({
  generation,
  target,
  selection,
  state,
  send,
  receive,
  pending,
  notice,
  commit,
}: {
  generation?: number;
  target?: MobileComposerTarget;
  selection: string;
  state: string;
  send: (event: MobileClientEvent, generation?: number) => boolean;
  receive: { current: ComposerReceiver | undefined };
  pending: { current: boolean };
  notice: (text: string) => void;
  commit: (target: MobileComposerTarget, mode: Mode) => void;
}) {
  const [result, setResult] = useState<{ key: string; catalog: MobileComposerCatalog }>();
  const [changing, setChanging] = useState(false);
  const key =
    generation !== undefined && target ? JSON.stringify([generation, selection, target]) : "";
  const current = useRef(key);
  current.current = key;
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const [refresh, setRefresh] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const read = useRef<(force?: boolean) => void>(() => {});
  useEffect(() => {
    setResult(undefined);
    pending.current = false;
    setChanging(false);
    if (!key || !target || generation === undefined) return;
    let freshUntil = 0;
    // Bound to this selection and socket. Older Hosts never issue a revision,
    // so their strict three-field request is unchanged.
    let options: Pick<MobileComposerCatalog, "commands" | "models" | "optionsRevision"> | undefined;
    const request = (mode?: Mode, revision?: string) => {
      if (key !== current.current || pending.current) return;
      const requestId =
        globalThis.crypto?.randomUUID?.() ?? "composer-" + Date.now() + Math.random();
      const change = mode && revision;
      const finish = () => {
        clearTimeout(timer.current);
        receive.current = undefined;
        pending.current = false;
        setChanging(false);
      };
      clearTimeout(timer.current);
      if (change) {
        pending.current = true;
        setChanging(true);
        timer.current = setTimeout(() => {
          finish();
          notifyLocal(notice, "mobile.notice.permissionTimeout");
          setRefresh((n) => n + 1);
        }, 125000);
      } else {
        timer.current = setTimeout(finish, 15_000);
      }
      const onReply: ComposerReceiver = (event, connection) => {
        if (receive.current !== onReply) return;
        if (
          key !== current.current ||
          generation !== connection ||
          requestId !== event.requestId ||
          !sameTarget(event.catalog?.target, target)
        )
          return;
        finish();
        if (change) {
          if (event.error || event.catalog.approval?.current !== mode) {
            notifyFailure(notice, event.error, "mobile.notice.permissionUnconfirmed");
            setRefresh((n) => n + 1);
            return;
          }
          commitRef.current(target, mode!);
          setRefresh((n) => n + 1);
        }
        freshUntil = event.error ? 0 : Date.now() + 30_000;
        const catalog = { ...event.catalog };
        if (
          !event.error &&
          catalog.optionsRevision &&
          catalog.optionsRevision === options?.optionsRevision &&
          !catalog.models &&
          !catalog.commands
        )
          Object.assign(catalog, options);
        const { commands, models, optionsRevision } = catalog;
        options =
          !event.error && (commands || models) && optionsRevision
            ? { commands, models, optionsRevision }
            : undefined;
        setResult({ key, catalog });
      };
      receive.current = onReply;
      if (
        !send(
          mode && revision
            ? {
                type: "composer.setMode",
                requestId,
                target,
                revision,
                mode,
                ...(mode === "bypassPermissions" && { confirmed: true as const }),
              }
            : {
                type: "composer.read",
                target,
                requestId,
                ...(options?.optionsRevision && { optionsRevision: options.optionsRevision }),
              },
          generation,
        )
      ) {
        finish();
        if (change) notifyLocal(notice, "mobile.notice.permissionConnectionChanged");
      }
    };
    read.current = (force = false) => {
      if (!force && (receive.current || Date.now() < freshUntil)) return;
      request();
    };
    setMode.current = (mode, revision) => request(mode, revision);
    return () => {
      clearTimeout(timer.current);
      receive.current = undefined;
      read.current = () => {};
      setMode.current = () => {};
      pending.current = false;
    };
    // key includes the complete scalar target and selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, generation, send, receive, pending, notice]);
  const setMode = useRef<(mode: Mode, revision: string) => void>(() => {});
  useEffect(() => {
    // A real state change supersedes an older capabilities request.
    read.current(true);
  }, [key, state, refresh]);
  const catalog = key && result?.key === key ? result.catalog : undefined;
  const approval = useMemo(() => {
    const panel = catalog?.approval;
    if (!catalog || !panel || changing) return;
    return {
      ...panel,
      target: catalog.target,
      request: (mode: Mode) => {
        if (current.current === key && panel.options.some((option) => option.value === mode))
          setMode.current(mode, panel.revision);
      },
    };
  }, [key, catalog, changing]);
  return {
    refreshComposer: (force = false) => {
      if (!receive.current) read.current(force);
    },
    composerCatalog: catalog,
    composerApproval: approval,
    composerChanging: changing,
  };
}
