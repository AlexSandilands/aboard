import { z } from "zod";
import { command } from "./define.ts";
import { CommandRunState } from "./runs.ts";

const requestId = z.string().trim().min(1).max(80).describe("The request's id, as `requests list` has it.");
const profileName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, "Letters, digits, '.', '_' or '-', at most 40")
  .describe("The profile's name.");

export const START_COMMANDS = [
  command({
    name: "login",
    group: "start",
    summary: "Sign in to a Cortex from this computer",
    details:
      "Opens the sign-in page in your browser. Once you allow it there, this computer gets a key of its own, which only opens commands. On a computer without a browser, or over SSH, use `--code`: it shows a code to type on that page on another device. You can end the key at any time with `logout`, or on the board under Sign-in & devices.",
    keywords: ["sign in", "connect", "auth", "server"],
    examples: [
      { run: "login https://cortex.example.com", does: "Sign in to a hosted Cortex" },
      { run: "login https://cortex.example.com --code", does: "Sign in with a code from another device" },
    ],
    input: {
      server: z.string().max(300).optional().describe("Cortex's address. The current profile's unless set."),
      code: z.boolean().optional().describe("Show a code to type on another device, and open no browser."),
      name: profileName.optional().describe("What to call the profile. Made from the address unless set."),
    },
    positionals: ["server"],
    flags: { name: { value: "name" } },
    runs: "cli",
  }),
  command({
    name: "logout",
    group: "start",
    summary: "End this computer's key and forget it",
    keywords: ["sign out"],
    runs: "cli",
  }),
  command({
    name: "whoami",
    group: "start",
    summary: "Show which Cortex commands go to, and as whom",
  }),
  command({
    name: "profile list",
    group: "start",
    summary: "List the servers this computer is signed in to",
    keywords: ["servers"],
    runs: "cli",
  }),
  command({
    name: "profile use",
    group: "start",
    summary: "Choose the server commands go to",
    keywords: ["switch", "default"],
    input: { name: profileName },
    positionals: ["name"],
    runs: "cli",
  }),
  command({
    name: "profile remove",
    group: "start",
    summary: "Forget a server on this computer, and end its key",
    input: { name: profileName },
    positionals: ["name"],
    runs: "cli",
  }),
  command({
    name: "status",
    group: "start",
    summary: "Show how things are: boards, machines, Sail, backups and what needs you",
    keywords: ["overview", "health"],
  }),
  command({
    name: "doctor",
    group: "start",
    summary: "Check that this computer can reach Cortex, and say what to do if not",
    keywords: ["check", "problem", "fix"],
    runs: "cli",
  }),
  command({
    name: "open",
    group: "start",
    summary: "Open the board, or a task, in the browser",
    keywords: ["web", "browser"],
    input: { task: z.string().max(60).optional().describe("A task's number or id. The board unless set.") },
    positionals: ["task"],
    runs: "cli",
  }),
  command({
    name: "requests list",
    group: "start",
    summary: "List the commands that wait for a yes on the board",
    keywords: ["waiting", "approve", "yes"],
    input: { all: z.boolean().optional().describe("Those that were answered lately too.") },
  }),
  command({
    name: "requests wait",
    group: "start",
    summary: "Wait for the answer to a request, and show what came of it",
    input: {
      id: requestId.describe(
        "The request's id, as the command printed it. An agent gets a new key, a code or a file only with that, and not with the short id `requests list` has.",
      ),
      output: z.string().optional().describe("Where to save the file, for a command that gives one."),
    },
    positionals: ["id"],
    flags: { output: { short: "o", value: "file", saveTo: "download" } },
    runs: "cli",
  }),
  command({
    name: "requests cancel",
    group: "start",
    summary: "Take back a command that still waits for a yes",
    input: { id: requestId },
    positionals: ["id"],
  }),
  command({
    name: "history",
    group: "start",
    summary: "Show the commands that changed something: which, who ran it, when, and how it ended",
    keywords: ["record", "audit", "log", "who"],
    examples: [
      { run: "history", does: "The last 20" },
      { run: "history abcd2345", does: "One in full, with the before and after its yes was asked for" },
    ],
    input: {
      id: requestId
        .optional()
        .describe("One command, by its id. One that took a yes has all that was asked, before and after."),
      limit: z.number().int().min(1).max(200).optional().describe("How many (default 20)."),
      command: z.string().max(60).optional().describe('Only commands that start with this, such as "backup".'),
      state: CommandRunState.optional().describe("Only those that ended this way."),
    },
    positionals: ["id"],
    flags: {
      id: { value: "id" },
      limit: { short: "n", value: "count" },
      command: { value: "words" },
      state: { value: "state" },
    },
  }),
  command({
    name: "help",
    group: "start",
    summary: "List the commands, explain one, or find one by what it does",
    examples: [
      { run: "help backup restore", does: "Explain one command" },
      { run: "help deleted board", does: "Find commands by words" },
    ],
    input: { words: z.array(z.string()).optional().describe("A command, or words to look for.") },
    positionals: ["words"],
    runs: "cli",
  }),
  command({
    name: "completion",
    group: "start",
    summary: "Print the script that completes commands in your shell",
    input: { shell: z.enum(["bash", "zsh", "fish"]).describe("Your shell.") },
    positionals: ["shell"],
    runs: "cli",
  }),
] as const;
