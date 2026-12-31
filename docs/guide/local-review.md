# Local review

Local review gets an agent's work reviewed before it opens a pull request. It runs where the task runs: on the machine
of yours that has it.

When an agent moves a task to Review, the board tells it to run a review loop:

1. A fresh reviewer subagent reads the change and records findings on the task.
2. The agent fixes them, or says why it won't.
3. The loop repeats until nothing blocking is left.

The card shows the review state, and the task panel's **Reviews** section lists every finding and how it was
resolved. The newest round is on top, and earlier ones are folded under it. [Sail's reviews](sail.md) of the pull request are in the
same section, each round marked **Local** or **Pull request**.

Turn it on for every task with **Review before the PR** under **Settings → Tasks → Planning and review**, which also has the
review skill and how many rounds there may be. For one task, use **Turn auto-review on** in the card's right-click menu, which
also works on several picked cards, or the task panel's **Reviews** section. That section also has the task's own reviewer,
**Run local review** and **Copy prompt**. A project can have its own review skill and reviewer under **Settings → Projects**.

The changes are in the project's folder on a machine, so a task that runs on no machine can't be reviewed; link its pull
request first.

The reviewer follows the built-in review skill. By default it runs on the same model as the agent that did the work.
To have a specific model review everything (say, Opus), pick it as **Reviewer model** under **Settings → Tasks**: a tier, a custom model, or any provider's model with its effort. **Backup reviewer** below it is the
board's own reviewer, with a model of its own, which runs on the Standard tier unless you pick another; it needs a provider that can return a
structured verdict, so the picker greys out the ones that can't. If no agent runs the review, the board nudges the
task's T3 Code thread, then has the task's machine run the backup reviewer, headless.

How it works: [docs/features/local-review.md](../features/local-review.md).
