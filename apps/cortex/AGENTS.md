# apps/cortex

Starts the server in the `cortex` role: a board in the cloud, with no project folders, terminals or agents of its own.
How it works: [docs/features/cortex.md](../../docs/features/cortex.md).

- This package only picks the role. What the role does lives in `apps/server`, so a board on a computer and one in the
  cloud run the same code ([ADR 0025](../../docs/decisions/0025-cortex-cloud-server.md)). It may come to hold what only a
  cloud host needs, such as its image.
- It imports `@repo/server/run` and nothing else of the server.
- `pnpm --filter @repo/cortex start` uses the data dir `~/.<name>-cortex` and port 4319. To try it, use
  `pnpm sandbox --cortex`, which gives it a throwaway data dir, a free port and a stand-in for signing in. Started by
  itself it needs the [sign-in variables](../../docs/features/cortex.md#setting-up-sign-in).
