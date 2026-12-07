"use dom";

import { useEffect, useRef, useState, type Ref } from "react";
import { useDOMImperativeHandle, type DOMProps } from "expo/dom";
import { RemoteTerminal, type TerminalControls } from "@codeshell/account-ui/RemoteTerminal";
import {
  RemoteTerminalChannel,
  type TerminalClientEvent,
  type TerminalServerEvent,
} from "@codeshell/web/hooks/remoteTerminalChannel";
import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import "./terminal-surface.css";

export type TerminalSurfaceHandle = {
  receive: (frame: unknown) => void;
  open: (id?: unknown) => void;
};

/** Only the terminal emulator lives in the local DOM view. The native shell owns the socket. */
export default function TerminalSurface({
  ref,
  project,
  online,
  generation,
  send,
  onControls,
}: {
  ref?: Ref<TerminalSurfaceHandle>;
  project?: MobileProjectMeta;
  online: boolean;
  generation: number;
  send: (event: TerminalClientEvent, generation: number) => Promise<void>;
  onControls: (state: TerminalControls) => Promise<void>;
  dom?: DOMProps;
}) {
  const [channel] = useState(() => new RemoteTerminalChannel());
  const opener = useRef<{ open: (id?: string) => void }>(null);
  const sender = useRef(send);
  sender.current = send;
  useDOMImperativeHandle<TerminalSurfaceHandle>(
    ref ?? null,
    () => ({
      open(id?: unknown) {
        if (id === undefined || typeof id === "string") opener.current?.open(id);
      },
      receive(frame: unknown) {
        if (typeof frame === "string") channel.accept(JSON.parse(frame) as TerminalServerEvent);
      },
    }),
    [channel],
  );
  useEffect(() => {
    document.documentElement.lang = "zh-CN";
    document.documentElement.dataset.theme = "dark";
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
    />
  );
}
