import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["extensions/**/*.test.ts", "src/**/*.test.ts"],
    pool: "forks",
    setupFiles: ["./tests/helpers/vitest-profile.ts"],
    testTimeout: 30_000,
  },
});
