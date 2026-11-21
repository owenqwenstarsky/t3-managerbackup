import { AlertTriangle, Check, CheckCircle2, CircleDashed, Copy, Info, Loader2, X, XCircle } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { copyText } from "../lib/clipboard";
import { ago } from "../lib/format";

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(" ");
}

type Variant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: "sm" | "md";
  loading?: boolean;
  icon?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
};
export function Button({ variant = "secondary", size = "md", loading, icon, className, children, ...rest }: ButtonProps) {
  const styles: Record<Variant, string> = {
    primary: "bg-accent text-accent-ink hover:brightness-110 shadow-sm",
    secondary: "bg-surface text-ink border border-line hover:bg-surface-2",
    ghost: "text-ink-2 hover:bg-surface-2 hover:text-ink",
    danger: "bg-critical text-white hover:brightness-110",
  };
  return (
    <button
      {...rest}
      type={rest.type ?? "button"}
      disabled={rest.disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap",
        size === "sm" ? "h-8 px-2.5 text-[13px]" : "h-9 px-3.5 text-sm",
        styles[variant],
        className,
      )}
    >
      {loading ? <Loader2 className="size-4 animate-spin" /> : icon}
      {children}
    </button>
  );
}

/** Icon-only button: always labelled, with a visible tooltip on hover and keyboard focus. */
export function IconButton({ label, tooltipSide, ...rest }: Omit<ButtonProps, "children"> & { label: string; tooltipSide?: "top" | "bottom" }) {
  // Icon buttons usually sit at the right edge of a row, so their tooltip grows leftwards.
  return (
    <Tooltip content={label} side={tooltipSide} align="end">
      <Button size="sm" variant="ghost" aria-label={label} {...rest} />
    </Tooltip>
  );
}

/**
 * Lightweight tooltip: shown on hover and on keyboard focus of its child.
 * Pure CSS. It stays display:none until shown so it never widens the page.
 * `hidden` keeps the wrapper (and so the child's identity) while suppressing it.
 */
export function Tooltip({
  content,
  children,
  side = "bottom",
  align = "center",
  hidden,
  className,
}: {
  content: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom" | "right";
  align?: "start" | "center" | "end";
  hidden?: boolean;
  className?: string;
}) {
  const empty = content === undefined || content === null || content === "";
  return (
    <span className={cx("group/tip relative inline-flex", className)}>
      {children}
      {!empty && !hidden && (
        // The tooltip repeats the child's accessible name, so it is hidden from assistive tech.
        <span
          aria-hidden
          className={cx(
            "pointer-events-none absolute z-50 hidden w-max max-w-[min(18rem,calc(100vw-2rem))] rounded-md bg-ink px-2 py-1 text-[11px] font-medium leading-snug text-page shadow-lg",
            "group-hover/tip:block group-has-[:focus-visible]/tip:block",
            side === "right"
              ? "left-full top-1/2 ml-2 -translate-y-1/2"
              : cx(align === "end" ? "right-0" : align === "start" ? "left-0" : "left-1/2 -translate-x-1/2", side === "top" ? "bottom-full mb-1.5" : "top-full mt-1.5"),
          )}
        >
          {content}
        </span>
      )}
    </span>
  );
}

export function Card({ className, children, id }: { className?: string; children: ReactNode; id?: string }) {
  return (
    <div id={id} className={cx("card", className)}>
      {children}
    </div>
  );
}

/** Title block at the top of every page. */
export function PageHeader({ title, description, actions, meta }: { title: string; description?: ReactNode; actions?: ReactNode; meta?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="text-sm text-ink-3 mt-0.5">{description}</p>}
        {meta && <div className="mt-1 text-xs text-ink-3">{meta}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function SectionTitle({ title, subtitle, action, as: H = "h2" }: { title: ReactNode; subtitle?: ReactNode; action?: ReactNode; as?: "h2" | "h3" }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 mb-3">
      <div className="min-w-0 flex-1 basis-72">
        <H className="text-[15px] font-semibold text-ink">{title}</H>
        {subtitle && <p className="text-[13px] text-ink-3 mt-0.5">{subtitle}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export type Tone = "good" | "warning" | "serious" | "critical" | "neutral" | "info";
const toneIcon: Record<Tone, ReactNode> = {
  good: <CheckCircle2 className="size-3.5" style={{ color: "var(--good)" }} />,
  warning: <AlertTriangle className="size-3.5" style={{ color: "var(--warning)" }} />,
  serious: <AlertTriangle className="size-3.5" style={{ color: "var(--serious)" }} />,
  critical: <XCircle className="size-3.5" style={{ color: "var(--critical)" }} />,
  neutral: <CircleDashed className="size-3.5 text-ink-3" />,
  info: <Loader2 className="size-3.5 animate-spin" style={{ color: "var(--accent)" }} />,
};

/** Status badge: icon + label, never color alone. */
export function StatusBadge({ tone, label, icon }: { tone: Tone; label: string; icon?: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-2 py-0.5 text-xs font-medium text-ink-2">
      {icon ?? toneIcon[tone]}
      {label}
    </span>
  );
}

export function Notice({
  tone = "info",
  title,
  children,
  action,
  onDismiss,
}: {
  tone?: "info" | "warning" | "critical";
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
}) {
  const color = tone === "critical" ? "var(--critical)" : tone === "warning" ? "var(--warning)" : "var(--accent)";
  const Icon = tone === "info" ? Info : AlertTriangle;
  return (
    <div
      role={tone === "critical" ? "alert" : undefined}
      className="flex flex-wrap sm:flex-nowrap gap-3 rounded-xl border border-line bg-surface p-3.5 text-sm"
      style={{ borderLeft: `3px solid ${color}` }}
    >
      <Icon className="size-4 mt-0.5 shrink-0" style={{ color }} />
      <div className="flex-1 min-w-0">
        {title && <div className="font-medium text-ink">{title}</div>}
        {children && <div className="text-ink-2 mt-0.5 leading-relaxed">{children}</div>}
      </div>
      {action && <div className="shrink-0 self-center">{action}</div>}
      {onDismiss && (
        <button onClick={onDismiss} className="self-start rounded-md p-0.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label="Dismiss">
          <X className="size-4" />
        </button>
      )}
    </div>
  );
}

// --- modal ---------------------------------------------------------------------

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/** Open modals, innermost last: only the top one reacts to Escape and traps focus. */
const modalStack: string[] = [];

/**
 * What every dialog does while open: locks page scroll, moves focus in (to an
 * `[autofocus]`/`[data-autofocus]` element, else the dialog), closes on Escape,
 * keeps Tab inside, and gives focus back on close. Nested dialogs leave this to
 * the innermost one.
 */
export function useDialog(open: boolean, ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const id = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    modalStack.push(id);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // Initial focus: an autofocus field if there is one, otherwise the dialog itself.
    const el = ref.current;
    if (el && !el.contains(document.activeElement)) {
      const auto = el.querySelector<HTMLElement>("[autofocus], [data-autofocus]");
      (auto ?? el).focus({ preventScroll: true });
    }
    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== id) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
        return;
      }
      if (e.key !== "Tab" || !ref.current) return;
      const nodes = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
      if (!nodes.length) {
        e.preventDefault();
        return;
      }
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = modalStack.lastIndexOf(id);
      if (i >= 0) modalStack.splice(i, 1);
      if (modalStack.length === 0) document.body.style.overflow = overflow;
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [open, id, ref]);
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = "max-w-lg",
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  useDialog(open, ref, onClose);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start sm:items-center justify-center p-4 overflow-y-auto">
      <div className="fixed inset-0 bg-black/40 backdrop-blur-[2px]" onClick={onClose} aria-hidden />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        tabIndex={-1}
        className={cx("relative w-full card shadow-2xl my-8 outline-none", width)}
      >
        <div className="flex items-start justify-between gap-4 px-5 pt-5">
          <div className="min-w-0">
            <h3 id={`${id}-title`} className="text-base font-semibold">
              {title}
            </h3>
            {subtitle && <p className="text-[13px] text-ink-3 mt-1">{subtitle}</p>}
          </div>
          <button onClick={onClose} className="rounded-md p-1 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        <div className="px-5 py-4">{children}</div>
        {footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3.5">{footer}</div>}
      </div>
    </div>
  );
}

// --- form controls ---------------------------------------------------------------

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[13px] font-medium text-ink mb-1.5">{label}</span>
      {children}
      {hint && <span className="block text-xs text-ink-3 mt-1.5 leading-relaxed">{hint}</span>}
    </label>
  );
}

const fieldBase =
  "h-9 rounded-lg border border-line bg-surface px-3 text-sm text-ink placeholder:text-ink-3 outline-none focus:border-accent focus:ring-2 focus:ring-accent/20";
export const inputClass = `w-full ${fieldBase}`;

export function Select<T extends string>({
  value,
  onChange,
  options,
  className,
  label,
  disabled,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  className?: string;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as T)}
      className={cx(fieldBase, "pr-8 cursor-pointer disabled:opacity-60 disabled:cursor-wait", className)}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/** Single-choice button group, announced as a radio group. Arrow keys move the choice. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  label?: string;
}) {
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    const i = options.findIndex((o) => o.value === value);
    const next = options[(i + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1) + options.length) % options.length];
    onChange(next.value);
    const btn = e.currentTarget.querySelector<HTMLButtonElement>(`[data-value="${CSS.escape(next.value)}"]`);
    btn?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onKey} className="inline-flex max-w-full overflow-x-auto rounded-lg border border-line bg-surface-2 p-0.5">
      {options.map((o) => {
        const selected = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            data-value={o.value}
            onClick={() => onChange(o.value)}
            className={cx(
              "h-7 shrink-0 rounded-md px-2.5 text-[13px] font-medium transition",
              selected ? "bg-surface text-ink shadow-sm" : "text-ink-3 hover:text-ink",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
  pending,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  pending?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-busy={pending || undefined}
      disabled={disabled || pending}
      onClick={() => onChange(!checked)}
      className={cx(
        "relative h-5 w-9 shrink-0 rounded-full transition disabled:cursor-not-allowed",
        checked ? "bg-accent" : "bg-surface-3",
        disabled && "opacity-50",
        pending && "cursor-wait",
      )}
    >
      <span className={cx("absolute top-0.5 grid size-4 place-items-center rounded-full bg-white shadow transition-[left]", checked ? "left-[18px]" : "left-0.5")}>
        {pending && <Loader2 className="size-3 animate-spin text-ink-3" />}
      </span>
    </button>
  );
}

export function CopyButton({ text, label = "Copy", size = "sm" }: { text: string; label?: string; size?: "sm" | "md" }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Button
      size={size}
      icon={state === "done" ? <Check className="size-4" /> : state === "failed" ? <XCircle className="size-4" /> : <Copy className="size-4" />}
      onClick={async () => {
        const ok = await copyText(text);
        setState(ok ? "done" : "failed");
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setState("idle"), ok ? 1500 : 3000);
      }}
    >
      <span aria-live="polite">{state === "done" ? "Copied" : state === "failed" ? "Copy failed, select it instead" : label}</span>
    </Button>
  );
}

export function Spinner({ className, label = "Loading" }: { className?: string; label?: string }) {
  return <Loader2 role="status" aria-label={label} className={cx("size-4 animate-spin text-ink-3", className)} />;
}

/** Placeholder block shown while content loads, so the layout doesn't jump. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx("animate-pulse rounded-md bg-surface-3/70", className)} />;
}

export function EmptyState({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="card flex flex-col items-center text-center px-6 py-14">
      <div className="mb-3 rounded-2xl bg-accent-wash p-3 text-accent">{icon}</div>
      <h3 className="font-semibold">{title}</h3>
      {children && <p className="mt-1.5 max-w-md text-sm text-ink-3 leading-relaxed">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

/** Relative time ("5m ago") with the exact time on hover. */
export function RelativeTime({ value, prefix }: { value: number | string | undefined; prefix?: string }) {
  useTick(30_000);
  if (!value) return <span>–</span>;
  const t = typeof value === "string" ? Date.parse(value) : value;
  if (Number.isNaN(t)) return <span>–</span>;
  const d = new Date(t);
  return (
    <time dateTime={d.toISOString()} title={d.toLocaleString()}>
      {prefix ? `${prefix} ` : ""}
      {ago(t)}
    </time>
  );
}

/** "Updated 12s ago" next to a page title, for data that polls. */
export function UpdatedAt({ at, fetching }: { at: number; fetching?: boolean }) {
  useTick(5_000);
  if (!at) return null;
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-ink-3" title={new Date(at).toLocaleString()}>
      <span className={cx("size-1.5 rounded-full", fetching ? "bg-accent animate-pulse" : "bg-good")} aria-hidden />
      Updated {s < 5 ? "just now" : s < 60 ? `${s}s ago` : ago(at)}
    </span>
  );
}

function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => set((n) => n + 1), ms);
    return () => window.clearInterval(id);
  }, [ms]);
}

// --- menu ------------------------------------------------------------------------

export type MenuItem = { label: string; icon?: ReactNode; onClick: () => void; danger?: boolean; disabled?: boolean; hint?: string };

/**
 * Dropdown menu behind an icon button. Keyboard: Enter/Space/↓ open, ↑↓ Home End move, Escape closes.
 * `side="top"` opens it upwards, for a trigger near the bottom of the screen; `align="start"`
 * lines it up with the trigger's left edge instead of its right, for a trigger near the left edge.
 */
export function Menu({
  label,
  icon,
  items,
  side = "bottom",
  align = "end",
}: {
  label: string;
  icon: ReactNode;
  items: (MenuItem | null | false | undefined)[];
  side?: "top" | "bottom";
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const visible = items.filter(Boolean) as MenuItem[];

  const focusItem = useCallback((which: "first" | "last" | number) => {
    const nodes = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])];
    if (!nodes.length) return;
    const i = which === "first" ? 0 : which === "last" ? nodes.length - 1 : (which + nodes.length) % nodes.length;
    nodes[i].focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    requestAnimationFrame(() => focusItem("first"));
    return () => document.removeEventListener("mousedown", close);
  }, [open, focusItem]);

  const onListKey = (e: ReactKeyboardEvent) => {
    const nodes = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])];
    const i = nodes.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusItem(i + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusItem(i - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusItem("first");
    } else if (e.key === "End") {
      e.preventDefault();
      focusItem("last");
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className="relative" ref={ref}>
      <Tooltip content={label} hidden={open} align={align} side={side}>
        <Button
          ref={triggerRef}
          size="sm"
          variant="ghost"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          icon={icon}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && !open) {
              e.preventDefault();
              setOpen(true);
            }
          }}
        />
      </Tooltip>
      {open && (
        <div ref={listRef} id={menuId} role="menu" aria-label={label} onKeyDown={onListKey} className={cx("absolute z-30 min-w-48 card p-1 shadow-xl", align === "start" ? "left-0" : "right-0", side === "top" ? "bottom-full mb-1" : "mt-1")}>
          {visible.map((item, i) => (
            <button
              key={`${i}-${item.label}`}
              role="menuitem"
              type="button"
              disabled={item.disabled}
              tabIndex={-1}
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
                item.onClick();
              }}
              className={cx(
                "flex w-full items-start gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none hover:bg-surface-2 focus-visible:bg-surface-2 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent",
                item.danger ? "text-critical-ink" : "text-ink",
              )}
            >
              <span className="mt-px shrink-0">{item.icon}</span>
              <span className="min-w-0">
                <span className="block">{item.label}</span>
                {item.hint && <span className="block text-[11px] text-ink-3">{item.hint}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
