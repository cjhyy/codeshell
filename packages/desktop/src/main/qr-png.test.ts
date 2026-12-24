import { expect, test } from "bun:test";
import { renderQrPng } from "./qr-png.js";

test("renders a 512 px PNG QR code", async () => {
  const bytes = Buffer.from(await renderQrPng("https://example.com/mobile?pairing=one-time"));
  expect([...bytes.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  expect(bytes.readUInt32BE(16)).toBe(512);
  expect(bytes.readUInt32BE(20)).toBe(512);
});
