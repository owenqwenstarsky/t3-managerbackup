import { defineConfig } from "vitest/config";

// test/cross imports the environment image's sandbox client (images/t3-env/sandbox-mcp),
// which isn't in the Docker build context: run it with vitest.cross.config.ts (CI).
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], exclude: ["test/live/**", "test/cross/**"] },
});
