import { defineConfig } from "vitest/config";
// Database tests migrate a fresh PGlite in beforeAll, which takes over 10 s when every file runs at once.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], setupFiles: ["test/setup.ts"], hookTimeout: 60_000 } });
