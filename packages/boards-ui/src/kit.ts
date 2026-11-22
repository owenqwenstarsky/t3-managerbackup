import type { ButtonHTMLAttributes, ComponentType, HTMLAttributes, ReactNode, Ref } from "react";
import type { BoardLink } from "@t3m/boards-core";

export type Tone = "good" | "warning" | "serious" | "critical" | "neutral" | "info";
export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "ghost" | "danger"; size?: "sm" | "md"; loading?: boolean; icon?: ReactNode; ref?: Ref<HTMLButtonElement> };
export interface SelectProps<T extends string> { value: T; onChange: (v: T) => void; options: { value: T; label: string }[]; className?: string; label?: string; disabled?: boolean }
export interface ModalProps { open: boolean; onClose: () => void; title: ReactNode; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode; width?: string }
export interface ConfirmOptions { title: string; body?: ReactNode; confirmLabel?: string; cancelLabel?: string; danger?: boolean }
export type Confirm = (options: ConfirmOptions) => Promise<boolean>;
export interface Toast { success: (title: string, body?: ReactNode) => void; error: (title: string, body?: ReactNode) => void; info: (title: string, body?: ReactNode) => void; warning: (title: string, body?: ReactNode) => void }
export type RouteUpdate = (patch: Record<string, string | number | undefined | null>, options?: { push?: boolean; state?: unknown }) => void;
export interface MenuItem { label: string; icon?: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean; hint?: string }
export interface BoardsKit {
  Button: ComponentType<ButtonProps>;
  IconButton: ComponentType<Omit<ButtonProps, "children"> & { label: string; tooltipSide?: "top" | "bottom" }>;
  Modal: ComponentType<ModalProps>;
  Sheet: ComponentType<HTMLAttributes<HTMLElement> & { ref?: Ref<HTMLElement>; onRequestClose: () => void }>;
  Select: <T extends string>(props: SelectProps<T>) => ReactNode;
  Segmented: <T extends string>(props: Omit<SelectProps<T>, "disabled" | "className">) => ReactNode;
  Tooltip: ComponentType<{ content: ReactNode; children: ReactNode; side?: "top" | "bottom" | "right"; align?: "start" | "center" | "end"; hidden?: boolean; className?: string }>;
  Badge: ComponentType<{ tone: Tone; label: string; icon?: ReactNode }>;
  Card: ComponentType<{ className?: string; children: ReactNode; id?: string }>;
  PageHeader: ComponentType<{ title: string; description?: ReactNode; actions?: ReactNode; meta?: ReactNode }>;
  Notice: ComponentType<{ tone?: "info" | "warning" | "critical"; title?: string; children?: ReactNode; action?: ReactNode; onDismiss?: () => void }>;
  Field: ComponentType<{ label: string; hint?: ReactNode; children: ReactNode }>;
  Toggle: ComponentType<{ checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; pending?: boolean }>;
  CopyButton: ComponentType<{ text: string; label?: string; size?: "sm" | "md" }>;
  Spinner: ComponentType<{ className?: string; label?: string }>;
  Skeleton: ComponentType<{ className?: string }>;
  EmptyState: ComponentType<{ icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }>;
  Menu: ComponentType<{ label: string; icon: ReactNode; items: (MenuItem | null | false | undefined)[]; side?: "top" | "bottom"; align?: "start" | "end" }>;
  Markdown: ComponentType<{ text: string }>;
  MarkdownEditor: ComponentType<{ label: string; value: string; onChange: (value: string) => void; maxLength?: number; height?: number; placeholder?: string }>;
  confirm: Confirm;
  toast: Toast;
  relativeTime: (time: number | string | undefined) => string;
  dateTime: (time: number) => string;
  useBoardRoute: () => [URLSearchParams, RouteUpdate];
  useUnsavedChangesGuard: (when: boolean, message?: string) => void;
  setDocumentTitle?: (title: string) => (() => void) | void;
  cardHref: (board: string, id?: string) => string;
  openCard: (board: string, id: string) => void;
  openThread: (link: BoardLink) => void;
  panelHandlesEscape?: boolean;
  canOpenThread?: (link: BoardLink) => boolean;
  /** Admin-only host UI, for example the dashboard's ReviewBotSettings. */
  boardListActions?: ReactNode;
  /** Empty model placeholder is optional in hosts whose Select already shows one. */
  modelPlaceholder?: string | false;
}
