/**
 * Copies text to the clipboard. The async Clipboard API only exists in secure
 * contexts (HTTPS or localhost), and the dashboard is often opened over plain
 * HTTP on a tailnet or LAN address, so fall back to a hidden textarea and
 * execCommand("copy"), which still works there.
 */
export async function copyText(text: string, env: { nav?: Navigator; doc?: Document; secure?: boolean } = {}): Promise<boolean> {
  const nav = env.nav ?? (typeof navigator !== "undefined" ? navigator : undefined);
  const doc = env.doc ?? (typeof document !== "undefined" ? document : undefined);
  const secure = env.secure ?? (typeof window !== "undefined" ? window.isSecureContext : false);
  if (secure && nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or document not focused: try the fallback.
    }
  }
  return legacyCopy(text, doc);
}

function legacyCopy(text: string, doc: Document | undefined): boolean {
  if (!doc?.body) return false;
  const active = doc.activeElement as HTMLElement | null;
  const ta = doc.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  // Inside a modal the textarea must live in the dialog, or focus traps steal it.
  const host = active?.closest?.('[role="dialog"]') ?? doc.body;
  host.appendChild(ta);
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
    active?.focus?.({ preventScroll: true });
  }
}
