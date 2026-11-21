/**
 * The admin audit log: filter helpers (kept pure so they can be tested without a DOM)
 * and the TanStack Query hooks behind the Audit log page.
 */
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AuditEntry, AuditPage, AuditSettings } from "../../../server/shared/types";
import { api, qs } from "./api";

/** Category filter values: an id, and the action prefix the server filters on. */
export const AUDIT_CATEGORIES = [
  { id: "all", label: "All", prefix: "" },
  { id: "auth", label: "Sign-in", prefix: "auth." },
  { id: "user", label: "Users", prefix: "user." },
  { id: "setup", label: "Setup", prefix: "setup." },
  { id: "settings", label: "Settings", prefix: "settings." },
  { id: "env", label: "Environments", prefix: "env." },
  { id: "apikey", label: "API keys", prefix: "apikey." },
  { id: "git", label: "Git credentials", prefix: "git." },
  { id: "desktop", label: "Desktop", prefix: "desktop." },
  { id: "share", label: "Shares", prefix: "share." },
  { id: "board", label: "Boards", prefix: "board." },
  { id: "limits", label: "Limits", prefix: "limits." },
  { id: "hub", label: "Agents", prefix: "hub." },
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number]["id"];

/**
 * Actor filter value for entries no person caused (actor null: the system and
 * its loops). Agent actions (`hub.*`) carry their environment owner as actor, so
 * the Agents category is the way to see those.
 */
export const SYSTEM_ACTOR = "system";

/** The page's filters as they sit in the hash query string. Dates are local `YYYY-MM-DD`. */
export interface AuditFilters {
  cat: AuditCategory;
  actor: string;
  target: string;
  from: string;
  to: string;
}

export const EMPTY_FILTERS: AuditFilters = { cat: "all", actor: "", target: "", from: "", to: "" };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads the filters from the hash params, dropping anything malformed. */
export function readAuditFilters(params: URLSearchParams): AuditFilters {
  const cat = params.get("cat") ?? "";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  return {
    cat: AUDIT_CATEGORIES.some((c) => c.id === cat) ? (cat as AuditCategory) : "all",
    actor: params.get("actor") ?? "",
    target: params.get("q") ?? "",
    from: DATE.test(from) ? from : "",
    to: DATE.test(to) ? to : "",
  };
}

/** The hash params for these filters; empty values are left out (undefined removes the param). */
export function auditFilterParams(f: AuditFilters): Record<string, string | undefined> {
  return {
    cat: f.cat === "all" ? undefined : f.cat,
    actor: f.actor || undefined,
    q: f.target || undefined,
    from: f.from || undefined,
    to: f.to || undefined,
  };
}

export function hasAuditFilters(f: AuditFilters): boolean {
  return f.cat !== "all" || !!f.actor || !!f.target || !!f.from || !!f.to;
}

/** Start of a local calendar day, in ms. */
function dayStart(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

/**
 * The API query for these filters. The date range is inclusive of whole local days:
 * `to` runs to the last millisecond of that day.
 */
export function auditQuery(f: AuditFilters): Record<string, string | number | undefined> {
  const prefix = AUDIT_CATEGORIES.find((c) => c.id === f.cat)?.prefix;
  return {
    action: prefix || undefined,
    actor: f.actor || undefined,
    target: f.target.trim() || undefined,
    from: f.from ? dayStart(f.from) : undefined,
    to: f.to ? dayStart(f.to) + 86_400_000 - 1 : undefined,
  };
}

/** The environment an agent action came from (`detail.env`), when there is one. */
export function auditEnv(e: Pick<AuditEntry, "detail">): string | null {
  const env = detailField(e.detail, "env");
  return typeof env === "string" && env ? env : null;
}

/** `detail.outcome` as shown in the Outcome column: ok, error, or null when the entry has none. */
export function auditOutcome(e: Pick<AuditEntry, "detail">): { ok: boolean; label: string } | null {
  const o = detailField(e.detail, "outcome");
  if (o === undefined || o === null || o === "") return null;
  const label = String(o);
  return { ok: /^(ok|success|allowed)$/i.test(label), label };
}

function detailField(detail: unknown, key: string): unknown {
  return detail && typeof detail === "object" && !Array.isArray(detail) ? (detail as Record<string, unknown>)[key] : undefined;
}

export const AUDIT_PAGE_SIZE = 100;

/** The audit log for these filters, newest first, a page at a time. */
export function useAuditLog(f: AuditFilters) {
  const query = auditQuery(f);
  return useInfiniteQuery({
    queryKey: ["audit", query],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api<AuditPage>(`/audit${qs({ ...query, limit: AUDIT_PAGE_SIZE, before: pageParam ?? undefined })}`),
    getNextPageParam: (last) => last.next ?? undefined,
    // Changing a filter keeps the old rows on screen until the new ones arrive.
    placeholderData: keepPreviousData,
  });
}

export function useAuditSettings() {
  return useQuery({ queryKey: ["audit-settings"], queryFn: () => api<AuditSettings>("/audit/settings") });
}

export function useSaveAuditSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AuditSettings) => api<AuditSettings>("/audit/settings", { method: "PUT", body }),
    onSuccess: (data) => qc.setQueryData(["audit-settings"], data),
  });
}

export const MAX_RETENTION_DAYS = 3650;
