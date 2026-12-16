/** @type {import('@bacons/apple-targets/app.plugin').ConfigFunction} */
module.exports = (config) => ({
  type: "share",
  name: "LutrelShareExtension",
  displayName: config.name,
  bundleIdentifier: ".share",
  deploymentTarget: "16.4",
});
