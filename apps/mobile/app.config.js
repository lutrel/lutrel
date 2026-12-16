// APP_VARIANT=development builds a second app with a `.dev` id that installs next to the release one;
// the extensions, app group and keychain group all derive from the id (plugins/with-autofill.js).
const isDev = process.env.APP_VARIANT === "development";

/** @param {{ config: import("expo/config").ExpoConfig }} context app.json's config */
module.exports = ({ config }) => {
  if (!isDev) return config;
  return {
    ...config,
    name: `${config.name} Dev`,
    ios: {
      ...config.ios,
      bundleIdentifier: `${config.ios?.bundleIdentifier}.dev`,
      // Developer mode fetches apple-app-site-association straight from the host, past Apple's CDN cache.
      associatedDomains: config.ios?.associatedDomains?.map((domain) => `${domain}?mode=developer`),
    },
    android: { ...config.android, package: `${config.android?.package}.dev` },
  };
};
