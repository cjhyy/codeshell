import { expect, test } from "bun:test";
import { hostStorageKey, parseHostInput } from "../apps/mobile/src/host-target.js";

test("Desktop pairing QR and previously saved origins select the exact Host", () => {
  const token = "A".repeat(43);
  expect(parseHostInput(` http://192.168.0.21:7788/mobile?pairing=${token} `)).toEqual({
    origin: "http://192.168.0.21:7788",
    pairingToken: token,
  });
  for (const origin of ["http://[fd00::1]:7788", "http://computer.local", "https://host.example"])
    expect(parseHostInput(origin)).toEqual({ origin });
  for (const input of [
    "http://host.example",
    "http://172.32.0.1",
    "https://user@host.example",
    "https://host.example/mobile?pairing=%",
    "https://host.example/#private",
    "https://host.example/login",
  ])
    expect(parseHostInput(input)).toBeNull();
});

test("a pairing secret is scoped to its canonical origin", () => {
  const key = (origin: string) => hostStorageKey(origin, "cs.deviceSecret");
  const origins = [
    "https://one.two",
    "https://one-two",
    "https://one_two",
    "https://host:8443",
    "https://host-8443",
    "http://host:8443",
  ];
  expect(new Set(origins.map(key)).size).toBe(origins.length);
  for (const origin of origins) expect(key(origin)).toMatch(/^[a-zA-Z0-9_-]+\.cs\.deviceSecret$/);
});

test("native account relay links accept only an HTTPS computer and an opaque fragment", () => {
  const origin = "https://computer.example.test";
  const ticket = "a".repeat(43);
  const link = `${origin}/__relay/claim/native#${ticket}`;
  expect(parseHostInput(link)).toEqual({ origin, accountRelay: { ticket } });
  for (const input of [
    link.replace("/native", ""),
    link.replace("https://", "http://"),
    link.replace("#", "?ticket="),
    link.replace("#", "?#"),
    link.replace("/native", "/%6eative"),
    link.replace("#", "#%61"),
    `${origin}/mobile#${ticket}`,
  ])
    expect(parseHostInput(input)).toBeNull();
});
