import React, { useEffect, useState } from "react";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import type { SessionView } from "@cjhyy/code-shell-session-client";
import { Lightbox, type LightboxItem } from "../../chat/Lightbox";
import { useT } from "../../i18n/I18nProvider";
import { useScope } from "./scope";

type Images = NonNullable<SessionItemOf<"toolCall">["images"]>;
type Row = { turnId: string; itemId: string; updatedOrdinal: number; images?: Images };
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
  const images = item.images!;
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
      for (const [index, image] of images.entries()) {
        if (!current()) return;
        const value = await load(view, item, index, image, current).catch(() => "failed" as const);
        if (!current() || !value) return;
        set((previous) => [...previous, value]);
      }
    }
    void read();
    return () => {
      mounted = false;
    };
  }, [view, item.turnId, item.itemId, item.updatedOrdinal]);

  const gallery: LightboxItem[] = [];
  return (
    <div className="flex flex-wrap gap-2" data-tool-images="">
      {images.map((_, index) => {
        const slot = slots[index];
        const size =
          "flex h-32 w-48 max-w-full items-center justify-center rounded-md border border-border bg-muted/30";
        if (!slot || typeof slot === "string")
          return (
            <span key={index} className={size} aria-busy={!slot}>
              {t(`sessionItems.${slot ?? "loading"}`)}
            </span>
          );
        const alt = t("chat.composer.imageFallbackName") + " " + (index + 1);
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
      })}
      {zoom !== undefined && gallery[zoom] && active() && (
        <Lightbox {...gallery[zoom]} items={gallery} index={zoom} onClose={() => open(undefined)} />
      )}
    </div>
  );
}
