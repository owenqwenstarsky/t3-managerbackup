import { COMPOSED_HANDLER } from "hono/utils/constants";
import type { Hono, MiddlewareHandler } from "hono";
import { assertEnvAccess, type AuthEnv } from "../auth.js";

export type PolicyName = "public" | "user" | "admin" | "env-owner";
const policies = new WeakMap<Function, PolicyName>();
const middlewareHandlers = new WeakSet<Function>();
const registrations = new WeakMap<Function, { policy: PolicyName; handlers: number }>();

export function allow(role: "public" | "user" | "admin"): MiddlewareHandler<AuthEnv> {
  const middleware: MiddlewareHandler<AuthEnv> = async (c, next) => {
    if (role !== "public") {
      const user = c.get("user");
      if (!user) return c.json({ error: "Sign in required" }, 401);
      if (role === "admin" && user.role !== "admin") return c.json({ error: "Only admins can do that" }, 403);
    }
    await next();
  };
  policies.set(middleware, role);
  return middleware;
}

export function allowEnvOwner(param = "name"): MiddlewareHandler<AuthEnv> {
  const middleware: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const user = c.get("user");
    if (!user) return c.json({ error: "Sign in required" }, 401);
    assertEnvAccess(user, c.req.param(param) ?? "");
    await next();
  };
  policies.set(middleware, "env-owner");
  return middleware;
}

/** Keep Hono's contextual handler types, but require an explicit policy at registration. */
export function defineRoutes<T extends Hono<any>>(router: T): T {
  return new Proxy(router, {
    get(target, key) {
      if (key === "use") return (...args: unknown[]) => {
        for (const arg of args) if (typeof arg === "function") middlewareHandlers.add(arg);
        (target.use as Function).apply(target, args);
        return router;
      };
      if (!["get", "post", "put", "patch", "delete", "options", "head", "all"].includes(String(key))) {
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (path: string, policy: MiddlewareHandler, ...handlers: MiddlewareHandler[]) => {
        const name = policies.get(policy);
        if (!name || !handlers.length) throw new Error(`Missing route policy: ${String(key).toUpperCase()} ${path}`);
        // A fresh marker per registration survives Hono mounting and child error wrappers.
        const marker: MiddlewareHandler = (c, next) => policy(c, next);
        registrations.set(marker, { policy: name, handlers: handlers.length });
        (Reflect.get(target, key) as Function).call(target, path, marker, ...handlers);
        return router;
      };
    },
  });
}

export interface RoutePolicy { method: string; path: string; policy: PolicyName }

/** Walk the mounted cookie router, including its subrouters. Middleware alone is not an endpoint. */
export function assertRoutePolicies(app: Hono<any>): RoutePolicy[] {
  const table: RoutePolicy[] = [];
  let pending: { method: string; path: string; left: number } | undefined;
  for (const route of app.routes) {
    let handler: Function = route.handler;
    while ((handler as unknown as Record<string, Function>)[COMPOSED_HANDLER]) handler = (handler as unknown as Record<string, Function>)[COMPOSED_HANDLER]!;
    const registration = registrations.get(handler);
    if (registration) {
      if (pending?.left) throw new Error(`Incomplete route policy: ${pending.method} ${pending.path}`);
      table.push({ method: route.method, path: route.path, policy: registration.policy });
      pending = { method: route.method, path: route.path, left: registration.handlers };
    } else if (pending?.left && pending.method === route.method && pending.path === route.path) {
      pending.left--;
    } else if (!middlewareHandlers.has(handler)) {
      throw new Error(`Missing route policy: ${route.method} ${route.path}`);
    }
  }
  if (pending?.left) throw new Error(`Incomplete route policy: ${pending.method} ${pending.path}`);
  return table;
}
