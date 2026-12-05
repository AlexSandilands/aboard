# Plans

A task's plan is an ordered list of phases, each an ordered list of steps with a status and notes. Plans
are how anyone returning to a task, person or agent, sees where it's up to: the panel's timeline marks the
current step, and agents get the same plan as text from `get_task`.

## How it works

### Model

- **Phase:** `id`, `title`, `position`, steps.
- **Step:** `id`, `title`, Markdown `notes`, `status`, `position`, `startedAt`, `completedAt`.
- **Plan context:** a Markdown field on the task (`plan_context`) for the approach and decisions, shown
  above the plan.

| Step status   | Text mark | Meaning                         |
| ------------- | --------- | ------------------------------- |
| `todo`        | `[ ]`     | Not started                     |
| `in_progress` | `[~]`     | Being worked on                 |
| `done`        | `[x]`     | Finished                        |
| `blocked`     | `[!]`     | Stuck; the task needs attention |
| `skipped`     | `[-]`     | Not needed; counts as complete  |

Timestamps follow the status: moving to `in_progress` sets `startedAt` (kept if already set), back to
`todo` clears it, and `done` or `skipped` set `completedAt` (other statuses clear it).

### Derived values

Computed from the steps, never stored (`packages/contracts/src/derive.ts`):

- **Progress:** done plus skipped, over all steps.
- **Current step:** the first `in_progress` step; else the first `blocked`; else the first `todo` after
  the last done or skipped step; else the first `todo`; else none. Its label is `phase.step`, 1-based
  (`2.3`).

### Writing a plan

- `set_plan` (MCP), `PUT /api/tasks/:id/plan`, or the panel's plan editor **replaces** the plan.
  - Phases and steps that carry an existing `id` are kept, with their status and notes unless the input
    sets them. A kept step may move to another phase.
  - Anything without a matching id is new; anything omitted is deleted.
  - Positions are regenerated in input order. `context` updates the plan context only when given.
  - `suggestedModel` sets the task's suggested model tier when given, and clears it when `null`
    ([agent-handoff.md](agent-handoff.md#suggested-model)).
- **The guard on `set_plan`.** Agents used it to update a few steps and wiped the rest of the plan, so the
  MCP tool refuses with `CONFLICT` in two cases: the call would delete a step that isn't `todo` or has
  notes, or it keeps some existing steps but drops a whole phase (a partial update, not a rewrite, even
  when the dropped steps are untouched todos). The error lists those steps and points to `update_plan`;
  `allowDeletes: true` overrides it. A first plan, and a rewrite that keeps no existing steps (a markdown
  plan carries no ids) of a plan with no progress, go through; a markdown plan replacing a started plan
  trips the guard. The guard is the service's `protectStarted` option; REST, the panel editor and
  `create_task` don't pass it, because there someone is deliberately writing the whole plan.
- **What was deleted.** A `set_plan` result that deleted steps says so (`Deleted 2 step(s): 1.1 a, 1.2 b.`),
  and the `plan_set` activity entry records the deleted `label title` strings, so a plan wiped by mistake
  can be rebuilt from the log.
- Smaller edits:
  - `update_plan` changes many steps and phases in one call without deleting anything:
    `steps: [{step, status?, title?, notes?, appendNotes?, move?: {phase?, before?, after?}}]` and
    `phases: [{phase, title}]`. It is all-or-nothing, and labels, phase numbers and ids are resolved
    against the plan as it was before the call, so a move in the batch doesn't renumber later labels.
    `move` takes a phase (the step goes to its end), `before`/`after` another step (the step goes to that
    step's phase), or a phase with one of them. Each change is logged as the single edits are.
    It is for changes that really are several at once (notes, moves, renames), not for catching up on
    statuses: agents are told to `update_step` each step as they start (`in_progress`) and finish (`done`) it,
    and an `update_plan` that moves two or more never-started steps straight to done gets corrective feedback
    (see **Plan progress** in [mcp.md](mcp.md#results)).
  - `add_steps` (to a phase by number or id, the last phase by default, or a new phase) and `update_step`
    (status, title, notes, `appendNotes`) for one change.
  - REST: steps can be added, edited, moved and deleted; phases can be added, renamed and deleted.
- Steps are referenced by id or by their `2.3` label.

### The gate on the plan side

A plan given whole (`set_plan`, `create_task`, REST) must have at least one step and every phase must have
one, whatever the task's status: otherwise `VALIDATION` ("The plan needs at least one step", "Phase 2
'Tests' has no steps"). The rule lives in the plans service, so Markdown plans get it too (they drop empty
phases first). This also means `set_plan` can't clear a plan; delete its phases instead.

Outside Backlog a plan can't become empty: deleting a phase or a step throws
`PLAN_REQUIRED` if it'd leave a task outside Backlog with no steps. See
[task-lifecycle.md](task-lifecycle.md) and [ADR 0004](../decisions/0004-plan-gate.md).

### Markdown plans

`parsePlanMarkdown` (`packages/contracts/src/planMarkdown.ts`) turns Markdown into a plan. `set_plan`,
`create_task` and the panel's **Paste plan** accept it, so an agent can hand over the plan it already
wrote.

- **Phases** are headings. The shallowest heading level is the phase level, unless there's a single
  heading at that level with deeper ones under it: then it's a document title and the next level down
  holds the phases.
- **Steps** are list items (`-`, `*`, `+`, `1.`, `1)`), with an optional checkbox: `[ ]`, `[x]`, `[~]`,
  `[!]`, `[-]`.
- **Notes:** deeper-indented lines and anything else after a step, up to the next step or phase, become
  its notes.
- **Context:** text before the first phase or step becomes the plan context.
- Steps before any heading go into a phase called "Plan". Fenced code blocks are never parsed. Phases
  with no steps are dropped, and a plan with no steps at all is rejected.

### Screen captures

A UI change can pass lint, types and tests and still look wrong (a menu away from its button, text running out of
a popover), and only a screenshot shows it. So plans for UI work carry a **Screen capture** step, and the capture
is attached to the task:

- **Planning** adds the step: the planning skill (`BUILTIN_PLAN_SKILL_BODY`, which `planTasksPrompt` embeds) tells
  the agent to put it before any review or PR step for a task that changes what the user sees (components,
  styles, layout, or the `ui` label), with the states to capture in its notes. The agent judges what is UI work;
  the board only has the label to go on. `set_plan` and `update_plan` results hint when a `ui` task's plan has no
  such step.
- **Implementing** does it: the work prompt (`taskHandoffPrompt`, also what Autopilot and subagents are sent) and
  the board skill say the step is required. The agent opens the surface in a real browser in each state the change
  introduced, saves JPEG or WebP screenshots, looks at every one, fixes what is wrong and captures again, then
  calls `update_step(step, status: "done", images: [...])`. The images show as thumbnails under the step.
- **Checking:** moving a `ui` task to Review with no capture attached to a step warns but moves; the reviewer (agent or the
  board reviewer) opens the images and records a finding when they are missing, miss a state or show a bug
  ([local-review.md](local-review.md#the-board-reviewer)).

Nothing here is a hard gate: a manual task, an epic and a task without the `ui` label are left alone, and the
step can be skipped like any other.

### Steps only the user can do

An unattended Autopilot run stops at a step only the user can do (opening a desktop app window, installing or
signing in to a tool, trying something by hand). The planning skill therefore tells the agent to settle such a step
while planning if it can, and otherwise to put it last, after the PR step, as a check for the user. A step left
open at Review only produces a hint (`progressHints`), so it doesn't block the run. A Screen capture step isn't one:
the agent takes it in a browser, and it keeps its place before any review or PR step.

### As text for agents

`formatPlanText` renders the plan for MCP results, with ids so agents can update steps:

```
Phase 1: Structure
  1.1 [x] Add the migration  (id: …)
  1.2 [~] Write the service  (id: …)   <- current
```

## Decisions

- **Structured phases and steps, not a Markdown blob.** Statuses per step are what make the current step,
  progress and attention possible. Markdown is accepted as input and converted.
- **Derived, not stored.** The current step and progress are computed from step statuses, so they can't
  disagree with the plan.
- **Replace keeps ids.** `set_plan` is a full replace so agents can rewrite a plan in one call, but
  matching by id keeps the status and notes of steps that survive.
- **Replace is guarded, and there is a tool for patching.** Wording alone didn't stop agents using
  `set_plan` for bulk updates, because no tool did that. `update_plan` is the tool for it, `set_plan` leads
  with a warning and refuses to drop started or noted steps, or whole phases while keeping others, unless
  told to, and says what it deleted.

## Code map

| File                                                                                                       | What it does                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/services/plans.ts`                                                                        | `replacePlan` (with the `protectStarted` guard), `deletionsOf`, `updatePlan`, `gate`, phase and step edits, `resolveStepId`, `withStatus` |
| `apps/server/src/mcp/tools/plans.ts`                                                                       | `set_plan`, `update_plan`, `add_steps`, `update_step`                                                                                     |
| `apps/server/src/http/routes/plans.ts`                                                                     | REST for phases and steps                                                                                                                 |
| `apps/server/src/http/routes/tasks.ts`                                                                     | `PUT /api/tasks/:id/plan` and `POST /api/tasks/:id/phases`                                                                                |
| `packages/contracts/src/planMarkdown.ts`                                                                   | `parsePlanMarkdown`                                                                                                                       |
| `packages/contracts/src/derive.ts`                                                                         | `deriveProgress`, `deriveCurrentStep`, `formatPlanText`                                                                                   |
| `apps/web/src/components/task/PlanTimeline.tsx`, `PlanPhaseGroup.tsx`, `PlanStepRow.tsx`, `PlanEditor.tsx` | The timeline and editor; logic in `plan.logic.ts`                                                                                         |
