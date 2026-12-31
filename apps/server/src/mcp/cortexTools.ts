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
  "or its project, and nowhere else. A task with none stays in Planned. Set to Any machine, or to several, the board picks a ready " +
  "machine with room as the task starts, and get_task says which and why. When a result says a task has no " +
  "machine, ask the user which one it should run on, or whether the board should pick (Any machine), and set it with " +
  'update_task(machine: "<name>" or "any"), or, when they name several, machines: ["<name>", "<name>"] (only these) ' +
  'or exceptMachines: ["<name>"] (any but these); never choose for them, even when only one is connected. The machine can ' +
  "change until the task starts.\n" +
  "- Nothing starts on a task here until the user has approved it. A task they create on the board is approved, and so " +
  "is one made through the runner inside the board on their own computer. The user sets what becomes of " +
  "each other machine's tasks under \"Tasks its agents create\", in its settings on Settings' Cortex page: on Wait for " +
  'me, the default, they say "Approval: needed" until the user turns Sail on for one, moves ' +
  "it to Planned or starts a thread on it from its hand-off menu on the board, or tells their connector yes (or an " +
  "agent on a machine they let pass it on, which has approve_task), or says " +
  "yes on the board to the planned ones you flagged for Sail, all at once from the top of Needs attention; on Go to " +
  "Backlog they are approved and land in Backlog, but nothing starts on one until the user moves it to Planned or " +
  "starts it, or their yes is passed on with approve_task; on Can start by themselves they are " +
  "approved and land where they would. Never turn Sail on for a task unless the user told you to; that approves nothing by itself. Creating a " +
  'task needs no approval; pass cameFrom: "email" for one made from an email. Until an approved task starts, a change to its ' +
  "title, description, plan, project, target branch or machine by anyone but the user (or the machine whose trust approved it) " +
  "cancels the approval, so don't make one they haven't asked for. What answers NEEDS_APPROVAL waits for the user: tell them, and don't start the work another way.\n" +
  "- This server reaches GitHub with one login, shown in Settings under GitHub: a GitHub App of its own, or, on the " +
  "user's own computer while no app is connected, the gh signed in there. Pull requests show what it reads, " +
  "merge_task_pr merges as it, and an epic's integration branch is made with it. When a result says it can't reach a " +
  "repository (the app isn't installed there, gh isn't signed in, no project has it), tell the user what the result " +
  "says to do; don't work around it.\n" +
  "- What needs a computer runs on one of the user's machines: start_task_thread starts a T3 Code thread or a CLI " +
  "session on the machine the task runs on, and is offered only while the user lets agents start threads; only they and agents on machines they trust " +
  "start or message threads, not an app whose credential was added by hand. Don't retry what answers NEEDS_RUNNER; " +
  "carry on without it. Don't link your own session or thread, even where a prompt asks you to: this server can't " +
  "tell which one is yours.\n" +
  "- Local review runs where the task runs: on one of the user's machines. Moving a task that runs on one to review " +
  "opens a round, and start_review works for it; one that runs on no machine answers NEEDS_RUNNER, " +
  "so link the PR first.";
