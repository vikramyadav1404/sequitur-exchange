import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60_000, // the default of 5 seconds is too short for some tests on a slow, busy computer
  },
});
