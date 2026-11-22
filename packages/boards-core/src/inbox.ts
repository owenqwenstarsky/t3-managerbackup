/** Sorts the signed-in person's open cards into the inbox's groups (/api/me/inbox, in index.ts). */

/** One open card of the person's, as the inbox query reads it. */
export interface InboxRow {
  id: string;
  ref: string;
  title: string;
  status: string;
  category: string;
  plan_state: string;
  updated_at: number;
  verdict: string | null;
  review_state: string | null;
  blocked: number;
}

export interface InboxCard {
  id: string;
  ref: string;
  title: string;
  status: string;
  why: string;
  updatedAt: string;
}

const item = (r: InboxRow, why: string): InboxCard => ({ id: r.id, ref: r.ref, title: r.title, status: r.status, why, updatedAt: new Date(Number(r.updated_at)).toISOString() });

const needsPerson = (r: InboxRow) => r.verdict === "needs-human" || (r.review_state === "stopped" && r.verdict === "changes-requested");

const state = (r: InboxRow) =>
  r.blocked ? `Blocked by ${r.blocked} card${r.blocked === 1 ? "" : "s"}` : r.category === "review" ? "In review" : r.category === "in_progress" ? "In progress" : "To do";

/**
 * Each card appears once, in the first group that applies: a plan to approve,
 * then a review that stopped for a person, then the rest of the person's cards.
 */
export function groupInbox(rows: InboxRow[]): { planReady: InboxCard[]; needsHuman: InboxCard[]; mine: InboxCard[] } {
  const planReady = rows.filter((r) => r.plan_state === "ready");
  const needsHuman = rows.filter((r) => r.plan_state !== "ready" && needsPerson(r));
  const waiting = new Set([...planReady, ...needsHuman].map((r) => r.id));
  return {
    planReady: planReady.map((r) => item(r, "Plan ready to approve")),
    needsHuman: needsHuman.map((r) => item(r, "The review bot asked for a person")),
    mine: rows.filter((r) => !waiting.has(r.id)).map((r) => item(r, state(r))),
  };
}

export interface Inbox extends ReturnType<typeof groupInbox> {
  mentions: { id: string; ref: string; title: string; excerpt: string; at: string }[];
}

export function inboxActionCount(inbox: Inbox | undefined): number {
  return inbox ? inbox.planReady.length + inbox.needsHuman.length : 0;
}
