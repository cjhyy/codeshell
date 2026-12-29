import { expect, test } from "bun:test";
import { browserDevice, parseAccountDevices } from "./account-devices.js";

const device = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  kind: "phone",
  name: "iPhone",
  createdAt: 1,
  current: false,
  online: true,
  using: ["Studio Mac"],
};

test("a browser is named by its brand and system, and always has a name", () => {
  expect(
    browserDevice({
      userAgent: "",
      userAgentData: {
        brands: [{ brand: "Not A Brand" }, { brand: "Google Chrome" }],
        platform: "macOS",
      },
    }),
  ).toEqual({ kind: "browser", name: "Google Chrome · macOS" });
  expect(
    browserDevice({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605 Version/19 Safari/605",
    }).name,
  ).toBe("Safari · macOS");
  expect(browserDevice({}).name).toBe("浏览器");
});

test("only the known device fields are kept and a malformed list is refused", () => {
  expect(parseAccountDevices({ devices: [{ ...device, secret: "x" }] })).toEqual([device as never]);
  for (const devices of [undefined, [{ ...device, kind: "tv" }], [{ ...device, using: [1] }]])
    expect(() => parseAccountDevices({ devices })).toThrow("设备列表数据无效");
});
