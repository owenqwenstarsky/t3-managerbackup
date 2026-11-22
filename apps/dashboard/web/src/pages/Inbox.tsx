import { BoardsProvider, InboxPage as SharedInboxPage } from "@t3m/boards-ui";
import { useQueryClient } from "@tanstack/react-query";
import { useBoardsClient } from "../lib/boardsClient";
import { useBoardsKit } from "../lib/boardsKit";

export function InboxPage() {
  const client = useBoardsClient();
  const kit = useBoardsKit();
  const queryClient = useQueryClient();
  return <BoardsProvider client={client} kit={kit} queryClient={queryClient}><SharedInboxPage /></BoardsProvider>;
}
