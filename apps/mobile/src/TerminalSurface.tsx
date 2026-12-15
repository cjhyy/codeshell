"use dom";

import { useEffect, useRef, useState, type Ref } from "react";
import { useDOMImperativeHandle, type DOMProps } from "expo/dom";
import {
  RemoteTerminal,
  type RemoteTerminalHandle,
  type TerminalControls,
} from "@codeshell/account-ui/RemoteTerminal";
import {
  RemoteTerminalChannel,
  type TerminalClientEvent,
  type TerminalServerEvent,
} from "@codeshell/web/hooks/remoteTerminalChannel";
import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import type { UILanguage } from "@codeshell/web/lib/uiLanguage";
import "./terminal-surface.css";

export type TerminalSurfaceHandle = {
  receive: (frame: unknown) => void;
  /** Attach an existing terminal by id; anything else is ignored. */
  open: (id: unknown) => void;
  /** Start a new terminal. Only for an explicit "New" tap. */
  create: () => void;
};

/** Only the terminal emulator lives in the local DOM view. The native shell owns the socket. */
export default function TerminalSurface({
  ref,
  project,
  online,
  generation,
  send,
  onControls,
  language,
}: {
  ref?: Ref<TerminalSurfaceHandle>;
  project?: MobileProjectMeta;
  online: boolean;
  generation: number;
  send: (event: TerminalClientEvent, generation: number) => Promise<void>;
  onControls: (state: TerminalControls) => Promise<void>;
  /** The phone's UI language; the web view's own storage does not know it. */
  language?: UILanguage;
  dom?: DOMProps;
}) {
  const [channel] = useState(() => new RemoteTerminalChannel());
  const opener = useRef<RemoteTerminalHandle>(null);
  const sender = useRef(send);
  sender.current = send;
  useDOMImperativeHandle<TerminalSurfaceHandle>(
    ref ?? null,
    () => ({
      open(id: unknown) {
        if (typeof id === "string" && id) opener.current?.open(id);
      },
      create() {
        opener.current?.create();
      },
      receive(frame: unknown) {
        if (typeof frame === "string") channel.accept(JSON.parse(frame) as TerminalServerEvent);
      },
    }),
    [channel],
  );
  useEffect(() => {
    document.documentElement.lang = language === "en" ? "en" : "zh-CN";
    document.documentElement.dataset.theme = "dark";
  }, [language]);
  useEffect(() => {
    channel.bind(
      (event) => {
        if (!event.type.startsWith("terminal.")) return false;
        void sender.current(event as TerminalClientEvent, generation).catch(() => {});
        return true;
      },
      online,
      generation,
    );
  }, [channel, online, generation]);
  return (
    <RemoteTerminal
      fontFamily={'Menlo, Consolas, "Liberation Mono", "PingFang SC", monospace'}
      openHandle={opener}
      onControlsChange={onControls}
      channel={channel}
      projectId={project?.id}
      scope={project}
      language={language}
      autoFocus={false}
    />
  );
}
