import React, { useEffect, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import type { SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import { useT } from "../../i18n/I18nProvider";
import { useScope, type UserAttachment } from "./scope";

// Raster types an <img> decodes without running content; SVG stays a file.
export const PREVIEW = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const HEIGHT = 112;

/** The tile keeps its size before and after loading, so the transcript never jumps. */
function tileWidth({ width, height }: UserAttachment) {
  return width && height
    ? Math.min(224, Math.max(80, Math.round((HEIGHT * width) / height)))
    : HEIGHT;
}

/** An image shows a small preview once it is near the screen; anything else is a named file. */
export function UserAttachmentView({
  item,
  attachment,
}: {
  item: SessionItemOf<"userMessage">;
  attachment: UserAttachment;
}) {
  const { t } = useT();
  const { identity, active, actions } = useScope();
  const { name, mime, size, width, height } = attachment;
  const { thumbnail } = actions;
  const tile = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const pictured =
    !!thumbnail && !failed && PREVIEW.has(mime) && typeof IntersectionObserver !== "undefined";
  const target = useRef({ ...identity, item, attachment });
  target.current = { ...identity, item, attachment };
  useEffect(() => {
    const node = tile.current;
    if (!pictured || src || !node) return;
    let wanted = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void thumbnail!(
          target.current,
          { width: tileWidth(attachment), height: HEIGHT },
          () => wanted,
        ).then((value) => {
          if (!wanted) return;
          if (value) setSrc(value);
          else setFailed(true);
        });
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => {
      wanted = false;
      observer.disconnect();
    };
  }, [pictured, thumbnail, src]);
  const detail = `${mime} · ${size} B${width && height ? ` · ${width} × ${height}` : ""}`;
  const body = pictured ? (
    <span
      ref={tile}
      data-attachment-tile={src ? "ready" : "loading"}
      title={name + "\n" + detail}
      style={{ width: tileWidth(attachment), height: HEIGHT }}
      className="flex max-w-full items-center justify-center overflow-hidden rounded-lg border bg-muted text-muted-foreground"
    >
      {src ? (
        <img src={src} alt={name} className="h-full w-full object-cover" />
      ) : (
        <Paperclip size={16} aria-hidden />
      )}
    </span>
  ) : (
    <span className="flex flex-wrap items-center gap-2 rounded-md border bg-card px-2 py-1 text-xs">
      <Paperclip size={14} />
      {name}
      <span className="text-muted-foreground">{detail}</span>
    </span>
  );
  if (!actions.onAttachment || !active()) return body;
  return (
    <button
      type="button"
      className={
        pictured
          ? "max-w-full cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          : undefined
      }
      aria-label={pictured ? t("chat.composer.imageClickToZoom", { name }) : undefined}
      onClick={() => {
        if (active()) actions.onAttachment?.({ ...identity, item, attachment });
      }}
    >
      {body}
    </button>
  );
}
