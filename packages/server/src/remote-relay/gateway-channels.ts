import { GatewayPermissions, type Permission } from "./gateway-permissions.js";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { GatewayReader, gatewayFrames } from "@cjhyy/code-shell-web/gateway-frames";
import type { DeviceRelayConnectorOptions } from "./connector.js";
import { isRelayHostId, isRelayToken } from "./protocol.js";

interface Link {
  socket?: WebSocket;
  id: string;
  name?: string;
  localId?: string;
  authorizationId: string;
  deviceId: string;
  controller: AbortController;
  reader: GatewayReader;
  ready: boolean;
}

// Keep handoff redemption and the temporary auth.device secret on loopback.
// Only the matching Host can redeem this grant against the account service.
function redeem(config: DeviceRelayConnectorOptions, handoff: string, signal: AbortSignal) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const body = JSON.stringify({ handoff });
    const req = request(
      {
        host: "127.0.0.1",
        port: config.localHost.port,
        path: "/api/v1/relay/session/native",
        method: "POST",
        agent: false,
        signal,
        headers: {
          host: new URL(config.publicOrigin).host,
          origin: config.publicOrigin,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let value = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          value += chunk;
          if (value.length > 16384) res.destroy(Error("Invalid grant"));
        });
        res.on("error", reject);
        res.once("end", () => {
          try {
            const reply = JSON.parse(value);
            if (
              res.statusCode === 200 &&
              reply?.hostId === config.hostId &&
              isRelayToken(reply.hostAccessToken) &&
              isRelayToken(reply.secretHash) &&
              typeof reply.deviceId === "string"
            )
              return resolve(reply);
            reject(Error(reply?.authorizationRemoved === true ? "access_removed" : "denied"));
          } catch {
            reject(Error("denied"));
          }
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(Error("computer_offline")));
    req.end(body);
  });
}

export class GatewayChannels {
  private links = new Map<string, Link>();
  private generation?: number;
  private devices = new Set<string>();
  private revision = 0;
  private store?: GatewayPermissions;
  private access: Permission[] = [];
  private pending = new Map<string, string>();
  private confirming = false;
  constructor(
    private readonly config: DeviceRelayConnectorOptions,
    private readonly control: WebSocket,
  ) {}
  welcome(frame: any) {
    if (
      frame.version !== 1 ||
      frame.environmentId !== this.config.gateway?.environmentId ||
      frame.accountId !== this.config.gateway?.accountId ||
      !Number.isSafeInteger(frame.generation) ||
      frame.generation < 1 ||
      !Array.isArray(frame.activeDeviceIds) ||
      !frame.activeDeviceIds.every(isRelayHostId) ||
      new Set(frame.activeDeviceIds).size !== frame.activeDeviceIds.length ||
      !Number.isSafeInteger(frame.revision) ||
      frame.revision < 0 ||
      frame.pages > 1
    )
      throw Error("Gateway binding mismatch");
    this.devices = new Set(frame.activeDeviceIds);
    this.revision = frame.revision;
    this.generation = frame.generation;
    const directory = this.config.gateway?.directory;
    if (directory) {
      if (!Number.isSafeInteger(frame.credentialEpoch) || frame.credentialEpoch < 1)
        throw Error("Invalid credential epoch");
      this.store = new GatewayPermissions(
        directory,
        JSON.stringify([
          this.config.relayOrigin,
          frame.accountId,
          this.config.hostId,
          frame.environmentId,
          frame.credentialEpoch,
        ]),
      );
      this.access = this.store.sync(this.revision, this.devices);
    }
  }
  ready() {
    this.send({
      type: "event",
      name: "computer_ready",
      ...(this.store && {
        access: this.access.map(({ deviceId, authorizationId, expiresAt }) => ({
          deviceId,
          authorizationId,
          expiresAt,
        })),
      }),
      generation: this.generation,
      revision: this.revision,
    });
  }
  private send(value: object) {
    if (this.control.readyState === WebSocket.OPEN) this.control.send(JSON.stringify(value));
  }
  private release(link: Link, reason?: string) {
    if (this.links.get(link.id) !== link) return;
    this.links.delete(link.id);
    link.controller.abort();
    link.socket?.terminate();
    if (reason) this.send({ type: link.ready ? "closed" : "refused", channelId: link.id, reason });
  }
  close() {
    for (const link of this.links.values()) this.release(link);
  }
  private async confirm(frame: any) {
    const { deviceId, deviceName, authorizationId, challengeId, method, passcode } = frame;
    if (
      frame.generation !== this.generation ||
      !this.devices.has(deviceId) ||
      !isRelayHostId(authorizationId) ||
      !isRelayToken(challengeId) ||
      typeof deviceName !== "string" ||
      !["passcode", "computer"].includes(method) ||
      (method === "passcode" &&
        (typeof passcode !== "string" || !passcode || passcode.length > 128))
    )
      throw Error("Invalid confirmation");
    let allowed = false;
    if (!this.confirming && this.config.gateway?.confirm) {
      this.confirming = true;
      try {
        allowed =
          (await this.config.gateway.confirm(
            deviceName,
            deviceId,
            method === "passcode" ? passcode : undefined,
          )) && this.devices.has(deviceId);
      } catch {
        allowed = false;
      } finally {
        this.confirming = false;
      }
    }
    if (allowed) {
      this.pending.set(deviceId, authorizationId);
      setTimeout(() => {
        if (this.pending.get(deviceId) === authorizationId) this.pending.delete(deviceId);
      }, 35000).unref();
    }
    this.send({
      type: "event",
      name: "access_confirmed",
      deviceId,
      authorizationId,
      challengeId,
      generation: this.generation,
      allowed,
    });
  }
  receive(frame: any) {
    if (frame?.type === "event" && frame.name === "confirm_access") {
      void this.confirm(frame).catch(() => this.control.terminate());
      return;
    }
    if (frame?.type === "event") {
      if (
        !this.generation ||
        frame.generation !== this.generation ||
        !Number.isSafeInteger(frame.revision) ||
        frame.revision < 0 ||
        !isRelayHostId(frame.deviceId)
      )
        throw Error("Invalid device event");
      if (frame.revision <= this.revision) return;
      if (frame.revision !== this.revision + 1) throw Error("Missing device update");
      if (
        frame.name === "device_revoked" ||
        (frame.name === "devices_changed" && frame.action === "remove")
      ) {
        this.devices.delete(frame.deviceId);
        for (const link of this.links.values())
          if (link.deviceId === frame.deviceId) this.release(link);
      } else if (frame.name === "devices_changed" && frame.action === "add")
        this.devices.add(frame.deviceId);
      else throw Error("Invalid device update");
      this.revision = frame.revision;
      if (this.store) this.access = this.store.sync(this.revision, this.devices);
      this.ready();
      return;
    }
    if (!this.generation || !isRelayToken(frame?.channelId)) throw Error("Invalid channel");
    const id = frame.channelId;
    const existing = this.links.get(id);
    if (frame.type === "open" || frame.type === "renew") {
      if (
        frame.generation !== this.generation ||
        frame.hostId !== this.config.hostId ||
        frame.environmentId !== this.config.gateway?.environmentId ||
        !isRelayToken(frame.handoff) ||
        !isRelayHostId(frame.authorizationId) ||
        (existing && existing.authorizationId !== frame.authorizationId) ||
        (frame.type === "open" ? existing : !existing?.ready)
      )
        throw Error("Invalid open");
      if (!this.devices.has(frame.deviceId) || (existing && frame.deviceId !== existing.deviceId)) {
        if (existing) this.release(existing, "access_removed");
        else this.send({ type: "refused", channelId: id, reason: "access_removed" });
        return;
      }
      if (!existing && this.links.size >= 128) {
        this.send({ type: "refused", channelId: id, reason: "busy" });
        return;
      }
      const link: Link = existing ?? {
        id,
        deviceId: frame.deviceId,
        name: typeof frame.deviceName === "string" ? frame.deviceName.slice(0, 100) : undefined,
        reader: new GatewayReader(1048576),
        authorizationId: frame.authorizationId,
        controller: new AbortController(),
        ready: false,
      };
      this.links.set(id, link);
      void this.open(link, frame.handoff).catch((error) => {
        if (
          error?.message === "access_removed" &&
          this.store &&
          this.access.some((a) => a.authorizationId === link.authorizationId)
        ) {
          try {
            this.access = this.store.sync(this.revision, this.devices, { deviceId: link.deviceId });
            this.ready();
          } catch {
            this.control.terminate();
          }
        }
        this.release(link, error?.message === "access_removed" ? "access_removed" : "denied");
      });
      return;
    }
    if (!existing) return;
    if (frame.type === "close") return this.release(existing);
    try {
      const data = existing.reader.read(frame);
      if (data === undefined) return;
      const command = JSON.parse(data);
      if (
        !existing.ready ||
        !existing.socket ||
        command?.type === "pair.complete" ||
        command?.type === "auth.device"
      )
        return this.release(existing, "invalid_message");
      if (existing.socket.bufferedAmount > 4194304) return this.release(existing, "slow_consumer");
      existing.socket.send(data);
    } catch {
      this.release(existing, "invalid_message");
    }
  }
  private async open(link: Link, handoff: string) {
    const {
      hostAccessToken,
      deviceId,
      secretHash,
      gatewayDevice,
      authorizationId,
      authorizationKind,
    } = await redeem(this.config, handoff, link.controller.signal);
    if (
      this.links.get(link.id) !== link ||
      !isRelayToken(hostAccessToken) ||
      typeof deviceId !== "string"
    )
      return;
    if (authorizationId !== link.authorizationId) throw Error("denied");
    if (authorizationKind === "gateway-approved" && !link.ready) {
      const local = this.pending.get(link.deviceId) === authorizationId;
      if (local) this.pending.delete(link.deviceId);
      if (
        !local &&
        !this.access.some(
          (a) =>
            a.deviceId === link.deviceId &&
            a.authorizationId === authorizationId &&
            a.expiresAt > Date.now(),
        )
      )
        throw Error("access_removed");
    }
    if (gatewayDevice !== link.deviceId || !this.devices.has(link.deviceId))
      throw Error("access_removed");
    const opened = () => this.send({ type: "opened", channelId: link.id, hostAccessToken });
    if (link.ready) {
      if (link.localId !== deviceId) throw Error("access_removed");
      opened();
      return;
    }
    link.localId = deviceId;
    const ws = new WebSocket("ws://127.0.0.1:" + this.config.localHost.port + "/ws", {
      headers: {
        host: new URL(this.config.publicOrigin).host,
        origin: this.config.publicOrigin,
        "x-codeshell-host-access": hostAccessToken,
      },
      handshakeTimeout: 5000,
      maxPayload: 4194304,
      followRedirects: false,
      perMessageDeflate: false,
    });
    link.socket = ws;
    ws.on("error", () => this.release(link, "computer_offline"));
    ws.on("close", (code) =>
      this.release(link, [4401, 4403, 4407].includes(code) ? "access_removed" : "computer_offline"),
    );
    ws.once("open", () => {
      if (this.links.get(link.id) === link)
        ws.send(JSON.stringify({ type: "auth.device", deviceId, secretHash, sessionRooms: 1 }));
    });
    ws.on("message", (data, binary) => {
      if (this.links.get(link.id) !== link) return;
      try {
        if (binary) throw Error();
        const text = data.toString();
        if (!link.ready) {
          const event = JSON.parse(text);
          if (event.type !== "auth.ok" || event.device?.id !== deviceId)
            return this.release(link, "denied");
          if (this.store && authorizationKind !== "gateway-dispatch") {
            try {
              this.access = this.store.sync(this.revision, this.devices, {
                name: link.name,
                localId: deviceId,
                deviceId: link.deviceId,
                authorizationId: link.authorizationId,
              });
              this.ready();
            } catch {
              return this.release(link, "save_failed");
            }
          }
          link.ready = true;
          opened();
        }
        for (const part of gatewayFrames(link.id, text, 4194304, randomUUID())) {
          if (this.control.readyState !== WebSocket.OPEN || this.control.bufferedAmount > 4194304)
            return this.release(link, "slow_consumer");
          this.control.send(part);
        }
      } catch {
        this.release(link, "invalid_message");
      }
    });
  }
}
