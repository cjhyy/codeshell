import React from "react";
import { UsersRound } from "lucide-react";
import { cn } from "@/lib/utils";
import type { DigitalHumanCatalogEntry } from "./types";

type DigitalHumanCategory = DigitalHumanCatalogEntry["category"];

function categoryTone(category: DigitalHumanCategory): string {
  if (category === "product") return "bg-primary/10 text-primary";
  if (category === "design") return "bg-status-warn/10 text-status-warn";
  if (category === "engineering") return "bg-status-running/10 text-status-running";
  return "bg-status-ok/10 text-status-ok";
}

function identityTone(id: string): string {
  const tones = [
    "border-primary/15 bg-primary/10 text-primary",
    "border-status-running/15 bg-status-running/10 text-status-running",
    "border-status-ok/15 bg-status-ok/10 text-status-ok",
    "border-status-warn/15 bg-status-warn/10 text-status-warn",
  ];
  const seed = [...id].reduce((total, character) => total + character.charCodeAt(0), 0);
  return tones[seed % tones.length]!;
}

function initials(label: string, compact: boolean): string {
  const words = label.trim().split(/\s+/).filter(Boolean);
  if (compact) return Array.from(words[0] ?? "")[0]?.toUpperCase() ?? "";
  if (words.length > 1)
    return words
      .slice(0, 2)
      .map((word) => Array.from(word)[0])
      .join("")
      .toUpperCase();
  return Array.from(label.trim()).slice(0, 2).join("").toUpperCase();
}

export function DigitalHumanAvatar({
  id,
  label,
  category,
  team = false,
  compact = false,
  className,
}: {
  id: string;
  label: string;
  category?: DigitalHumanCategory;
  team?: boolean;
  compact?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-transparent text-xs font-semibold shadow-sm",
        category ? categoryTone(category) : identityTone(id),
        className,
      )}
      data-digital-human-avatar={id}
      aria-hidden="true"
    >
      {team ? <UsersRound size={18} /> : initials(label, compact)}
    </span>
  );
}
