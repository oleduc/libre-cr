import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineConfig } from "wxt";

// Empty unless `.env.local` asks for it; see `utils/dev-reload.ts`. A function,
// because WXT reads `.env.local` only after it has loaded this file.
const startedAt = String(Date.now());
const buildId = () => (process.env.LIBRE_CR_DEV_RELOAD === "1" ? startedAt : "");

export default defineConfig({
  modules: ["@wxt-dev/module-react"],
  vite: () => ({ define: { __LIBRE_CR_BUILD_ID__: JSON.stringify(buildId()) } }),
  hooks: {
    // Last, so a half-written build is never taken for a finished one.
    "build:done": async (wxt) => {
      if (buildId()) await writeFile(join(wxt.config.outDir, "build-id.txt"), buildId());
    },
  },
  manifest: {
    name: "Libre CR",
    description:
      "Code review companion: ask focused questions about a GitHub PR, grounded in your local checkout.",
    permissions: ["storage"],
    host_permissions: ["*://github.com/*", "http://127.0.0.1/*", "http://localhost/*"],
    action: { default_popup: "popup.html" },
  },
});
