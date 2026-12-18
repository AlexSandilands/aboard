// The tools of Cortex (docs/features/cortex.md), in the cloud or on this computer. They are a board's, acting on its own
// tasks. What differs is that nothing here reads or starts anything on a computer: a runner does (ADR 0041).

/**
 * Appended to the instructions on Cortex, for an agent that calls it directly rather than through the runner on its
 * machine (runnerTools.ts).
 */
export const CORTEX_INSTRUCTIONS =
  "\n- This server is Cortex, the user's board server, whether it runs in the cloud or on your computer. It has no " +
  "folders, terminals or agents of its own: what needs a computer runs on one of the user's machines, through the " +
  "runner there. Each repository is one project here. A folder with no git remote is a project of its own, known by " +
  "the machine it is on and the folder: its tasks run on that machine only, and you name it with workspacePath only " +
  "through the runner on that machine, which passes calls on to this server, or by projectId.\n" +
  "- This board runs nothing itself: every task runs on one of the user's machines, the one set on the task, its epic " +
  "or its project, and nowhere else. A task with none stays in Planned. Set to Any machine, the board picks a ready " +
  "machine with room as the task starts, and get_task says which and why. When a result says a task has no " +
  "machine, ask the user which one it should run on, or whether the board should pick (Any machine), and set it with " +
  'update_task(machine: "<name>" or "any"); never choose for them, even when only one is connected. The machine can ' +
  "change until the task starts.\n" +
  "- Nothing starts on a task here until the user has approved it. A task they create on the board is approved, and so " +
  "is one made through the runner inside the board on their own computer. Each other machine has a trust level the " +
  'user sets: on Ask, the default, its agents\' tasks say "Approval: needed" until the user turns Sail on for one, moves ' +
  "it to Planned or starts a thread on it from its hand-off menu on the board, or tells their connector yes; on " +
  "Trusted they are approved and land in Backlog, but nothing starts on one until the user moves it to Planned or " +
  "starts it, which only they can do; on Full trust they are " +
  "approved and land where they would. Never turn Sail on for a task unless the user told you to. Create " +
  'tasks freely, and pass cameFrom: "email" for one made from an email. Until an approved task starts, a change to its ' +
  "title, description, plan, project or machine by anyone but the user (or the machine whose trust approved it) " +
  "cancels the approval, so don't make one they haven't asked for. What answers NEEDS_APPROVAL waits for the user: tell them, and don't start the work another way.\n" +
  "- This server reaches GitHub through a GitHub App of its own, which the user connects in Settings: pull requests " +
  "show its reading, and merge_task_pr merges as the app. When a " +
  "result says the app isn't installed on a repository, tell the user to install it from Settings, under GitHub; " +
  "don't work around it. An epic's integration branch is made on GitHub with the app too, once it is connected.\n" +
  "- What needs a computer runs on one of the user's machines: start_task_thread starts a T3 Code thread or a CLI " +
  "session on the machine the task runs on; only the user, their connected apps and agents on machines they trust " +
  "start or message threads, not an app whose credential was added by hand. update_step's `images` are paths this server can't read, so they answer " +
  "NEEDS_RUNNER: put a UI change's screenshots in the PR instead. Don't retry what answers NEEDS_RUNNER; carry on " +
  "without it. Don't link your own session or thread, even where a prompt asks you to.\n" +
  "- Local review runs where the task runs: on one of the user's machines. Moving a task that runs on one to review " +
  "opens a round, and start_review works for it; one that runs on no machine answers NEEDS_RUNNER, " +
  "so link the PR first.";
