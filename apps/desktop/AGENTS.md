# apps/desktop

The Electron shell. How it works: [docs/features/desktop.md](../../docs/features/desktop.md).

- The main process (`src/main.ts`) only manages the window, tray and server lifecycle. Board features
  belong in the server or the web app, never here.
- It attaches to a server already answering `/api/health` with our id, otherwise it runs the esbuild
  server bundle (`apps/server/dist/server.mjs`, `pnpm --filter @repo/server bundle`) in a
  `utilityProcess`: this computer's Cortex with its runner inside, or the runner alone when Cortex is elsewhere
  (`managedServer` in `src/localServer.logic.ts`). That process talks back over `process.parentPort` (`ready` and
  `server-moved` from it, `shutdown` to it) in `apps/server/src/run.ts`; keep both sides in step.
- The window is frameless with native controls painted over the page (T3 Code's `titleBarOverlay`), on a Mac at its start. The
  web app reads `navigator.windowControlsOverlay` (`.wco` class) and reports its theme through the
  preload's `window.desktopBridge` (`DesktopBridge` in contracts).
- The preload is sandboxed and bundled to CJS. Anything it exposes must be typed in
  `packages/contracts/src/desktop.ts`, and the main process checks the sender before acting on IPC.
- Other programs reach the app only through the command line's socket (`controlSocket.ts`,
  [ADR 0062](../../docs/decisions/0062-the-desktop-app-takes-commands-on-a-socket-of-the-user.md)). Anything that reads the board, signs in or
  starts a server doesn't belong in `appCommands.ts`, and an update is only ever asked for.
- Packaging config is code (`scripts/package.ts`) so names derive from `BRAND`. `pnpm desktop:package`
  (from the root) builds the current OS's packages in `apps/desktop/release/`: the Windows installer, the
  Linux AppImage, .deb, .rpm and tarball, or the Mac's .dmg and .zip. Releases build them in CI ([releases](../../docs/features/releases.md)).
- It runs on Windows, macOS (Apple silicon) and Linux. Anything OS-specific needs all three paths, like `loginItem.ts`.
- Scripts in `scripts/` run on plain `node` (type stripping): erasable TypeScript only.
- Pure logic goes in `src/shell.logic.ts` (or a `*.logic.ts` beside it), with tests beside it. Changes under
  `apps/desktop` need a restart of `pnpm desktop`. Its dev script waits on the fixed ports :4319 (this computer's
  Cortex) and :5317 (Vite), so it is for the main checkout only. From a worktree try shell changes with
  `pnpm sandbox --desktop` (stop it with `pnpm sandbox stop`).
- The sandbox shell is told apart by `brandEnv("DESKTOP_SANDBOX")`, set by `desktopSandboxEnv` in contracts, which also
  sets the sandbox's `CORTEX_PORT`, `RUNNER_HOME`, `RUNNER_PORT`, `WEB_PORT` and `DEV_URL` and drops the user's
  `TOKEN`, `HOME` and `CORTEX_HOME`. `main.ts` refuses to start when `readDesktopSandbox` finds a real data dir or a real
  port (4317, 4318, 4319, 5317), or `sandboxPlaceProblem` (`localServer.logic.ts`) finds the Cortex or its runner left
  to the user's defaults, and keeps its profile and lock inside the sandbox's home. Keep any new per-user state
  (paths, ports, tokens) behind those checks.
