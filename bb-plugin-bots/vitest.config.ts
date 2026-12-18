import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  resolve: { dedupe: ["react", "@get-bb/plugin-sdk", "clsx", "tailwind-merge"] },
  test: {
    // Integration tests create real Git checkouts and isolated BB worktrees.
    maxWorkers: 2,
    // Node 25+ shadows jsdom's localStorage without a backing file.
    poolOptions: { forks: { execArgv: Number(process.versions.node.split(".")[0]) >= 25 ? ["--no-experimental-webstorage"] : [] } },
    testTimeout: 60_000,
    hookTimeout: 30_000,
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
  },
});
