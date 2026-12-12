import { defineConfig } from "vitest/config";

// ../shared has no node_modules of its own. Dedupe makes its imports of these
// packages resolve from this plugin, so tests use one React and one SDK.
export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { dedupe: ["react", "@get-bb/plugin-sdk", "clsx", "tailwind-merge"] },
});
