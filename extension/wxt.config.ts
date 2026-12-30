import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";

// Empty unless `.env.local` asks for it; see `utils/dev-reload.ts`. A function,
// because WXT reads `.env.local` only after it has loaded this file.
const startedAt = String(Date.now());
const buildId = () => (process.env.LIBRE_CR_DEV_RELOAD === "1" ? startedAt : "");

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({
    plugins: [tailwindcss()],
    define: { __LIBRE_CR_BUILD_ID__: JSON.stringify(buildId()) },
  }),
  hooks: {
    // Last, so a half-written build is never taken for a finished one.
    "build:done": async (wxt) => {
      if (buildId()) await writeFile(join(wxt.config.outDir, "build-id.txt"), buildId());
    },
  },
  manifest: ({ browser }) => ({
    name: "Libre CR",
    description:
      "Code review companion: ask focused questions about a GitHub PR, grounded in your local checkout.",
    permissions: ["storage"],
    host_permissions: ["*://github.com/*", "http://127.0.0.1/*", "http://localhost/*"],
    action: { default_popup: "popup.html" },
    // The content script imports it; see `utils/panel-loader.ts`.
    web_accessible_resources: [{ resources: ["panel.js"], matches: ["*://github.com/*"] }],
    ...(browser === "firefox" && {
      browser_specific_settings: {
        gecko: {
          // Can't change once the extension is on addons.mozilla.org.
          id: "libre-cr@oleduc.github.io",
          // The first that asks for the consent below.
          strict_min_version: "140.0",
          // The pull request's code and text reach the model the user picked.
          data_collection_permissions: { required: ["websiteContent"] },
        },
      },
    }),
  }),
});
