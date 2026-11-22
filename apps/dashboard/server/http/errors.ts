import type { ErrorHandler } from "hono";
import type { AuthEnv } from "../auth.js";
import { config } from "../config.js";
import { ConflictError } from "../skillstore.js";
import { ConflictError as BoardConflictError } from "../boards.js";
import { HttpError } from "../httperror.js";
import { ProxyError } from "../proxy.js";
import { HubError } from "../mcphub.js";

export const handleError: ErrorHandler<AuthEnv> = (err, c) => {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES") {
    if (String((err as Error).message).includes(".sock")) {
      return c.json({ error: `Docker is not reachable at ${config.dockerSocket} (${code})` }, 503);
    }
  }
  if (err instanceof ConflictError) return c.json({ error: err.message, conflicts: err.conflicts }, 409);
  // A stale card edit (the desktop app's boards routes): send the current card so the app can show it.
  if (err instanceof BoardConflictError) return c.json({ error: err.message, item: err.item }, 409);
  const tagged = (err as { status?: unknown }).status;
  // The proxy or hub refusing the dashboard's own credential isn't the caller's sign-in failing.
  const upstream = err instanceof ProxyError || err instanceof HubError ? (err.status === 401 || err.status === 403 ? 502 : err.status) : undefined;
  const status = err instanceof HttpError ? err.status : upstream ?? (tagged === 503 ? 503 : 500);
  if (status >= 500) console.error(err);
  return c.json({ error: err.message }, status as 400);
};
