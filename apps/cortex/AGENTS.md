# apps/cortex

Starts the server in the `cortex` role as a cloud host runs it: no project folders, terminals or agents of its own, and
sign-in as [set up](../../docs/features/cortex.md#setting-up-sign-in). How it works:
[docs/features/cortex.md](../../docs/features/cortex.md).

- This package picks the role and holds what only a cloud host needs: [the image](../../docs/features/cortex.md#the-image)
  and its entrypoint. What the role does lives in `apps/server`, so Cortex on a computer (`<id>-server --cortex`, the
  desktop app, `pnpm dev`) and in the cloud run the same code
  ([ADR 0025](../../docs/decisions/0025-cortex-cloud-server.md)).
- After changing the Dockerfile, `src/entrypoint.ts`, `src/trials.ts`, `src/answering.ts`, `src/answer.ts`, `src/hosting.ts`,
  the server's `updates/` or how it takes its port (`portComesFree` in its `server.ts`), build the image and run
  `.github/scripts/cortex-image-test.sh <image>`, or only `cortex-image-update-test.sh` for its updates. `pnpm check`
  doesn't: it has no Docker, and the full run on main only does after the merge.
- The entry point starts releases older and newer than itself. Raise `IMAGE_LEVEL` (`apps/server/src/updates/imageLevel.ts`) in the
  change that makes the server need something new of the image
  ([ADR 0060](../../docs/decisions/0060-the-image-starts-a-release-from-its-volume.md)).
- Its code imports only the server's package exports (`@repo/server/run`, `/bucket`, `/on-disk`, `/server-move-switch`,
  `/sign-in`, `/peers`, `/image-level` and `/image-update`); `scripts/bundle.ts` shares the server's bundler.
- `pnpm --filter @repo/cortex start` uses the data dir `~/.<name>-cortex` and port 4319. **Don't start it by itself from a
  worktree:** with `brandEnv("SIGN_IN")=local` it starts this computer's runner in `~/.<name>-runner`, the user's real one,
  running this branch's migrations on it
  ([this computer's runner](../../docs/features/cortex.md#this-computers-runner)). Use `pnpm sandbox`, which runs this
  checkout's Cortex with a throwaway data dir, free ports, `local` sign-in and this computer's runner in folders of its own
  (`--stand-in` for the stand-in sign-in and no runner). Started by itself, it needs the
  [sign-in variables](../../docs/features/cortex.md#setting-up-sign-in) unless `SIGN_IN` names another way.
