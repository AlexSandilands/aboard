# Recurring tasks

A recurring rule makes a task from a [template](templates.md) on a schedule: a weekly dependency bump, a
`pnpm audit`, a docs check, a release checklist. It is part of Sail, but no agent is involved: the
board creates the task, and you or an agent do the work.

## Setting one up

Open **Settings → Sail** and pick **Recurring tasks**: every project's rules are listed there, each project with
its own **New rule**. Pick a project in the menu above the rules to see only its rules, with the examples below
them. There is no switch for Recurring tasks as a whole:
a rule that is on runs.

1. **New rule**, or **Add** one of the examples (dependency bumps, security audit, docs drift check, stale
   branch and worktree cleanup, flaky test sweep, release prep, renewing the T3 token). An example adds a
   template for the project, which you can edit under Settings → Tasks → New tasks.
2. In the editor, give it a name and pick the template. The template needs a title pattern, which names each
   task (`Bump dependencies {{date}}`).
3. Choose when: on chosen **weekdays**, or **every N days** counted from a start date, at a time of day. Times
   are local, or in the board's [time zone](hosting.md#its-time-zone) when it is in the cloud.
4. **Flag for Sail** gives the new tasks the Sail flag, so Start planned tasks may pick them up.

Each rule shows when it is next due and what became of the last task it made. The switch on a rule pauses it. Pause Sail stops every rule too, until it is lifted.

## What it does

- When a slot comes, it creates a task from the template, with a note "Created by Sail from recurring
  rule …". A template with a plan gives a **Planned** task; one without gives a **Backlog** task.
- If the task it made last time is still open (not Done, closed or archived), the slot is **skipped** and
  logged, so a chore nobody has done doesn't pile up.
- If the board was off when a slot came, it makes **one** task when it is back, not one per missed slot.
- A new rule, a rule switched back on, a rule whose schedule you change, and every rule when you lift Pause Sail,
  start from now: they don't catch up on slots that
  passed before. Only the board being off does.
- A task made late has the date it was made in its title, not the date of the slot.
- In **Preview** (its own, or Preview everything), it only records what it would create.

Rules are part of the board's [backup](../features/backup.md). Agents can't see or change them.

Recurring tasks used to need a second switch, per project, before any rule ran. When you upgraded, the rules in projects
where it was off were switched off (they show as **Paused**), so nothing starts that wasn't running before; switch a
rule on to bring it back.
