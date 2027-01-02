import { useEffect, useMemo, useState } from "react";
import type { SessionClient } from "@cjhyy/code-shell-session-client";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";
import { withGroupRoster } from "./teamSessions";

type Snapshot = { key: string; epoch: symbol; detail: NonNullable<TeamView["directoryGroup"]> };

/** Only enrich the open group. A launch of this window has its own roster, but
 * only the Host knows whose requests a lead can relay. A directory update replaces the row objects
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
  const registered = (id: string) => sessions?.find((row) => row.id === id)?.directory;
  const lead = (team?.restored || team?.leadOnly) && registered(team.leadSessionId);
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
      // A member is bound, or not, from its registration on.
      team.roster.map(({ sessionId, profileName }) => [
        sessionId,
        profileName,
        registered(sessionId)?.createdAt,
      ]),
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
        ({ group, unavailable, unrelayable }) => {
          const detail = group && { group, unavailable, ...(unrelayable && { unrelayable }) };
          if (alive) setData(detail ? { key, epoch, detail } : undefined);
        },
        () => {
          if (alive) setData(undefined);
        },
      );
    return () => {
      alive = false;
    };
  }, [key, client, epoch, hello]);
  const detail = key && hello && data?.key === key && data.epoch === epoch && data.detail;
  return useMemo(() => (team && detail ? withGroupRoster(team, detail) : team), [team, detail]);
}
