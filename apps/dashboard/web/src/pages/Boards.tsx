import { BoardsPage as SharedBoardsPage, BoardsProvider } from "@t3m/boards-ui";
import { Bot } from "lucide-react";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ReviewBotSettings } from "../components/boards/ReviewBotSettings";
import { Button } from "../components/ui";
import { useBoardsClient } from "../lib/boardsClient";
import { useBoardsKit } from "../lib/boardsKit";

export function BoardsPage() {
  const client = useBoardsClient();
  const [reviewBot, setReviewBot] = useState(false);
  const actions = client.capabilities.canAdmin && <Button icon={<Bot className="size-4" />} onClick={() => setReviewBot(true)}>Review bot</Button>;
  const kit = useBoardsKit(actions);
  const queryClient = useQueryClient();
  return <BoardsProvider client={client} kit={kit} queryClient={queryClient}><SharedBoardsPage />{reviewBot && <ReviewBotSettings onClose={() => setReviewBot(false)} />}</BoardsProvider>;
}
