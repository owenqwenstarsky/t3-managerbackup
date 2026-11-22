import { Hono } from "hono";
import { type AuthEnv } from "../auth.js";
import { config } from "../config.js";
import { docker, imageExists, imageInfo } from "../docker.js";
import { proxy } from "../proxy.js";
import { settings } from "../settings.js";
import { allow, defineRoutes } from "../http/policy.js";
import { type AppRuntime } from "../runtime/context.js";

export function registerRoutes(api: Hono<AuthEnv>, _deps: AppRuntime) {
  const r = defineRoutes(api);
  r.get("/status", allow("user"), async (c) => {
    if (c.get("user").role !== "admin") return c.json({ docker: await docker.ping().then(() => true).catch(() => false) });
    const [dockerOk, proxyHealth, image] = await Promise.all([
      docker.ping().then(() => true).catch(() => false),
      proxy.health().catch(() => ({ ok: false })),
      imageExists(settings.raw.image).catch(() => false),
    ]);
    return c.json({
      docker: dockerOk,
      proxy: proxyHealth.ok,
      proxyConfigured: config.proxyManagementKey !== "",
      image: { name: settings.raw.image, built: image },
      tsAuthKeySet: settings.raw.tsAuthKey !== "",
    });
  });

  r.get("/image", allow("admin"), async (c) => c.json(await imageInfo(settings.raw.image)));

}
