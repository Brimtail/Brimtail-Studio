import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@brimtail/shared-types": path.resolve(import.meta.dirname, "packages/shared-types/src/index.ts"),
    },
  },
  test: {
    include: ["services/**/test/**/*.test.ts", "tests/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    testTimeout: 30000,
  },
});
