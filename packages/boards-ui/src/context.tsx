import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, useState, type ReactNode } from "react";
import { BoardsError, type BoardsClient, type BoardsRequest } from "./client";
import type { BoardsKit } from "./kit";

const Context = createContext<{ client: BoardsClient; kit: BoardsKit } | null>(null);
function useBoards() { const value = useContext(Context); if (!value) throw new Error("Boards components need a BoardsProvider"); return value; }
export const useBoardsClient = () => useBoards().client;
export const useBoardsKit = () => useBoards().kit;
export const useMe = () => useBoardsClient().viewer;

/** Each host/account/environment gets a separate cache unless its host supplies one. */
export function BoardsProvider({ client, kit, queryClient, children }: { client: BoardsClient; kit: BoardsKit; queryClient?: QueryClient; children: ReactNode }) {
  return <ScopedProvider key={client.scope} client={client} kit={kit} queryClient={queryClient}>{children}</ScopedProvider>;
}
function ScopedProvider({ client, kit, queryClient, children }: { client: BoardsClient; kit: BoardsKit; queryClient?: QueryClient; children: ReactNode }) {
  const [owned] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } }));
  return <Context.Provider value={{ client, kit }}><QueryClientProvider client={queryClient ?? owned}>{children}</QueryClientProvider></Context.Provider>;
}

export function useApi(): BoardsClient["request"] {
  const client = useBoardsClient();
  return <T,>(path: string, init: BoardsRequest = {}): Promise<T> => {
    const method = init.method ?? (init.body !== undefined ? "POST" : "GET");
    if (method !== "GET" && !client.capabilities.canWrite) return Promise.reject(new BoardsError(client.capabilities.readOnlyReason ?? "Boards are read-only", 403));
    return client.request<T>(path, init);
  };
}
