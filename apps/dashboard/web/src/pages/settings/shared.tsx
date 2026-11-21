/**
 * What the Settings sections share. Each section loads `["settings"]` itself through
 * `useSettings`, so only the section on screen fetches, and they all share one cache entry.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { PriceRule, Settings } from "../../../../server/shared/types";
import { errorMessage, useToast } from "../../components/feedback";
import { Button, Notice, Skeleton } from "../../components/ui";
import { api } from "../../lib/api";

export type SettingsResponse = Settings & { defaultPricing: PriceRule[] };

export type SettingsPatch = Partial<{ tsAuthKey: string; hostnamePrefix: string; image: string; pricing: PriceRule[] }>;
export type SaveFn = (patch: SettingsPatch, opts: { success: string; onSuccess?: () => void }) => void;

export function useSettings() {
  return useQuery({ queryKey: ["settings"], queryFn: () => api<SettingsResponse>("/settings") });
}

/** Saves plain settings fields (`PUT /settings`) with a toast either way. */
export function useSaveSettings(): { save: SaveFn; saving: boolean } {
  const qc = useQueryClient();
  const toast = useToast();
  const m = useMutation({
    mutationFn: (patch: SettingsPatch) => api<Settings>("/settings", { method: "PUT", body: patch }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["settings"] }),
  });
  const save: SaveFn = (patch, opts) =>
    m.mutate(patch, {
      onSuccess: () => {
        toast.success(opts.success);
        opts.onSuccess?.();
      },
      onError: (e) => toast.error("Could not save settings", errorMessage(e)),
    });
  return { save, saving: m.isPending };
}

/** A section's placeholder while it (or its code) loads. */
export function SectionSkeleton() {
  return <Skeleton className="h-48 rounded-[14px]" />;
}

/** Renders its children once the settings have loaded, with a skeleton before and a retry on failure. */
export function SettingsGate({ children }: { children: (s: SettingsResponse) => ReactNode }) {
  const q = useSettings();
  if (q.data) return <>{children(q.data)}</>;
  if (q.error) {
    return (
      <Notice tone="critical" title="Could not load settings" action={<Button size="sm" onClick={() => q.refetch()}>Retry</Button>}>
        {errorMessage(q.error)}
      </Notice>
    );
  }
  return <SectionSkeleton />;
}

/** Environments a settings change couldn't be written to. */
export function FailedEnvsNotice({ failed }: { failed: { env: string; error: string }[] }) {
  if (!failed.length) return null;
  return (
    <Notice tone="warning" title={`${failed.length} environment${failed.length === 1 ? "" : "s"} weren't updated`}>
      <ul className="mt-1 space-y-0.5 text-xs">
        {failed.map((f) => (
          <li key={f.env}>
            <span className="font-medium">{f.env}</span>: {f.error}
          </li>
        ))}
      </ul>
    </Notice>
  );
}
