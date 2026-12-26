import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // A test waits for something to happen, and not for a time that should be enough. These only end one in which it never happens. They say nothing about how fast
    // the program is: a computer that is slow or busy may need many times as long as another one.
    testTimeout: 600_000,
    hookTimeout: 600_000,
    expect: { poll: { timeout: 60_000 } },
  },
});
