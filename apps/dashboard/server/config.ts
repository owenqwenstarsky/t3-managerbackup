import path from "node:path";

function env(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}

export const config = {
  port: Number(env("PORT", "8080")),
  host: env("HOST", "0.0.0.0"),
  dataDir: path.resolve(env("DATA_DIR", "./data")),
  webDir: path.resolve(env("WEB_DIR", path.join(import.meta.dirname, "..", "web"))),
  /**
   * Postgres for users, sessions and usage limits. `pglite:<dir>` runs an
   * embedded Postgres instead (development only; needs the dev dependencies).
   */
  databaseUrl: env("DATABASE_URL"),
  /** Before multi-user setup: the old shared password. It only unlocks the setup wizard now. */
  adminPassword: env("ADMIN_PASSWORD"),
  dockerSocket: env("DOCKER_SOCKET", "/var/run/docker.sock"),
  /** Docker network shared by the proxy and every environment. */
  dockerNetwork: env("DOCKER_NETWORK", "t3-net"),
  /** URL the dashboard uses to reach the proxy. */
  proxyUrl: env("PROXY_URL", "http://proxy:8317"),
  /** URL environments use to reach the proxy (same network by default). */
  proxyUrlForEnvs: env("PROXY_URL_FOR_ENVS", env("PROXY_URL", "http://proxy:8317")),
  /** URL environments use to reach this dashboard (T3 Code reads pool limits from it). */
  dashboardUrlForEnvs: env("DASHBOARD_URL_FOR_ENVS", "http://dashboard:8080"),
  proxyManagementKey: env("PROXY_MANAGEMENT_PASSWORD"),
  /** The MCP hub's management API (admin port; dashboard only). */
  mcpHubUrl: env("MCP_HUB_URL", "http://mcp-hub:8319"),
  /** The MCP hub's agent port, as environments reach it. */
  mcpHubUrlForEnvs: env("MCP_HUB_URL_FOR_ENVS", "http://mcp-hub:8318"),
  mcpHubManagementKey: env("MCP_HUB_MANAGEMENT_PASSWORD"),
  defaultImage: env("T3_IMAGE", "t3-env:latest"),
  seedTsAuthKey: env("TS_AUTHKEY"),
  hostnamePrefix: env("ENV_HOSTNAME_PREFIX", "t3-"),
};

export type Config = typeof config;
