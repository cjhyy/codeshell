import React, { useEffect, useState } from "react";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import type { SessionView } from "@cjhyy/code-shell-session-client";
import { Lightbox, type LightboxItem } from "../../chat/Lightbox";
import { useT } from "../../i18n/I18nProvider";
import { linkClass, useScope } from "./scope";

type Images = NonNullable<SessionItemOf<"toolCall">["images"]>;
type Row = {
  turnId: string;
  itemId: string;
  updatedOrdinal: number;
  images?: Images;
  imageCount?: number;
};
type Slot = { src: string } | "archived" | "missing" | "withheld" | "failed";

async function load(
  view: SessionView,
  item: Row,
  imageIndex: number,
  image: Images[number],
  current: () => boolean,
): Promise<Slot | undefined> {
  const chunks: string[] = [];
  let range: Parameters<SessionView["readRange"]>[2] = {
    field: "image",
    imageIndex,
    updatedOrdinal: item.updatedOrdinal,
    offset: 0,
    length: 256 * 1024,
  };
  while (current()) {
    const { part, next } = await view.readRange(item.turnId, item.itemId, range);
    if (!current()) return;
    if (part.status !== "ok") return part.status;
    if (part.totalLength !== image.totalLength) return "failed";
    chunks.push(part.text);
    if (!next) {
      const src = `data:${image.mediaType};base64,${chunks.join("")}`;
      const decoder = new Image();
      decoder.src = src;
      await decoder.decode();
      return { src };
    }
    range = next;
  }
}

// The disclosure owns the bytes. Closing it, replacing its revision or
// retiring the view unmounts the whole gallery, including its portal.
export function ToolImages({ item }: { item: Row }) {
  const { view, active } = useScope();
  const { t } = useT();
  const [slots, set] = useState<Slot[]>([]);
  const [zoom, open] = useState<number>();
  const [offset, move] = useState(0);
  const [error, fail] = useState<Extract<Slot, string>>();
  const total = item.imageCount!;
  const pageSize = item.images!.length;
  const count = Math.min(pageSize, total - offset);
  const loading = !error && slots.length < count;
  function go(next: number) {
    if (!active() || loading || next < 0 || next >= total) return;
    set([]);
    open(undefined);
    fail(undefined);
    move(next);
  }
  useEffect(() => {
    let mounted = true;
    const current = () =>
      mounted &&
      active() &&
      view.state.visibleItems.some(
        (i) =>
          i.turnId === item.turnId &&
          i.itemId === item.itemId &&
          i.updatedOrdinal === item.updatedOrdinal &&
          "images" in i &&
          !i.withheld &&
          !!i.images,
      );
    // At most one in-flight segment per expanded card. A failed image
    // cannot hide its siblings or restart the loop on a store notification.
    async function read() {
      let images = item.images!;
      if (offset) {
        if (!current()) return;
        const { imagePage } = await view.readItems({
          turnId: item.turnId,
          itemIds: [item.itemId],
          imagePage: { offset, updatedOrdinal: item.updatedOrdinal },
        });
        if (!current()) return;
        if (imagePage?.status !== "ok") {
          fail(imagePage?.status ?? "failed");
          return;
        }
        images = imagePage.images;
      }
      for (const [index, image] of images.entries()) {
        if (!current()) return;
        const value = await load(view, item, offset + index, image, current).catch(
          () => "failed" as const,
        );
        if (!current() || !value) return;
        set((previous) => [...previous, value]);
      }
    }
    void read().catch(() => {
      if (current()) fail("failed");
    });
    return () => {
      mounted = false;
    };
  }, [view, item.turnId, item.itemId, item.updatedOrdinal, offset]);

  const gallery: LightboxItem[] = [];
  return (
    <div className="flex flex-wrap gap-2" data-tool-images="">
      {total > pageSize && (
        <div className="flex w-full items-center gap-2" aria-busy={loading}>
          <button
            type="button"
            className={linkClass}
            data-image-page="previous"
            disabled={!offset}
            aria-disabled={loading || !offset}
            onClick={() => go(offset - pageSize)}
          >
            {t("activitySessions.previous")}
          </button>
          <span className="text-muted-foreground" aria-live="polite">
            {offset + 1}–{offset + count} / {total}
          </span>
          <button
            type="button"
            className={linkClass}
            data-image-page="next"
            disabled={offset + count >= total}
            aria-disabled={loading || offset + count >= total}
            onClick={() => go(offset + pageSize)}
          >
            {t("activitySessions.next")}
          </button>
        </div>
      )}
      {error ? (
        <span>{t(`sessionItems.${error}`)}</span>
      ) : (
        Array.from({ length: count }, (_, index) => {
          const slot = slots[index];
          const size =
            "flex h-32 w-48 max-w-full items-center justify-center rounded-md border border-border bg-muted/30";
          if (!slot || typeof slot === "string")
            return (
              <span key={index} className={size} aria-busy={!slot}>
                {t(`sessionItems.${slot ?? "loading"}`)}
              </span>
            );
          const alt = t("chat.composer.imageFallbackName") + " " + (offset + index + 1);
          const position = gallery.push({ src: slot.src, alt }) - 1;
          return (
            <button
              key={index}
              type="button"
              className={size + " cursor-zoom-in overflow-hidden hover:border-primary"}
              onClick={() => {
                if (active()) open(position);
              }}
            >
              <img src={slot.src} alt={alt} className="h-full w-full object-contain" />
            </button>
          );
        })
      )}
      {zoom !== undefined && gallery[zoom] && active() && (
        <Lightbox {...gallery[zoom]} items={gallery} index={zoom} onClose={() => open(undefined)} />
      )}
    </div>
  );
}
