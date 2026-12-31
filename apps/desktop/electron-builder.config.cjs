const { readFileSync } = require("node:fs");
const path = require("node:path");

const { version } = JSON.parse(
  readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"),
);

module.exports = {
  appId: "org.jesusfilm.phoebe",
  productName: "Phoebe",
  extraMetadata: { version },

  directories: { output: "release" },

  files: [
    "dist/**",
    "package.json",
    "assets/icon/phoebe-256.png",
    "assets/icon/phoebe.ico",
    "!node_modules/phoebe-agent/{apps,docs,scripts,console,.changeset,.github,.agents,.claude}/**",
    "!node_modules/phoebe-agent/*.md",
  ],

  extraResources: [
    { from: "../../console", to: "console" },
    { from: "../../templates", to: "phoebe-agent/templates" },
    { from: "../../prompts", to: "phoebe-agent/prompts" },
    { from: "../../package.json", to: "phoebe-agent/package.json" },
    { from: "../../src", to: "phoebe-agent/src", filter: ["**/*", "!**/*.test.ts"] },
  ],

  publish: {
    provider: "generic",
    url: "https://github.com/JesusFilm/phoebe/releases/latest/download",
  },

  mac: {
    icon: "assets/icon/phoebe.icns",
    target: [
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] },
    ],
    category: "public.app-category.developer-tools",
  },
  win: {
    icon: "assets/icon/phoebe.ico",
    target: [{ target: "nsis", arch: ["x64"] }],
  },
  linux: {
    icon: "assets/icon/phoebe-512.png",
    target: [{ target: "AppImage", arch: ["x64"] }],
    category: "Development",
    executableName: "phoebe",
  },
};
