import { useQuery } from "@tanstack/react-query";
import type { Inbox } from "@t3m/boards-core";
import { api } from "./api";
export { inboxActionCount } from "@t3m/boards-core";

/** Shared with the page's query so the sidebar count always matches it. */
export function useInbox(refetchInterval = 30_000) {
  return useQuery({ queryKey: ["inbox"], queryFn: () => api<Inbox>("/me/inbox"), refetchInterval });
}
