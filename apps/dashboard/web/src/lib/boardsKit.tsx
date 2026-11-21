import { lazy, useMemo, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { BoardsKit } from "@t3m/boards-ui";
import * as ui from "../components/ui";
import { useConfirm, useToast } from "../components/feedback";
import { ago, dateTime } from "./format";
import { useHashParams, useUnsavedChangesGuard } from "./hooks";

const MarkdownEditor = lazy(() => import("../components/MarkdownEditor").then((m) => ({ default: m.MarkdownEditor })));
function Markdown({ text }: { text: string }) {
  return <div className="md-preview"><ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" /> }}>{text}</ReactMarkdown></div>;
}
const cardHref = (board: string, id?: string) => `#/boards?b=${encodeURIComponent(board)}${id ? `&item=${encodeURIComponent(id)}` : ""}`;
const primitives = {
  ...ui,
  Badge: ui.StatusBadge,
  Sheet: ({ onRequestClose: _onRequestClose, ...props }) => <aside {...props} />,
  Markdown,
  MarkdownEditor,
  relativeTime: ago,
  dateTime,
  useBoardRoute: useHashParams,
  useUnsavedChangesGuard,
  setDocumentTitle: (title: string) => {
    const before = document.title;
    document.title = `${title} · T3 Manager`;
    return () => { document.title = before; };
  },
  cardHref,
  openCard: (board: string, id: string) => { window.location.hash = cardHref(board, id); },
  openThread: (link) => { if (link.url) window.open(link.url, "_blank", "noopener,noreferrer"); },
} satisfies Omit<BoardsKit, "confirm" | "toast">;

export function useBoardsKit(boardListActions?: ReactNode): BoardsKit {
  const confirm = useConfirm();
  const toast = useToast();
  return useMemo(() => ({ ...primitives, confirm, toast, boardListActions }), [confirm, toast, boardListActions]);
}
