import assert from "node:assert/strict";

/** Only an authenticated browser's display metadata may be posted on session restore. */
export function browserDeviceResponse(request) {
  assert.equal(request.method(), "POST");
  const device = request.postDataJSON();
  assert.deepEqual(Object.keys(device).sort(), ["kind", "name"]);
  assert.equal(device.kind, "browser");
  assert.ok(device.name.trim());
  return { device: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } };
}
