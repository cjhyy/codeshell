import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Lightbox } from "../../chat/Lightbox";
import { useT } from "../../i18n/I18nProvider";
import { useToast } from "../../ui/ToastProvider";
import {
  readWorkbenchAttachment,
  workbenchAttachmentsAvailable,
  workbenchClient,
} from "../../session-connection";
import type { SessionMessageActions } from "./scope";

type Open = NonNullable<SessionMessageActions["onAttachment"]>;
type Target = Parameters<Open>[0];
// Raster types an <img> decodes without running content. Anything else,
// SVG included, is only saved as a file through the registered-original route.
const PREVIEW = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function dataUrl(mime: string, bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(binary)}`;
}

async function decodes(src: string) {
  if (typeof Image !== "function") return true;
  const image = new Image();
  image.src = src;
  try {
    await image.decode?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Open a history attachment of the selected workbench Session on demand.
 * Each click binds the connection, the view and the Item that showed it.
 * A later click, a switch, a reconnect, a revocation or unmounting drops
 * the earlier result and releases the preview.
 */
export function useHistoryAttachment(): { onAttachment?: Open; view: React.ReactNode } {
  const { t } = useT();
  const toast = useToast();
  // Server-rendered and non-workbench surfaces have no desktop session bridge.
  const client =
    typeof window !== "undefined" && window.codeshell?.sessionV3 ? workbenchClient() : undefined;
  const observe = React.useCallback(
    (notify: () => void) => client?.observe(notify) ?? (() => {}),
    [client],
  );
  const snapshot = () => client?.hello;
  const hello = useSyncExternalStore(observe, snapshot, snapshot);
  const [shown, show] = useState<{ src: string; name: string; current(): boolean }>();
  const [opening, setOpening] = useState(false);
  const click = useRef(0);
  useEffect(
    () => () => {
      click.current++;
    },
    [],
  );
  useEffect(() => {
    if (!shown || !client) return;
    return client.observe(() => {
      if (!shown.current()) show(undefined);
    });
  }, [client, shown]);
  const visible = shown?.current() ? shown : undefined;

  const onAttachment: Open | undefined =
    client && workbenchAttachmentsAvailable(hello)
      ? (target: Target) => void open(target)
      : undefined;

  async function open({ hostId, projectId, sessionId, item, attachment }: Target) {
    const connection = client?.hello,
      view = client?.current;
    if (!client || !connection || !view) return;
    const token = ++click.current;
    show(undefined);
    setOpening(false);
    const valid = () => {
      const session = view.state.session;
      return (
        client.hello === connection &&
        client.current === view &&
        connection.hostId === hostId &&
        session?.hostId === hostId &&
        session.sessionId === sessionId &&
        session.projectId === projectId &&
        view.state.items.some(
          (row) =>
            row.type === "userMessage" &&
            row.turnId === item.turnId &&
            row.itemId === item.itemId &&
            !!row.attachments?.some(
              (a) =>
                a.attachmentId === attachment.attachmentId &&
                a.name === attachment.name &&
                a.mime === attachment.mime &&
                a.size === attachment.size,
            ),
        )
      );
    };
    const current = () => click.current === token && valid();
    if (!current()) return;
    const preview = PREVIEW.has(attachment.mime);
    const refused = (status: "missing" | "denied" | "unavailable") =>
      toast({
        message: t(
          status === "missing"
            ? "sessionItems.noAttachment"
            : status === "denied"
              ? "sessionItems.attachmentDenied"
              : "sessionItems.attachmentFailed",
        ),
        variant: "error",
      });
    const address = {
      hostId,
      sessionId,
      turnId: item.turnId,
      itemId: item.itemId,
      attachmentId: attachment.attachmentId,
    };
    setOpening(true);
    try {
      if (!preview) {
        // Main keeps the picked path; the Host rechecks and writes the original.
        const saves = window.codeshell.sessionAttachmentSave;
        const picked = await saves.pick(address);
        if (!current()) {
          if (picked.status === "picked") void saves.release(picked.ticket).catch(() => {});
          return;
        }
        if (picked.status === "cancelled") return;
        if (picked.status !== "picked") return refused(picked.status);
        const written = await saves.commit(picked.ticket);
        if (!current()) return;
        if (written.status !== "saved") return refused(written.status);
        toast({ message: t("sessionItems.attachmentSaved"), variant: "success" });
        return;
      }
      const reply = await readWorkbenchAttachment(connection, address);
      if (!current()) return;
      if (reply.status !== "ok") return refused(reply.status);
      if (
        reply.name !== attachment.name ||
        reply.mime !== attachment.mime ||
        reply.bytes.byteLength !== attachment.size
      ) {
        toast({ message: t("sessionItems.attachmentFailed"), variant: "error" });
        return;
      }
      const src = dataUrl(reply.mime, reply.bytes);
      const ok = await decodes(src);
      if (!current()) return;
      if (!ok) toast({ message: t("sessionItems.attachmentFailed"), variant: "error" });
      else show({ src, name: reply.name, current: valid });
    } catch {
      if (current()) toast({ message: t("sessionItems.attachmentFailed"), variant: "error" });
    } finally {
      if (click.current === token) setOpening(false);
    }
  }

  return {
    onAttachment,
    view: (
      <>
        <span className="sr-only" role="status" data-attachment-opening={opening || undefined}>
          {opening ? t("sessionItems.attachmentOpening") : ""}
        </span>
        {visible && (
          <Lightbox
            src={visible.src}
            alt={visible.name}
            name={visible.name}
            onClose={() => show(undefined)}
          />
        )}
      </>
    ),
  };
}
