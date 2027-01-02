import React from "react";
import { cn } from "@/lib/utils";
import { DigitalHumanAvatar } from "./DigitalHumanAvatar";
import { useTeamChat } from "./teamChat";

// Short profile names can all hash to the same color. Keep the coordinator
// in the app accent and give the seven seats distinct, non-status colors.
const seats = [
  "border-sky-500/20 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  "border-emerald-500/20 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  "border-orange-500/20 bg-orange-500/10 text-orange-800 dark:text-orange-300",
  "border-fuchsia-500/20 bg-fuchsia-500/10 text-fuchsia-700 dark:text-fuchsia-300",
  "border-rose-500/20 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  "border-teal-500/20 bg-teal-500/10 text-teal-700 dark:text-teal-300",
  "border-indigo-500/20 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
];

/** The same complete roster can arrive in selection, execution or replay
 * order. Assign colors independently of that order, using profile ids. */
export function teamTone(id: string, roster: readonly string[], lead?: string) {
  if (!lead || !roster.includes(id)) return;
  if (id === lead) return "border-primary/15 bg-primary/10 text-primary";
  return seats[roster.filter((peer) => peer !== lead && peer < id).length];
}

export function TeamAvatar({
  roster,
  lead,
  className,
  tone,
  ...props
}: React.ComponentProps<typeof DigitalHumanAvatar> & {
  tone?: number;
  roster?: readonly string[];
  lead?: string;
}) {
  const chat = useTeamChat();
  const original = chat?.lead.row.teamView ?? chat?.team;
  const names =
    roster ??
    (original?.directoryGroup?.group.roster ?? original?.roster)?.map((slot) => slot.profileName) ??
    [];
  return (
    <DigitalHumanAvatar
      {...props}
      className={cn(
        "whitespace-nowrap overflow-hidden leading-none",
        tone !== undefined
          ? seats[tone % seats.length]
          : teamTone(props.id, names, lead ?? chat?.lead.profileName),
        className,
      )}
    />
  );
}

export function GroupPortrait({ people }: { people: readonly { id: string; label: string }[] }) {
  const roster = people.map((m) => m.id);
  return (
    <span className="cs-bot-mosaic" data-size={Math.min(4, roster.length)} aria-hidden>
      {people.slice(0, 4).map((p) => (
        <TeamAvatar
          key={p.id}
          id={p.id}
          label={p.label}
          roster={roster}
          lead={roster[0]}
          compact
          className="size-full rounded-[4px] border-none text-[10px] shadow-none"
        />
      ))}
    </span>
  );
}
