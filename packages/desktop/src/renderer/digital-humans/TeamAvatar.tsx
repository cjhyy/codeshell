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

export function TeamAvatar({
  className,
  ...props
}: React.ComponentProps<typeof DigitalHumanAvatar>) {
  const chat = useTeamChat();
  const index = chat?.members.findIndex((m) => m.profileName === props.id) ?? -1;
  return (
    <DigitalHumanAvatar
      {...props}
      className={cn(
        "whitespace-nowrap overflow-hidden leading-none",
        chat?.lead.profileName === props.id
          ? "border-primary/15 bg-primary/10 text-primary"
          : seats[index],
        className,
      )}
    />
  );
}
