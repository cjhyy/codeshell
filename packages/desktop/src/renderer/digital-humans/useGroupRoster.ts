import { useEffect, useState } from "react";
import type { SessionClient } from "@cjhyy/code-shell-session-client";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { withGroupRoster } from "./teamSessions";

type Snapshot = { key: string; epoch: symbol; detail: NonNullable<TeamView["directoryGroup"]> };

/** Only enrich the open group. A directory update replaces the row objects
 * even for unrelated activity, so track the membership and authority, not
 * the object identity or streaming timestamps. */
export function useGroupRoster(
  client: SessionClient | undefined,
  team: TeamView | undefined,
  sessions: readonly SessionSummary[] | undefined,
) {
  const [data, setData] = useState<Snapshot>();
  const epoch = client?.authorityEpoch;
  const hello = client?.hello;
  const lead = team?.restored && sessions?.find((row) => row.id === team.leadSessionId)?.directory;
  const key =
    lead &&
    lead.team?.role === "lead" &&
    team?.launchId === lead.team.id &&
    JSON.stringify([
      lead.hostId,
      lead.projectId,
      lead.sessionId,
      lead.team.id,
      lead.createdAt,
      team.roster.map(({ sessionId, profileName }) => [sessionId, profileName]),
    ]);
  useEffect(() => {
    if (!key || !lead || !client || !epoch || !hello) {
      setData(undefined);
      return;
    }
    let alive = true;
    void Promise.resolve()
      .then(() => client.botGroup(lead))
      .then(
        ({ group, unavailable }) => {
          if (alive) setData(group ? { key, epoch, detail: { group, unavailable } } : undefined);
        },
        () => {
          if (alive) setData(undefined);
        },
      );
    return () => {
      alive = false;
    };
  }, [key, client, epoch, hello]);
  return key && team && hello && data?.key === key && data.epoch === epoch
    ? withGroupRoster(team, data.detail)
    : team;
}
