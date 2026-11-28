# 0021 A project's checks on a machine are typed, accepted one by one, and judged by the board

Status: Accepted

## Context

What a project needs on a machine depends on its stack: engine had no pnpm, and the agent on #198 fell back to
`npx -y pnpm@11.10.0`. There are too many stacks to detect with rules, so an agent reads the repository and proposes
the checks (#228). That agent reads files anyone with commit access wrote, and what it proposes then runs on every
machine the project is set up on, unattended, every ten minutes. A check written as a shell line would let a
poisoned `AGENTS.md` run anything there.

## Decision

- **A check is typed, never a command line:** `{label, program, args, expect: {exitCode, stdoutMatches, minVersion},
  fix}`. `program` is a bare name found on a login shell's PATH (no folder), and each argument is plain text (letters,
  digits and `. _ : = @ + , -`, no `/`), so no shell or cmd.exe syntax and no path can get in. It runs without a shell;
  a Windows `.cmd` shim goes through cmd.exe with those arguments, which can't hold anything cmd reads as syntax.
- **A check only asks a tool for its version or a package manager for one setting** (`checkRefusal`, an allowlist by
  program and arguments): `<program> --version` (or `-version`), `<program> version` only for programs whose
  subcommand just reports (`go`, `docker`, `deno`, `helm`, `kubectl`, `terraform`, `dotnet`, `npm`), and
  `<npm|pnpm|yarn|bun> config get <name>`. Never no arguments (`make`, `yarn` would build or install) or `-v` (`pytest
  -v` runs the tests). The board refuses any other check, from the agent and from the user alike, and the machine
  refuses it again before it runs.
- **A fix is text to copy.** The board never runs it. A fix the board can run unaided is #238's to add, by id.
- **The agent's checks are drafts** until the user accepts each one, seeing the exact program, arguments and fix. A
  draft never runs. Regenerating replaces the drafts and keeps every accepted check.
- **Only the user writes the checklist**, through its own REST route. No MCP tool writes it, and it isn't part of a
  project's ordinary update.
- **The machine reports, the board judges.** `project.checks` sends back what each run showed (found, exit code, the
  start of stdout); the board judges it against the checklist as it is now, so an edited expectation reads at once and
  an edited program reads as not checked until it runs again.
- **Nothing a check runs may install.** Corepack's download, prompt and auto-pin are off, and update notifiers too.
  Each check has 15 seconds; a run has at most 20 checks, one after another.
- **The checklist is stored with the project** (`projects.checklist_json`), so it is in backups. The results are kept
  in memory on the board, like each machine's checkouts.

## Consequences

- A check can't ask for anything beyond a version or a setting, such as "Playwright's browsers are installed"
  (`pnpm exec playwright --version` runs code from `node_modules`) or "the build works". The tools a project needs on
  the PATH, at the versions it needs, is what the checklist covers.
- An allowlist rather than a list of what runs code: such a list missed `node build`, `node --run build`,
  `python3 -mpip install` and `pnpm env use` in review, and arguments alone missed `make`, `make version` and
  `pytest -v`, since what an argument does depends on the program.
- A program that loads files from the folder it runs in on `--version` (a test runner reading its config) is still
  asked in the checkout, which version managers need (corepack reads `packageManager` there). The user sees the exact
  command before accepting it.
- `minVersion` covers the common case (Node 24, pnpm 11) without the agent writing a regular expression.
- A runner from before #228 doesn't know `project.checks`; the board shows its refusal ("update it") on the project's
  row for that machine.
