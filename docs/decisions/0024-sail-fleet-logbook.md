# 0024 Autopilot is Sail, Machines is Fleet, and the activity log is the Logbook

Status: Accepted. Since #401 there is no pairing and no machine token, so `GET /machine/descriptor` and
`POST /machine/update` are the old paths left, and no machine writes a change log to read in an older format

## Context

Three features had generic names. "Autopilot" is what several coding tools call their own unattended mode, "Machines"
named both the feature and each computer in it, and "activity" meant a task's log, the panel section that shows it and
any sign of life. The names are in the UI, the code, the database, the API the board and its machines speak, the MCP
tools, the backups and the skills installed on users' machines, so a rename that stops half way leaves two names for
one thing.

## Decision

**Autopilot is called Sail, the Machines feature is called Fleet, and the activity log is called the Logbook,
everywhere:** on screen, in code, tables, routes, tools and docs.

How the names are used:

- **Sail is a name, not a verb.** "Sail starts it", "Sail: on". Controls say **Enable Sail** and **Pause Sail**, never
  "Set sail".
- **Fleet is the feature and the collection.** One computer in it is **a machine**, in text ("a machine in your Fleet")
  and in code (`Machine`, `machine_id`). "Machines" stays where it plainly means several computers.
- **The Logbook is the log.** "Activity" stays for signs of life: `lastActivityAt`, "no activity for 24 hours".
- Records of the past keep their words: shipped migrations, earlier ADRs (their file names too), recorded fixtures.

What happens to the old names:

- **No aliases and no redirects.** Old REST paths, MCP tools and arguments, settings links and `?autopilot=` filters stop
  working. A second name for each would have to be kept, tested and explained for as long as anyone might use it.
- **Stored data is renamed once**, by migration 069 and its code half, in one transaction each. Browser preferences
  (panel layout, the lane countdown, the stats charts) are renamed when they are next read.
- **What can't be rewritten is still read**, through `packages/contracts/src/legacyNames.ts`: backups made before the
  rename, change log entries a machine wrote before it was updated (format 3 has an upgrader from format 2), and what
  Autopilot posted on GitHub (its review markers, `/autopilot stop`), its branches and its sessions' names. Nothing is
  written under an old name.
- **The machine protocol goes to version 2**, since its routes move from `/machine/*` to `/fleet/*`. Three routes keep
  their old paths: `GET /machine/descriptor`, `POST /machine/pair` and `POST /machine/update`. They are what two
  different versions say to each other before they agree on anything, so without them a board couldn't tell that a
  machine needs an update, or ask for it. `machine-tokens.json` keeps its file name.

## Consequences

- A board and its machines must both be on the new version to work together. Until a machine is updated the board shows
  that it needs an update, and can ask for it.
- A reverse proxy in front of a runner has to forward `/fleet/` as well as `/machine/`.
- Installed skills and `AGENTS.md` snippets from before the rename name tools that no longer exist. The board updates
  the skills it installed; copies and pasted snippets are the user's to update.
- A new feature is named by these rules, and code that reads an old name belongs in `legacyNames.ts`, so that there is
  one place to look when support for one is dropped.

## Alternatives considered

- **Rename only what users see.** Cheaper, but then every bug report, log line and tool name needs translating, and
  agents read the code's names.
- **Keep the old tools and paths as aliases for a release.** Agents would go on using whichever their installed skill
  names, so the aliases would have to outlive the last old copy.
- **Move the three handshake routes too, and answer on both paths.** That is the same routes with a second name, and
  an older board would still only know the first.
