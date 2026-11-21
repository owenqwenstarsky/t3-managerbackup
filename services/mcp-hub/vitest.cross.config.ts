import { defineConfig } from "vitest/config";

// Tests across the hub and the sandbox client in images/t3-env/sandbox-mcp (needs the whole repo).
// SANDBOX_LIVE=1 runs the contract test against the real provider instead (needs SANDBOX_API_KEY).
const live = process.env.SANDBOX_LIVE === "1";
export default defineConfig({
  test: live
    ? { include: ["test/cross/**/*.live.test.ts"], testTimeout: 600_000, hookTimeout: 300_000 }
    : { include: ["test/cross/**/*.test.ts"], exclude: ["test/cross/**/*.live.test.ts"] },
});
