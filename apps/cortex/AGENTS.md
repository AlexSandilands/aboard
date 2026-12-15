# apps/cortex

Starts the server in the `cortex` role: a board in the cloud, with no project folders, terminals or agents of its own.
How it works: [docs/features/cortex.md](../../docs/features/cortex.md).

- This package picks the role and holds what only a cloud host needs: [the image](../../docs/features/cortex.md#the-image)
  and its entrypoint. What the role does lives in `apps/server`, so a board on a computer and one in the cloud run the same
  code ([ADR 0025](../../docs/decisions/0025-cortex-cloud-server.md)).
- After changing the Dockerfile, `src/entrypoint.ts` or `src/hosting.ts`, build the image and run
  `.github/scripts/cortex-image-test.sh <image>`. `pnpm check` doesn't: it has no Docker.
- Its code imports `@repo/server/run` and `@repo/server/bucket` (the bucket's variables) and nothing else of the server; `scripts/bundle.ts` shares the server's bundler.
- `pnpm --filter @repo/cortex start` uses the data dir `~/.<name>-cortex` and port 4319. **Don't start it by itself from a
  worktree:** with `brandEnv("SIGN_IN")=local` it starts this computer's runner in `~/.<name>-runner`, the user's real one,
  running this branch's migrations on it
  ([this computer's runner](../../docs/features/cortex.md#this-computers-runner)). Use `pnpm sandbox --cortex`, which
  gives it a throwaway data dir, a free port, `local` sign-in and this computer's runner in folders of its own
  (`--stand-in` for the stand-in sign-in and no runner). Started by itself, it needs the
  [sign-in variables](../../docs/features/cortex.md#setting-up-sign-in) unless `SIGN_IN` names another way.
