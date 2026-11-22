/** How often the dashboard checks whether the gateway container changed. */
export const ENV_NETWORK_CHECK_MS = 5_000;
/** How often it converges every environment network regardless. */
export const ENV_NETWORK_FULL_MS = 30_000;

export interface EnvNetworkDeps {
  /** The gateway container's id, if there is one (a cheap, filtered container list). */
  gatewayId(): Promise<string | undefined>;
  /** Attaches the gateway and environments to every environment network. */
  reconcile(): Promise<void>;
  now?(): number;
}

/**
 * One tick of the env-networks loop. Compose attaches a recreated mcp-hub
 * (the gateway) only to its own networks, so environments can't reach the
 * proxy, the dashboard's env API or the hub until it's attached to theirs.
 * Converge as soon as a new gateway appears instead of on the next full
 * pass. A failed pass is retried on every check until one succeeds, so the
 * worker (and the dashboard's readiness, which reads it) never reports a
 * skipped check as converged.
 */
export function envNetworkTicker(deps: EnvNetworkDeps, fullEveryMs = ENV_NETWORK_FULL_MS): () => Promise<void> {
  const now = deps.now ?? Date.now;
  let attachedTo: string | undefined;
  let nextFull = 0;
  let converged = false;
  return async () => {
    const id = await deps.gatewayId();
    if (converged && id === attachedTo && now() < nextFull) return;
    converged = false;
    nextFull = now() + fullEveryMs;
    await deps.reconcile();
    attachedTo = id;
    converged = true;
  };
}
