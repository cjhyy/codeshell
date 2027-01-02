import { useEffect, useState } from "react";
import type { SessionDirectoryEntry } from "@cjhyy/code-shell-core/session-v2";
import {
  TeamRunWatch,
  type KnownTeamRun,
  type SessionClient,
} from "@cjhyy/code-shell-session-client";

/** Follow the Host's record of the open group, and of no other. A directory
 * update replaces the row object, so only its address starts a new watch. */
export function useTeamRun(
  client: SessionClient | undefined,
  lead: SessionDirectoryEntry | undefined,
): KnownTeamRun {
  const [read, setRead] = useState<{ key: string; epoch: symbol; run: KnownTeamRun }>();
  const epoch = client?.authorityEpoch;
  const key =
    lead?.team?.role === "lead"
      ? JSON.stringify([lead.hostId, lead.projectId, lead.sessionId, lead.team.id, lead.createdAt])
      : undefined;
  useEffect(() => {
    if (!client || !lead || !key || !epoch) return;
    const show = (run: KnownTeamRun) => setRead({ key, epoch, run });
    const watch = new TeamRunWatch(client, lead, show);
    show(watch.state);
    return () => watch.close();
  }, [client, key, epoch]);
  if (!client || !lead || !key) return;
  return read?.key === key && read.epoch === epoch ? read.run : client.knownTeamRun(lead);
}
