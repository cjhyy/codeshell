import React, { useEffect, useState } from "react";
import { CornerDownRight, FileText, Folder, Paperclip, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn, formatBytes } from "@/lib/utils";
import { useT } from "../i18n/I18nProvider";
import { decodeWireForDisplay } from "./attachments";
import type { LightboxItem } from "./Lightbox";
import { useAttachmentDataUrl, type DisplayAttachment } from "./useAttachmentDataUrl";

/** One queued follow-up as the waiting panel shows it. */
export interface QueuedInputPreview {
  text: string;
  attachments?: readonly DisplayAttachment[];
  /** Sent, but no reply says whether it arrived. */
  unconfirmed?: boolean;
  rejected?: boolean;
  held?: "access_removed";
  copyText?: () => void;
  removable?: boolean;
  retryable?: boolean;
  hostQueued?: boolean;
  wait?: "insert" | "window";
  otherSender?: boolean;
  paused?: boolean;
  moveUp?: () => void;
}

interface Props {
  items: readonly (string | QueuedInputPreview)[];
  busy: boolean;
  onGuide?: () => void;
  onClear?: () => void;
  onRemove?: (index: number) => void;
  onResend?: (index: number) => void;
  onZoom: (items: LightboxItem[], index: number) => void;
  sendingNoteDelayMs?: number;
}

/** An ordinary delivery is over long before this; only a slow one is worth a note. */
const SENDING_NOTE_DELAY_MS = 2_000;
const MAX_PREVIEW_CHARS = 180;

/** Text, inline images and saved attachments of one queued item, ready to render. */
function previewOf(item: string | QueuedInputPreview) {
  const raw = typeof item === "string" ? item : item.text;
  const decoded = decodeWireForDisplay(raw);
  const text =
    decoded.text.length > MAX_PREVIEW_CHARS
      ? `${decoded.text.slice(0, MAX_PREVIEW_CHARS)}...`
      : decoded.text;
  // The composer sends each image twice: inline in the display text and as a
  // saved attachment. Show the inline copy and drop its saved twin; one saved
  // attachment per inline image of the same name, so the rest still show.
  const inlineNames = decoded.images.map((image) => image.name);
  const attachments = (typeof item === "string" ? [] : (item.attachments ?? [])).filter(
    (attachment) => {
      if (attachment.kind !== "image") return true;
      const twin = inlineNames.indexOf(attachment.originalName ?? "");
      if (twin === -1) return true;
      inlineNames.splice(twin, 1);
      return false;
    },
  );
  return { text, inlineImages: decoded.images, attachments };
}

const awaitsReview = (item: string | QueuedInputPreview) =>
  typeof item !== "string" && (item.unconfirmed === true || item.rejected === true);

/**
 * The Host also marks a message unconfirmed while a client is delivering it. It
 * becomes removable once that delivery ended without an answer.
 */
const beingDelivered = (item: QueuedInputPreview) =>
  item.unconfirmed === true && item.hostQueued === true && !item.removable && !item.rejected;

/** Quiet at first, so a normal delivery does not flash anything. */
function SlowDeliveryNote({ delayMs }: { delayMs: number }) {
  const { t } = useT();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);
  if (!slow) return null;
  return (
    <span className="text-xs text-muted-foreground">
      {t("chat.queue.sending")}
    </span>
  );
}

export function QueuedInputCard({
  items,
  busy,
  onGuide,
  onClear,
  onRemove,
  onResend,
  onZoom,
  sendingNoteDelayMs = SENDING_NOTE_DELAY_MS,
}: Props) {
  const { t } = useT();
  if (items.length === 0) return null;
  const paused = items.some((i) => typeof i !== "string" && i.paused);
  const shared = items.some((i) => typeof i !== "string" && i.otherSender);
  // One waiting message is one row; a heading appears once there is a list to act on.
  const listed = items.length > 1 || paused;
  const guide = !paused && !shared && busy && onGuide && (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 shrink-0 gap-1 rounded-md px-2 text-xs text-muted-foreground"
      aria-label={t(listed ? "chat.queue.guideAllAria" : "chat.queue.guideAria")}
      title={t(listed ? "chat.queue.guideAllTitle" : "chat.queue.guideTitle")}
      onClick={onGuide}
    >
      <CornerDownRight size={12} />
      <span>{t(listed ? "chat.queue.guideAll" : "chat.queue.guide")}</span>
    </Button>
  );
  return (
    <div
      className="mb-2 overflow-hidden rounded-xl border border-border/60 bg-card text-sm"
      data-queued-input-card
    >
      {listed && (
        <div className="flex min-h-8 items-center justify-between gap-2 border-b border-border/50 pl-3 pr-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate tabular-nums">
            {t(paused ? "chat.queue.pausedCount" : "chat.queue.count", { count: items.length })}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {paused && onGuide && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 rounded-md px-2 text-xs"
                onClick={onGuide}
              >
                {t("chat.queue.resume")}
              </Button>
            )}
            {guide}
            {onClear && items.length > 1 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 rounded-md px-2 text-xs text-muted-foreground"
                aria-label={t("chat.queue.clearAria")}
                title={t("chat.queue.clearTitle")}
                onClick={onClear}
              >
                {t("chat.queue.clear")}
              </Button>
            )}
          </div>
        </div>
      )}
      <div className="flex flex-col divide-y divide-border/40">
        {items.map((item, i) => {
          const preview = previewOf(item);
          const needsReview =
            typeof item !== "string" && (item.unconfirmed === true || item.rejected === true);
          const hasAttachments = preview.attachments.length > 0 || preview.inlineImages.length > 0;
          return (
            <div
              key={i}
              className="flex min-w-0 items-start gap-2 py-1.5 pl-3 pr-2 text-foreground"
            >
              <CornerDownRight
                size={14}
                className="mt-[5px] shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-1 py-0.5">
                {preview.text && (
                  <div className="line-clamp-2 min-w-0 whitespace-pre-wrap break-words">
                    {preview.text}
                  </div>
                )}
                {typeof item !== "string" && item.otherSender && (
                  <span className="text-xs text-muted-foreground">
                    {t(item.held ? "chat.queue.held" : "chat.queue.remote")}
                  </span>
                )}
                {typeof item !== "string" && item.copyText && (
                  <Button type="button" variant="ghost" size="sm" onClick={item.copyText}>
                    {t("chat.queue.copyDraft")}
                  </Button>
                )}
                {hasAttachments && (
                  <div className="flex min-w-0 flex-wrap gap-1.5" data-queued-attachments>
                    {preview.inlineImages.map((image, index) => (
                      <InlineImageThumb
                        key={`inline-${index}`}
                        src={image.dataUrl}
                        name={image.name}
                        onZoom={() =>
                          onZoom(
                            preview.inlineImages.map((g) => ({
                              src: g.dataUrl,
                              alt: g.name || "image",
                              name: g.name || undefined,
                            })),
                            index,
                          )
                        }
                      />
                    ))}
                    {preview.attachments.map((attachment, index) => (
                      <SavedAttachmentChip
                        key={`saved-${index}`}
                        attachment={attachment}
                        onZoom={onZoom}
                      />
                    ))}
                  </div>
                )}
                {hasAttachments && busy && (
                  <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Paperclip size={11} aria-hidden="true" />
                    {t("chat.queue.attachmentsDeferredHint")}
                  </span>
                )}
                {typeof item !== "string" && item.wait && (
                  <span className="text-xs text-muted-foreground" data-queued-wait={item.wait}>
                    {t(item.wait === "insert" ? "chat.queue.inserting" : "chat.queue.needsWindow")}
                  </span>
                )}
                {typeof item !== "string" && beingDelivered(item) && (
                  <SlowDeliveryNote delayMs={sendingNoteDelayMs} />
                )}
                {needsReview && !beingDelivered(item) && (
                  <span
                    className="flex items-center gap-1 text-xs text-status-warn"
                    data-queued-unconfirmed={item.unconfirmed}
                    data-queued-rejected={item.rejected}
                    title={t(item.rejected ? "chat.queue.rejected" : "chat.queue.unconfirmedTitle")}
                  >
                    {t(
                      item.rejected
                        ? "chat.queue.rejected"
                        : item.removable
                          ? "chat.queue.orphaned"
                          : "chat.queue.unconfirmed",
                    )}
                    {onResend && !item.otherSender && (!item.hostQueued || item.retryable) && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-5 px-1.5 text-xs"
                        onClick={() => onResend(i)}
                      >
                        {t("chat.queue.resend")}
                      </Button>
                    )}
                  </span>
                )}
              </div>
              {!listed && guide}
              {i > 0 &&
                typeof item !== "string" &&
                item.moveUp &&
                item.wait !== "insert" &&
                !needsReview &&
                // Nothing can overtake a message whose fate is still open.
                !awaitsReview(items[i - 1]!) && (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="size-6"
                    aria-label={t("chat.queue.moveUp", { index: i + 1 })}
                    onClick={item.moveUp}
                  >
                    ↑
                  </Button>
                )}
              {onRemove &&
                (!needsReview || !item.hostQueued || item.rejected || item.removable) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-6 shrink-0 rounded-md text-muted-foreground"
                    aria-label={t("chat.queue.removeItemAria", { index: i + 1 })}
                    title={t("chat.queue.removeItemTitle")}
                    onClick={() => onRemove(i)}
                  >
                    <Trash2 size={12} />
                  </Button>
                )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const thumbClass =
  "flex h-10 max-w-[200px] shrink-0 items-center gap-2 overflow-hidden rounded-md border border-border/70 bg-background/70 pr-2 text-xs";

function InlineImageThumb({
  src,
  name,
  onZoom,
}: {
  src: string;
  name?: string;
  onZoom: () => void;
}) {
  const { t } = useT();
  const label = name || t("chat.composer.imageFallbackName");
  return (
    <button
      type="button"
      className={cn(
        thumbClass,
        "cursor-zoom-in outline-none focus-visible:ring-2 focus-visible:ring-ring",
      )}
      aria-label={t("chat.composer.imageClickToZoom", { name: label })}
      title={label}
      onClick={onZoom}
    >
      <img src={src} alt={label} className="h-full w-10 shrink-0 object-cover" />
      <span className="truncate text-foreground">{label}</span>
    </button>
  );
}

function SavedAttachmentChip({
  attachment,
  onZoom,
}: {
  attachment: DisplayAttachment;
  onZoom: Props["onZoom"];
}) {
  const { t } = useT();
  const src = useAttachmentDataUrl(attachment);
  const fallbackName =
    attachment.kind === "image" ? t("chat.composer.imageFallbackName") : attachment.absPath;
  const name = attachment.originalName || fallbackName.split(/[\\/]/u).pop() || fallbackName;
  const meta = attachment.size ? formatBytes(attachment.size) : undefined;
  if (src)
    return (
      <InlineImageThumb
        src={src}
        name={name}
        onZoom={() => onZoom([{ src, alt: name, name }], 0)}
      />
    );
  const Icon = attachment.kind === "directory" ? Folder : FileText;
  return (
    <span className={cn(thumbClass, "pl-2")} title={attachment.absPath}>
      <Icon size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="truncate text-foreground">{name}</span>
        {meta && <span className="text-[10px] tabular-nums text-muted-foreground">{meta}</span>}
      </span>
    </span>
  );
}
