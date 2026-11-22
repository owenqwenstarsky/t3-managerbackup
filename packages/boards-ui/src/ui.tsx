import type { ComponentProps } from "react";
import { useBoardsKit } from "./context";
import type { BoardsKit, SelectProps } from "./kit";
export type { Tone, ButtonProps, MenuItem } from "./kit";
export const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");
export const inputClass = "w-full h-9 rounded-lg border border-line bg-surface px-3 text-sm text-ink placeholder:text-ink-3 outline-none focus:border-accent focus:ring-2 focus:ring-accent/20";
export function Button(props: ComponentProps<BoardsKit["Button"]>) { const Component = useBoardsKit().Button; return <Component {...props} />; }
export function IconButton(props: ComponentProps<BoardsKit["IconButton"]>) { const Component = useBoardsKit().IconButton; return <Component {...props} />; }
export function Modal(props: ComponentProps<BoardsKit["Modal"]>) { const Component = useBoardsKit().Modal; return <Component {...props} />; }
export function Sheet(props: ComponentProps<BoardsKit["Sheet"]>) { const Component = useBoardsKit().Sheet; return <Component {...props} />; }
export function Tooltip(props: ComponentProps<BoardsKit["Tooltip"]>) { const Component = useBoardsKit().Tooltip; return <Component {...props} />; }
export function Card(props: ComponentProps<BoardsKit["Card"]>) { const Component = useBoardsKit().Card; return <Component {...props} />; }
export function PageHeader(props: ComponentProps<BoardsKit["PageHeader"]>) { const Component = useBoardsKit().PageHeader; return <Component {...props} />; }
export function Notice(props: ComponentProps<BoardsKit["Notice"]>) { const Component = useBoardsKit().Notice; return <Component {...props} />; }
export function Field(props: ComponentProps<BoardsKit["Field"]>) { const Component = useBoardsKit().Field; return <Component {...props} />; }
export function Toggle(props: ComponentProps<BoardsKit["Toggle"]>) { const Component = useBoardsKit().Toggle; return <Component {...props} />; }
export function CopyButton(props: ComponentProps<BoardsKit["CopyButton"]>) { const Component = useBoardsKit().CopyButton; return <Component {...props} />; }
export function Spinner(props: ComponentProps<BoardsKit["Spinner"]>) { const Component = useBoardsKit().Spinner; return <Component {...props} />; }
export function Skeleton(props: ComponentProps<BoardsKit["Skeleton"]>) { const Component = useBoardsKit().Skeleton; return <Component {...props} />; }
export function EmptyState(props: ComponentProps<BoardsKit["EmptyState"]>) { const Component = useBoardsKit().EmptyState; return <Component {...props} />; }
export function Menu(props: ComponentProps<BoardsKit["Menu"]>) { const Component = useBoardsKit().Menu; return <Component {...props} />; }
export function MarkdownEditor(props: ComponentProps<BoardsKit["MarkdownEditor"]>) { const Component = useBoardsKit().MarkdownEditor; return <Component {...props} />; }
export function StatusBadge(props: ComponentProps<BoardsKit["Badge"]>) { const Component = useBoardsKit().Badge; return <Component {...props} />; }

export function Select<T extends string>(props: SelectProps<T>) { const Component = useBoardsKit().Select; return <Component {...props} />; }
export function Segmented<T extends string>(props: Omit<SelectProps<T>, "disabled" | "className">) { const Component = useBoardsKit().Segmented; return <Component {...props} />; }
