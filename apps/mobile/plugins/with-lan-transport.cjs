// Local HTTP Host addresses are assigned at runtime. The pairing screen limits
// HTTP targets to the LAN; account connections use the system HTTPS browser.
const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

module.exports = (config) =>
  withAndroidManifest(config, (entry) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(entry.modResults);
    application.$["android:usesCleartextTraffic"] = "true";
    return entry;
  });
