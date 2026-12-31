import { z } from "zod";
import { MachineTrust } from "../access/devices.ts";
import { MachineDisplayName, MACHINE_NOTE_MAX } from "../fleet/fleet.ts";
import { MachineFixId } from "../fleet/machineFixes.ts";
import { MachineFolder } from "../fleet/machineProjects.ts";
import { command } from "./define.ts";
import { machineRefField, projectRefField } from "./fields.ts";

// The machines tasks run on (docs/features/fleet.md). Listing them is in look.ts.

const machine = machineRefField;
const named = { machine: { value: "machine" }, projectId: { value: "project" } } as const;

export const MACHINE_COMMANDS = [
  command({
    name: "machines show",
    group: "machines",
    summary: "Show one machine: its connection, version, logins, what it is missing and each project's folder",
    keywords: ["runner", "status", "ready", "folders", "missing"],
    input: { machine },
    positionals: ["machine"],
    flags: { machine: named.machine },
    board: "one",
  }),
  command({
    name: "machines check",
    group: "machines",
    summary: "Try a machine's connection now, and read again what it is ready for",
    details: "What it says of its projects' folders and logins comes with it. `machines show` has what it last said.",
    keywords: ["ping", "refresh", "offline", "again"],
    input: { machine },
    positionals: ["machine"],
    flags: { machine: named.machine },
    board: "one",
  }),
  command({
    name: "machines rename",
    group: "machines",
    summary: "Give a machine another name on every board",
    input: { machine, name: MachineDisplayName.describe("Its new name.") },
    positionals: ["machine", "name"],
    flags: { machine: named.machine },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "machines note",
    group: "machines",
    summary: "Say what a machine is good for, for whoever picks one",
    examples: [
      { run: 'machines note engine "always on"', does: "Shown beside its name" },
      { run: "machines note engine none", does: "Take the note off" },
    ],
    input: {
      machine,
      note: z.string().trim().min(1).max(MACHINE_NOTE_MAX).describe("The note, or `none` to take it off."),
    },
    positionals: ["machine", "note"],
    flags: { machine: named.machine },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "machines folder",
    group: "machines",
    summary: "Set the folder a project's tasks work in on a machine",
    details:
      "The folder is a clone of the project's repository that is there already. The machine looks at it before it is set. `machines clone` makes one.",
    keywords: ["path", "checkout", "project", "setup", "directory"],
    examples: [{ run: "machines folder engine Aboard ~/Projects/aboard", does: "Use the clone that is there" }],
    input: {
      machine,
      projectId: projectRefField,
      path: MachineFolder.describe("The folder on that machine: a full path, or one that starts with `~`."),
    },
    positionals: ["machine", "projectId", "path"],
    flags: { ...named, path: { value: "folder" } },
    right: "agentAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "machines clone",
    group: "machines",
    summary: "Clone a project's repository on a machine, and set the clone as its folder there",
    details: "The machine clones with its own logins. `machines show` says how far it is.",
    keywords: ["checkout", "project", "setup", "git"],
    examples: [{ run: "machines clone engine Aboard ~/Projects/aboard", does: "Clone it into that folder" }],
    input: {
      machine,
      projectId: projectRefField,
      path: MachineFolder.describe("Where to clone it on that machine: a folder that is empty, or isn't there yet."),
      over: z
        .enum(["https", "ssh"])
        .optional()
        .describe("How to reach the repository. What the machine's pushes work over unless set."),
    },
    positionals: ["machine", "projectId", "path"],
    flags: { ...named, path: { value: "folder" } },
    right: "agentAsks",
    changes: true,
    board: "one",
  }),
  command({
    name: "machines fix",
    group: "machines",
    summary: "Have a machine install or repair something it is missing",
    details:
      "`machines show` lists what it is missing, with the name of each fix. What takes a password or a browser stays yours to do there.",
    keywords: ["install", "repair", "tmux", "setup"],
    examples: [
      { run: "machines fix engine install-tmux", does: "Run the command that installs it" },
      { run: "machines fix engine install-tmux --with-agent", does: "Let Claude Code there try it, without root" },
    ],
    input: {
      machine,
      fix: MachineFixId.describe("What to fix, as `machines show` names it."),
      withAgent: z.boolean().optional().describe("Have Claude Code on the machine do it, where the command can't."),
    },
    positionals: ["machine", "fix"],
    flags: { machine: named.machine },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "machines update",
    group: "machines",
    summary: "Update a machine's runner to Cortex's version",
    details: "It waits for the machine's runs to end, unless `--now` is given. `machines show` says how far it is.",
    keywords: ["upgrade", "version", "runner"],
    input: { machine, now: z.boolean().optional().describe("Don't wait for its runs to end: they are cut off.") },
    positionals: ["machine"],
    flags: { machine: named.machine },
    right: "agentAsks",
    changes: true,
  }),
  command({
    name: "machines add",
    group: "machines",
    summary: "Make the line that joins a new machine, with a code that works once",
    details:
      "The line is shown once, in this terminal, after the yes on the board. Paste it in a terminal on the new machine within 10 minutes. A new code cancels the one before it.",
    keywords: ["join", "connect", "new", "code", "runner", "install"],
    input: {
      address: z
        .string()
        .trim()
        .min(1)
        .max(300)
        .optional()
        .describe("Where the machine reaches Cortex, when that isn't the address Cortex knows, such as a proxy's."),
    },
    flags: { address: { value: "address" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "machines trust",
    group: "machines",
    summary: "Set what becomes of the tasks a machine's agents create",
    details:
      "`ask`: they wait for you to approve them. `trusted`: they are approved and go to Backlog, and you plan them. `full`: they are approved, and Sail starts the flagged ones with no step of yours. A lower level also takes back the approvals the higher one gave.",
    keywords: ["approve", "approval", "permission"],
    input: { machine, trust: MachineTrust.describe("How far its agents are trusted.") },
    positionals: ["machine", "trust"],
    flags: { machine: named.machine },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "machines replace",
    group: "machines",
    summary: "Put a machine that joined anew in the place of an old install that is gone",
    details:
      "For a machine that was wiped and joined again: the new install takes the old one's name, settings and tasks. The old install can't connect any more.",
    keywords: ["reinstall", "wiped", "new"],
    examples: [{ run: 'machines replace engine "engine 2"', does: "The one called engine 2 becomes engine" }],
    input: {
      machine: machine.describe("The machine whose install is gone, by name or id."),
      by: machine.describe("The one that joined anew, by name or id."),
    },
    positionals: ["machine", "by"],
    flags: { machine: named.machine, by: { value: "machine" } },
    right: "alwaysAsks",
    changes: true,
  }),
  command({
    name: "machines remove",
    group: "machines",
    summary: "Remove a machine from every board, and end its key",
    details: "The tasks it holds come back to the board. The runner stays installed there, and can join again.",
    keywords: ["delete", "disconnect", "forget"],
    input: { machine },
    positionals: ["machine"],
    flags: { machine: named.machine },
    right: "alwaysAsks",
    changes: true,
  }),
] as const;
