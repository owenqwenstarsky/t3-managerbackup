import path from "node:path";

function env(name: string, fallback = ""): string {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}

/**
 * DATABASE_URL, or one built from POSTGRES_HOST and POSTGRES_PASSWORD (the
 * bundled database in compose). Built here so any password works: it's
 * percent-encoded, which a URL assembled in docker-compose.yml couldn't do.
 */
function databaseUrl(): string {
  const url = env("DATABASE_URL");
  const host = env("POSTGRES_HOST");
  if (url || !host) return url;
  const user = encodeURIComponent(env("POSTGRES_USER", "t3m"));
  const password = encodeURIComponent(process.env.POSTGRES_PASSWORD ?? "");
  const db = encodeURIComponent(env("POSTGRES_DB", "t3m"));
  return `postgres://${user}:${password}@${host}:${env("POSTGRES_PORT", "5432")}/${db}`;
}

export const config = {
  port: Number(env("PORT", "8080")),
  envApiPort: Number(env("ENV_API_PORT", "8081")),
  host: env("HOST", "0.0.0.0"),
  dataDir: path.resolve(env("DATA_DIR", "./data")),
  webDir: path.resolve(env("WEB_DIR", path.join(import.meta.dirname, "..", "web"))),
  /**
   * Postgres for users, sessions and usage limits. `pglite:<dir>` runs an
   * embedded Postgres instead (development only; needs the dev dependencies).
   */
  databaseUrl: databaseUrl(),
  /** Before multi-user setup: the old shared password. It only unlocks the setup wizard now. */
  adminPassword: env("ADMIN_PASSWORD"),
  dockerHost: env("DOCKER_HOST"),
  envSubnetPool: env("ENV_SUBNET_POOL", "10.231.0.0/16"),
  dockerSocket: env("DOCKER_SOCKET", "/var/run/docker.sock"),
  /** Legacy network, visible only for migration. */
  dockerNetwork: env("DOCKER_NETWORK", "t3-net"),
  /** URL the dashboard uses to reach the proxy. */
  proxyUrl: env("PROXY_URL", "http://proxy:8317"),
  /** URL environments use to reach the proxy (same network by default). */
  proxyUrlForEnvs: env("PROXY_URL_FOR_ENVS", "http://t3m-gateway:8317"),
  /** URL environments use to reach this dashboard (T3 Code reads pool limits from it). */
  dashboardUrlForEnvs: env("DASHBOARD_URL_FOR_ENVS", "http://t3m-gateway:8080"),
  proxyManagementKey: env("PROXY_MANAGEMENT_PASSWORD"),
  /** The MCP hub's management API (admin port; dashboard only). */
  mcpHubUrl: env("MCP_HUB_URL", "http://mcp-hub:8319"),
  /** The MCP hub's agent port, as environments reach it. */
  mcpHubUrlForEnvs: env("MCP_HUB_URL_FOR_ENVS", "http://t3m-gateway:8318"),
  mcpHubManagementKey: env("MCP_HUB_MANAGEMENT_PASSWORD"),
  defaultImage: env("T3_IMAGE", "t3-env:latest"),
  seedTsAuthKey: env("TS_AUTHKEY"),
  hostnamePrefix: env("ENV_HOSTNAME_PREFIX", "t3-"),
};

export type Config = typeof config;
