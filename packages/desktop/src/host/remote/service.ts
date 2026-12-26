import { PrivateHostPeer, type PrivatePort } from "../native-peer.js";
import { HostedMobile } from "./mobile.js";
import { codeShellHome } from "@cjhyy/code-shell-core";
import { join } from "node:path";

import { HostedAccountDevices } from "./account-devices.js";
import { HostedCloudProjects } from "./cloud-projects.js";
import { HostedCloudAccount } from "./cloud-account.js";
import { hostedRooms, type RoomHostSources } from "../rooms/service.js";
export function bindRemoteServices(
  port: PrivatePort,
  userData: string,
  roomSources?: RoomHostSources,
) {
  let rooms: ReturnType<typeof hostedRooms> | undefined;
  let closed = false;
  function roomService() {
    if (closed || !roomSources) throw Error("Room Host unavailable");
    return (rooms ??= hostedRooms(() => peer, userData, roomSources));
  }
  const account = new HostedCloudAccount(
    () => peer,
    join(userData, "cloud-account", "session.enc"),
  );
  const mobile = new HostedMobile(
    () => peer,
    join(userData, "mobile-remote", "relay.enc"),
    join(codeShellHome(), "desktop"),
    account.manager,
  );
  const devices = new HostedAccountDevices(
    () => peer,
    account.manager,
    (identity, signal) => mobile.controller.accountRelaySource(identity, signal),
  );
  const projects = new HostedCloudProjects(() => peer, account);
  const peer: PrivateHostPeer = new PrivateHostPeer(
    port,
    (method, input, signal) => {
      if (method.startsWith("rooms/") && roomSources)
        return roomService().run(method, input, signal);
      if (method === "cloud/shutdown")
        // Both rotated grants must be on disk before quitting; a failure offers a retry.
        return Promise.all([account.close(), mobile.controller.savePendingGrant()]).then(() => {});
      if (method === "cloud/account") return account.run(input, signal);
      if (method.startsWith("devices/")) return devices.run(method, input, signal);
      if (method.startsWith("projects/")) return projects.run(method, input, signal);
      return mobile.run(method, input, signal);
    },
    () => {
      closeRooms();
      devices.close();
      void Promise.allSettled([account.close(), mobile.close(), projects.close()]);
    },
    (method, raw) => {
      if (method.startsWith("rooms/")) rooms?.notice(method, raw);
      if (method === "mobile/targetEnded") mobile.targetEnded((raw as { id?: string })?.id);
    },
  );
  function closeRooms() {
    closed = true;
    const owner = rooms;
    rooms = undefined;
    owner?.close();
  }
  return {
    roomService,
    async close() {
      closeRooms();
      devices.close();
      try {
        await Promise.allSettled([account.close(), projects.close(), mobile.close()]);
      } finally {
        peer.close();
      }
    },
  };
}
