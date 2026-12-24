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
import { PREVIEW } from "./UserAttachment";

type Open = NonNullable<SessionMessageActions["onAttachment"]>;
type Thumbnail = NonNullable<SessionMessageActions["thumbnail"]>;
type Target = Parameters<Open>[0];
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

/** Decode at most once and keep only pixels the tile can show on a dense screen. */
export async function shrink(mime: string, bytes: Uint8Array, tile: Parameters<Thumbnail>[1]) {
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
  try {
    const scale = Math.min(
      1,
      Math.max((2 * tile.width) / bitmap.width, (2 * tile.height) / bitmap.height),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/webp", 0.85);
  } finally {
    bitmap.close();
  }
}

type Client = NonNullable<ReturnType<typeof workbenchClient>>;
/** True while the connection, the view and the Item that showed the attachment are unchanged. */
function binding(client: Client | undefined, target: Target) {
  const { hostId, projectId, sessionId, item, attachment } = target;
  const connection = client?.hello,
    view = client?.current;
  if (!client || !connection || !view) return;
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
            (a) => same(a, attachment) && a.attachmentId === attachment.attachmentId,
          ),
      )
    );
  };
  return {
    connection,
    valid,
    address: {
      hostId,
      sessionId,
      turnId: item.turnId,
      itemId: item.itemId,
      attachmentId: attachment.attachmentId,
    },
  };
}
const same = (
  a: { name: string; mime: string; size: number },
  b: { name: string; mime: string; size: number },
) => a.name === b.name && a.mime === b.mime && a.size === b.size;

/**
 * Open a history attachment of the selected workbench Session on demand.
 * Each click binds the connection, the view and the Item that showed it.
 * A later click, a switch, a reconnect, a revocation or unmounting drops
 * the earlier result and releases the preview.
 */
export function useHistoryAttachment(): {
  onAttachment?: Open;
  thumbnail?: Thumbnail;
  view: React.ReactNode;
} {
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

  // One original at a time: a long picture history must not crowd out other reads.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const thumbnail = React.useCallback<Thumbnail>(
    (target, tile, wanted) => {
      const read = async () => {
        const bound = wanted() ? binding(client, target) : undefined;
        if (!bound?.valid()) return;
        try {
          const reply = await readWorkbenchAttachment(bound.connection, bound.address);
          if (!wanted() || !bound.valid() || reply.status !== "ok") return;
          if (!same({ ...reply, size: reply.bytes.byteLength }, target.attachment)) return;
          const src = await shrink(reply.mime, reply.bytes, tile);
          return bound.valid() ? src : undefined;
        } catch {
          // The row keeps the file name, and a click still reports the reason.
        }
      };
      const next = queue.current.then(read);
      queue.current = next;
      return next;
    },
    // A new connection gives rows that are still waiting a fresh attempt.
    [client, hello],
  );

  async function open(target: Target) {
    const { attachment } = target;
    const bound = binding(client, target);
    if (!bound) return;
    const { connection, valid, address } = bound;
    const token = ++click.current;
    show(undefined);
    setOpening(false);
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
      if (!same({ ...reply, size: reply.bytes.byteLength }, attachment)) {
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
    thumbnail: onAttachment && thumbnail,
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
