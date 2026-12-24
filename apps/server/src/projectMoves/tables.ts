// What a move of a project to another board (ADR 0040) does with each table of a board. Every table is in this list: a
// test fails for one that isn't, so a new table is sorted when it is made.

export type TableRule =
  /** The project's rows, or its tasks', go along and leave the board. */
  | "moves"
  /** The board's own, and stays; what the project uses of it is copied over where the other board lacks it. */
  | "copied"
  /** The board's own, and stays. */
  | "stays";

export const TABLE_RULES: Readonly<Record<string, TableRule>> = {
  projects: "moves",
  tasks: "moves",
  plan_phases: "moves",
  plan_steps: "moves",
  task_links: "moves",
  task_attachments: "moves",
  task_labels: "moves",
  task_reviews: "moves",
  review_findings: "moves",
  attention_dismissals: "moves",
  // Between two tasks that move; one with a task that stays is dropped.
  task_relations: "moves",
  logbook_entries: "moves",
  notifications: "moves",
  task_imports: "moves",
  task_session_requests: "moves",
  // The project's own; one of no project that a task or recurring task uses is copied.
  task_templates: "moves",
  sail_recurring: "moves",
  // The project's and its epics' switches.
  sail_settings: "moves",
  sail_runs: "moves",
  sail_auto_pauses: "moves",
  sail_machines: "moves",
  sail_work: "moves",
  repo_pr_reviews: "moves",
  // What a machine is still to be told of the tasks it lost: told from the old board, through its store there, before
  // the move (index.ts settleLosses), which refuses while any is left. None moves; listed so a stray row would follow.
  lost_holds: "moves",
  // Each task's fence counts (fleet.md#the-dispatch-fence): they go along with the losses above, which carry them, so the
  // other board counts on from them and never sends a machine a fence it was already told to refuse. They are merged by
  // the higher of each count (write.ts), and the board the task left keeps its row as a floor.
  task_fences: "moves",
  // The start grants machines were given for the project's tasks (ADR 0048): the other board still waits out one that
  // hasn't expired before it lets another machine start the task, as this one would have.
  start_grants: "moves",
  // Usage of the sessions and threads only the project's tasks link, and of its runs.
  session_usage: "moves",
  session_usage_cursor: "moves",
  session_usage_thread: "moves",

  label_colors: "copied",

  // The server's, for every board (ADR 0050): the board's own tables of them are a runner's, and those an older version left.
  sail_custom: "stays",
  skills: "stays",

  // Held tasks are taken back before a move, so none of the project's is in these.
  task_holds: "stays",
  // A runner's: a board has none.
  change_log: "stays",
  revoked_fences: "stays",
  // Owed to a machine for work this board sent it, which is in this board's store there: told from here.
  owed_stops: "stays",
  // Tasks a restore took off the board, so of no project: the machine that had one is told here, where it was lost.
  gone_holds: "stays",
  copied_projects: "stays",
  runner_state: "stays",
  // A cloud board's Any machine (ADR 0039): its own pick for a task is of no use to the other board, which picks again
  // when the task next starts (deleting the task drops it, as a transfer does); and each machine's time online here.
  machine_picks: "stays",
  machine_uptime: "stays",
  // What each machine last said of its agent CLIs here.
  machine_reports: "stays",
  // What each machine gets of the board's skills here.
  machine_skills: "stays",
  // What the machines said was made in the project, and how far each was read: the other board reads its machines
  // again from the start (stats.md#commits), and these go with the project's row here.
  machine_commits: "stays",
  activity_watermarks: "stays",
  // Where the project is on each machine, as they last said: each machine reports it to the other board once it has
  // the project there (fleet.md#projects-on-a-machine). A folder project's key is written as its machine's row there
  // (write.ts).
  project_folders: "stays",
  // Moves through a git backup: what this board's folder in the repository says, read by other machines.
  task_transfers: "stays",
  applied_transfers: "stays",
  // Moves of projects: each board's own record, and its pointers.
  project_moves: "stays",
  moved_tasks: "stays",
  settings: "stays",
  counters: "stays",
  fleet: "stays",
  fleet_sync: "stays",
  devices: "stays",
  oauth_clients: "stays",
  oauth_codes: "stays",
  connector_grants: "stays",
  connector_tokens: "stays",
  passkeys: "stays",
  passkey_setup_codes: "stays",
  secrets: "stays",
  image_copies: "stays",
  suggestions: "stays",
  social_posts: "stays",
  migrations: "stays",
  sqlite_sequence: "stays",
};
