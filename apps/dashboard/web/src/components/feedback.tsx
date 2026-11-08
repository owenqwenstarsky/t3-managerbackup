import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Modal, cx } from "./ui";

// --- toasts -----------------------------------------------------------------------

type ToastTone = "success" | "error" | "info" | "warning";
interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  body?: ReactNode;
}
export interface ToastApi {
  show: (t: Omit<ToastItem, "id">) => void;
  success: (title: string, body?: ReactNode) => void;
  error: (title: string, body?: ReactNode) => void;
  info: (title: string, body?: ReactNode) => void;
  warning: (title: string, body?: ReactNode) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

/** Message from anything a mutation or fetch might throw. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  return "Something went wrong.";
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToast needs a ToastProvider");
  return ctx;
}

const TOAST_ICON: Record<ToastTone, ReactNode> = {
  success: <CheckCircle2 className="size-4 shrink-0" style={{ color: "var(--good)" }} />,
  error: <XCircle className="size-4 shrink-0" style={{ color: "var(--critical)" }} />,
  warning: <AlertTriangle className="size-4 shrink-0" style={{ color: "var(--warning)" }} />,
  info: <Info className="size-4 shrink-0" style={{ color: "var(--accent)" }} />,
};

function Toast({ item, onDismiss }: { item: ToastItem; onDismiss: (id: number) => void }) {
  const [hover, setHover] = useState(false);
  const onClose = useCallback(() => onDismiss(item.id), [onDismiss, item.id]);
  // Errors stay until dismissed; everything else fades after a few seconds (paused on hover).
  useEffect(() => {
    if (item.tone === "error" || hover) return;
    const id = window.setTimeout(onClose, item.tone === "warning" ? 7000 : 4000);
    return () => window.clearTimeout(id);
  }, [item.tone, hover, onClose]);
  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      className="pointer-events-auto flex w-full items-start gap-2.5 rounded-xl border border-line bg-surface p-3 text-sm shadow-xl animate-[toast-in_160ms_ease-out]"
    >
      <span className="mt-0.5">{TOAST_ICON[item.tone]}</span>
      <div className="min-w-0 flex-1">
        <div className="font-medium text-ink">{item.title}</div>
        {item.body && <div className="mt-0.5 text-[13px] leading-relaxed text-ink-2 break-words">{item.body}</div>}
      </div>
      <button onClick={onClose} className="rounded-md p-0.5 text-ink-3 hover:bg-surface-2 hover:text-ink" aria-label="Dismiss notification">
        <X className="size-4" />
      </button>
    </div>
  );
}

// --- confirm ------------------------------------------------------------------------

export interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}
type ConfirmFn = (opts: ConfirmOptions) => Promise<boolean>;
const ConfirmContext = createContext<ConfirmFn | null>(null);

/** `if (await confirm({...})) doIt()` */
export function useConfirm(): ConfirmFn {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error("useConfirm needs a FeedbackProvider");
  return ctx;
}

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const remove = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const toast = useMemo<ToastApi>(() => {
    const show = (t: Omit<ToastItem, "id">) => {
      const id = nextId.current++;
      // Same message twice in a row: replace rather than stack.
      setToasts((list) => [...list.filter((x) => !(x.title === t.title && x.tone === t.tone)), { ...t, id }].slice(-5));
    };
    return {
      show,
      success: (title, body) => show({ tone: "success", title, body }),
      error: (title, body) => show({ tone: "error", title, body }),
      info: (title, body) => show({ tone: "info", title, body }),
      warning: (title, body) => show({ tone: "warning", title, body }),
    };
  }, []);

  const [pending, setPending] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);
  const confirm = useCallback<ConfirmFn>(
    (opts) =>
      new Promise<boolean>((resolve) => {
        setPending((prev) => {
          prev?.resolve(false);
          return { ...opts, resolve };
        });
      }),
    [],
  );
  const settle = (v: boolean) => {
    pending?.resolve(v);
    setPending(null);
  };

  return (
    <ToastContext.Provider value={toast}>
      <ConfirmContext.Provider value={confirm}>
        {children}
        {pending && (
          <Modal
            open
            onClose={() => settle(false)}
            title={pending.title}
            footer={
              <>
                <Button variant="ghost" onClick={() => settle(false)}>
                  {pending.cancelLabel ?? "Cancel"}
                </Button>
                <Button variant={pending.danger ? "danger" : "primary"} data-autofocus onClick={() => settle(true)}>
                  {pending.confirmLabel ?? "Continue"}
                </Button>
              </>
            }
          >
            {pending.body && <div className="text-sm text-ink-2 leading-relaxed space-y-2">{pending.body}</div>}
          </Modal>
        )}
        <div
          aria-live="polite"
          className={cx(
            "pointer-events-none fixed z-[60] flex flex-col gap-2",
            "inset-x-4 bottom-4 sm:inset-x-auto sm:right-5 sm:bottom-5 sm:w-96",
          )}
        >
          {toasts.map((t) => (
            <Toast key={t.id} item={t} onDismiss={remove} />
          ))}
        </div>
      </ConfirmContext.Provider>
    </ToastContext.Provider>
  );
}
