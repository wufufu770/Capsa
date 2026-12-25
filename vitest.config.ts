import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL("./", import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    restoreMocks: true,
    server: {
      deps: {
        external: ["better-sqlite3"],
      },
    },
  },
  resolve: {
    alias: {
      "@capsa/shared-types": `${root}packages/shared-types/src/index.ts`,
      "@capsa/state-store": `${root}packages/state-store/src/index.ts`,
      "@capsa/security-kernel": `${root}packages/security-kernel/src/index.ts`,
      "@capsa/gateway": `${root}packages/gateway/src/index.ts`,
      "@capsa/agent-core": `${root}packages/agent-core/src/index.ts`,
      "@capsa/terminal-ui": `${root}packages/terminal-ui/src/index.ts`,
      "@capsa/interactive": `${root}packages/interactive/src/index.ts`,
      "@capsa/cli": `${root}apps/cli/src/index.ts`,
      "@capsa/terminal": `${root}apps/terminal/src/index.ts`,
      "@capsa/fork-join": `${root}packages/fork-join/src/index.ts`,
      "@capsa/harness-adapters": `${root}packages/harness-adapters/src/index.ts`,
    },
  },
  ssr: {
    external: ["better-sqlite3"],
  },
});
