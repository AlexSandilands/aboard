# Recurring tasks

A recurring rule makes a task on a schedule: a weekly dependency bump, a
`pnpm audit`, a docs check, a release checklist. It is part of Sail, but no agent is involved: the
board creates the task, and you or an agent do the work.

## Setting one up

Open **Settings → Automations** and pick **Recurring tasks**: every project's rules are listed there, each project with
its own **New rule**. Pick a project in the menu above the rules to see only its rules, with the examples below
them. There is no switch for Recurring tasks as a whole:
a rule that is on runs.

1. **New rule**, or **Add** one of the examples (dependency bumps, security audit, docs drift check, stale
   branch and worktree cleanup, flaky test sweep, release prep, renewing the T3 token). Each example comes
   with its own text, which you can change.
2. In the editor, give it a name, then the **title**, **details** and **labels** of the task it makes. `{{date}}` and
   `{{project}}` in the title and details are filled in each time (`Bump dependencies {{date}}`).
3. Choose when: on chosen **weekdays**, or **every N days** counted from a start date, at a time of day. Times
   are in the board's [time zone](hosting.md#its-time-zone).
4. **Flag for Sail** puts the new tasks in **Planned** with the Sail flag, so Start planned tasks may pick them up. Their
   plan is one step, "Do what the details say". With it off, they go to **Backlog**.

Each rule shows when it is next due and what became of the last task it made. The switch on a rule pauses it. Pause Sail stops every rule too, until it is lifted.

## What it does

- When a slot comes, it creates the task, with a note "Created by Sail from recurring
  rule …".
- If the task it made last time is still open (not Done, closed or archived), the slot is **skipped** and
  logged, so a chore nobody has done doesn't pile up.
- If the board was off when a slot came, it makes **one** task when it is back, not one per missed slot.
- A new rule, a rule switched back on, a rule whose schedule you change, and every rule when you lift Pause Sail,
  start from now: they don't catch up on slots that
  passed before. Only the board being off does.
- A task made late has the date it was made in its title, not the date of the slot.

Rules are part of the board's [backup](../features/backup.md). Agents can't see or change them.

Recurring tasks used to need a second switch, per project, before any rule ran. When you upgraded, the rules in projects
where it was off were switched off (they show as **Paused**), so nothing starts that wasn't running before; switch a
rule on to bring it back.

Rules used to make their tasks from a template. When you upgraded, each rule got its template's title, description and
labels as its own, with the template's plan added to the details as a list. The template's suggested model isn't kept:
give the rule a label that picks a [custom model](settings.md#models) if its tasks need one. A rule whose template was gone is switched
off, titled with the rule's name.
