// Device push credentials live with the gateway. Android accepts the Firebase client
// configuration supplied to this build; local/self-hosted builds can omit it.
module.exports = ({ config }) => ({
  ...config,
  android: {
    ...config.android,
    ...(process.env.CODESHELL_ANDROID_GOOGLE_SERVICES_FILE
      ? { googleServicesFile: process.env.CODESHELL_ANDROID_GOOGLE_SERVICES_FILE }
      : {}),
  },
  plugins: [
    ...config.plugins,
    [
      "expo-notifications",
      {
        defaultChannel: "codeshell-notices",
        mode: process.env.CODESHELL_APNS_ENVIRONMENT === "sandbox" ? "development" : "production",
      },
    ],
  ],
});
