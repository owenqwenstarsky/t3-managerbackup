/** Settings → Developer API keys. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { EnvSummary, PublicApiKey } from "../../../../server/shared/types";
import { ApiKeyList, ApiKeysSection } from "../../components/ApiKeys";
import { errorMessage, useConfirm, useToast } from "../../components/feedback";
import { Card, SectionTitle } from "../../components/ui";
import { api } from "../../lib/api";

function DeveloperApiCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const keys = useQuery({ queryKey: ["/api-keys"], queryFn: () => api<PublicApiKey[]>("/api-keys") });
  const userKeys = useQuery({ queryKey: ["/api-keys/users"], queryFn: () => api<PublicApiKey[]>("/api-keys/users") });
  const envs = useQuery({ queryKey: ["envs"], queryFn: () => api<EnvSummary[]>("/envs") });
  const revokeUserKey = useMutation({
    mutationFn: (k: PublicApiKey) => api<{ ok: true }>(`/api-keys/users/${encodeURIComponent(k.id)}`, { method: "DELETE" }),
    onSuccess: (_, k) => toast.success(`${k.owner?.username ?? "User"}'s key ${k.name} revoked`),
    onError: (e) => toast.error("Could not revoke the key", errorMessage(e)),
    onSettled: () => qc.invalidateQueries({ queryKey: ["/api-keys/users"] }),
  });
  const base = `${window.location.origin}/api/v1`;

  return (
    <Card className="p-5 space-y-6" id="section-api">
      <SectionTitle
        title="Developer API"
        subtitle={
          <>
            Scripts, bots and CI use <span className="font-mono">{base}</span> to run agents in environments, control environments, and call models through
            the pool at <span className="font-mono">/cpa/openai</span> and <span className="font-mono">/cpa/anthropic</span>. Send a key as{" "}
            <span className="font-mono">Authorization: Bearer t3mk_…</span>. See <span className="font-mono">docs/developer-api.md</span>.
          </>
        }
      />
      <div>
        <h3 className="text-sm font-semibold">Management keys</h3>
        <p className="text-xs text-ink-3 mt-0.5 mb-2">
          For automation that administers T3 Manager: environments, users, usage limits and the model proxy, as you allow. Model use with these keys shows
          in Usage under the key's name, and is never charged to anyone or limited.
        </p>
        <ApiKeysSection
          kind="management"
          endpoint="/api-keys"
          keys={keys.data}
          loading={keys.isLoading}
          error={keys.error}
          envChoices={envs.data?.map((e) => ({ name: e.name, detail: e.owner }))}
          envsLoading={envs.isLoading}
        />
      </div>
      <div>
        <h3 className="text-sm font-semibold">Users' keys</h3>
        <p className="text-xs text-ink-3 mt-0.5 mb-2">
          Everyone can create their own keys on their Account page. They only reach environments their owner has, and their model use counts towards the
          owner's usage limits. Revoke one here if it leaked.
        </p>
        <ApiKeyList
          keys={userKeys.data}
          loading={userKeys.isLoading}
          error={userKeys.error}
          empty="Nobody has created a key yet."
          revoking={revokeUserKey.isPending ? revokeUserKey.variables?.id : undefined}
          onRevoke={async (k) => {
            const ok = await confirm({
              title: `Revoke ${k.owner?.displayName ?? "this user"}'s key ${k.name}?`,
              body: "Requests with this key fail right away. Its owner can create a new one.",
              confirmLabel: "Revoke key",
              danger: true,
            });
            if (ok) revokeUserKey.mutate(k);
          }}
        />
      </div>
    </Card>
  );
}

export default function Section() {
  return <DeveloperApiCard />;
}
