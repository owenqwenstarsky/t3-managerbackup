# Shared Boards frontend

The dashboard and T3 Code mount the same components with `BoardsProvider`.
The provider owns a TanStack Query cache; a host may supply its existing query
client when it also uses the Inbox query for its sidebar. Use a separate cache
for each client scope (account/dashboard/environment).

`BoardsClient` provides dashboard-relative requests and subscriptions. Reads,
versioned edits, plans, reviews, dependencies, models and thread actions all use
this transport. A failed version check throws an error with `status: 409` and
`data.item` containing the current card. Dashboard subscriptions use resumable
SSE; T3 subscriptions poll and publish snapshots. Unsubscribe must stop timers,
listeners and delivery of any request that finishes later.

`BoardsKit` provides host UI primitives, Markdown, feedback, relative dates and
navigation. Capability flags gate writes, board administration, Refine and Inbox.
The host remains responsible for authentication and server authorization.

Run `pnpm --filter @t3m/boards-ui typecheck`, `test` or `build` from the repo root.
`build` generates declarations for consumers with stricter compiler settings;
Vite consumes the React source directly. Add this package's `src` directory to
Tailwind's `@source` list and deduplicate React and TanStack Query in the host's
Vite resolver, so the host and package use the same contexts.
