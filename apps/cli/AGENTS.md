# apps/cli

The command line, `<name>` ([docs/features/cli.md](../../docs/features/cli.md),
[ADR 0061](../../docs/decisions/0061-one-list-of-commands-and-a-yes-on-the-board.md)). It reads what is typed, finds the
server, sends the command and prints what comes back. It decides nothing: who may do what is Cortex's to say.

- **A command is an entry in the shared list**, `packages/contracts/src/commands/`, and an action on the server,
  `apps/server/src/commands/actions/`. Arguments, flags, help and completion here are all made from the entry, so a new
  command that Cortex runs needs nothing in this package.
- **What of the folder is sent** is what a flag names (a text file, an image) and, where nothing says which project, the address of its
  git remote, with any login taken out (`Cli.gitOrigin`). A board file goes ahead of its command, in parts (`boardFile.ts`). A file a command gives is saved here and never over another.
- Only a command about this computer (`runs: "cli"`) has code here, in `onThisComputer.ts`. Those for the desktop app
  are asked of the app itself (`desktopApp.ts`, [ADR 0062](../../docs/decisions/0062-the-desktop-app-takes-commands-on-a-socket-of-the-user.md));
  what it does with them is in `apps/desktop/src/appCommands.ts`.
- What is asked for goes to the standard output, everything said about it to the standard error. `EXIT` in `cli.ts` never
  changes a number's meaning: scripts and agents go by them.
- Everything it touches of the computer comes in through `Cli` (`cli.ts`; `main.ts` has the real ones), so tests read,
  open and start nothing of the developer's. Use `testCli()`; `run.test.ts` runs it against a whole Cortex.
- From the server's package it uses only the exports `/private-file` and `/image-file`. Mind what they import: the bundle is
  read at every start, which takes about 0.1 s.
- It is bundled with the server, by `pnpm --filter @repo/server bundle` (`dist/cli.mjs`).
- Try it on a sandbox, never on the user's Cortex or profiles: set `brandEnv("CLI_HOME")` to a temp folder and
  `brandEnv("SERVER")` to the sandbox's address. For the `app` commands set `brandEnv("APP_HOME")` to `<sandbox home>/app`, or they
  change the look of the app the user has open.
