# apps/web

React 19, Vite, Tailwind v4, Base UI, TanStack Query + zustand, TanStack Router.

## State

- Server state is in the TanStack Query cache, kept fresh by SSE: `useBoardEvents` in
  `state/queries.ts` applies events with `state/boardReducer.ts`. See
  [docs/features/live-sync.md](../../docs/features/live-sync.md).
- Mutation hooks (`state/mutations.ts`) don't write results into the cache; the server's event does.
- **A control never just waits for the server.** A switch, a choice or a number shows its new value at once and isn't
  greyed out while it saves: `useAtOnce`. Something that starts, sends, merges, deletes or can be refused shows that it
  is busy at once: `busy` on its `Button`. Both, and the settings' and card moves' own way, are in
  [live-sync](../../docs/features/live-sync.md#mutations).
- A component that reads a few settings uses `useSettingsSelect(select)` (or `useOperationSettings(op)`) rather
  than `useSettings()`, so it doesn't re-render on every other setting.
- The same for the board: `useBoardSelect(select)`, `useBoardTask` or `useBoardProject` rather than `useBoard()` in anything
  that is on every card or lane, or always mounted.
- A hidden page keeps events for later ([live-sync](../../docs/features/live-sync.md#hidden-pages)). Tick with `useNow`,
  don't poll while `document.hidden`, and use `followWhileHidden` for what must go on.
- UI-only state is in zustand stores in `state/ui.ts`. Persisted keys go through `storageKey()`. When a
  persisted shape changes incompatibly, bump the store's `version` and add a `migrate` (see
  `state/boardView.logic.ts`).
- An editor that isn't in a dialog and keeps what was typed until it is saved calls `useHoldsDraft` (`lib/drafts.ts`), so that `app show` in a
  terminal doesn't replace the page under it. A store that keeps such work after its field is gone calls `holdDraftsOf`.
- All requests go through `api()` in `lib/api.ts`.

## Components

- `components/<area>/`, one folder per feature area (`board`, `task`, `settings`, …).
- `components/ui/*` are primitives ported from T3 Code (MIT, see `NOTICE`). Keep diffs from upstream
  small. [docs/reference/style.md](../../docs/reference/style.md) maps where the styles come from.
  `/__gallery` (dev only, `dev/StyleGallery.tsx`) shows every primitive.
- **Text earns its place.** A line beside a name or a control has to add something they don't already say, and the settings
  of a group all have a line or none do. Read [the rule](../../docs/reference/style.md#text-earns-its-place) before you
  add any text to the screen.
- What opens over the board (Settings, Stats, an editor) is a script of its own, loaded when first used. The build fails
  when the first download passes `FIRST_DOWNLOAD_KB` (`vite.config.ts`;
  [what loads when](../../docs/features/board-layout.md#what-loads-when)). `packages/contracts` says it has no
  `sideEffects`, so the build drops what the web doesn't use (the embedded skills): a module there does nothing but
  define things when it is imported.
- Endless animations change only `transform` and `opacity`, and stop when they can't be seen.
- Pure logic sits in `*.logic.ts` files next to the components, with a `*.logic.test.ts` beside it.
- Top bars use `.drag-region` and respect the `.wco` class for the desktop title bar
  ([docs/features/desktop.md](../../docs/features/desktop.md)).

## Conventions

- Import with the `~/` alias and no extension (`~/components/ui/button`).
- Tests cover logic only, in a node environment, with no DOM rendering.
