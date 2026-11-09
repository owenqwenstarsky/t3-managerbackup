import { defineConfig } from "vitest/config";

// Runs against the real sandbox provider (needs SANDBOX_API_KEY). See test/live/.
export default defineConfig({
  test: { include: ["test/live/**/*.test.ts"], testTimeout: 600_000, hookTimeout: 300_000 },
});
