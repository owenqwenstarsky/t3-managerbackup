import { defineConfig } from "vitest/config";

// Runs against a real Pterodactyl panel (needs PTERO_PANEL_URL, PTERO_API_KEY, PTERO_SERVER). See test/live/.
export default defineConfig({
  test: { include: ["test/live/**/*.test.ts"], testTimeout: 600_000, hookTimeout: 300_000 },
});
