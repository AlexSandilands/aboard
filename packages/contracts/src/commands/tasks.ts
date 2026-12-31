import { z } from "zod";
import { MAX_LAUNCH_IMAGES } from "../attachments.ts";
import { StepStatus } from "../schemas.ts";
import { command, type McpPlace } from "./define.ts";
import { actorField, NO_IMAGE_PATHS_ON_CORTEX, taskField } from "./fields.ts";

/** Long enough for a sentence under a screenshot. */
const MAX_CAPTION_LENGTH = 200;

export const stepField = z
  .string()
  .min(1)
  .describe('Step reference: the "phase.step" label from get_task (e.g. "2.3") or the step id.');

const stepInput = ({ onMachine }: McpPlace) => ({
  task: taskField,
  step: stepField,
  status: StepStatus.optional(),
  title: z.string().min(1).optional().describe("A new title for the step."),
  notes: z.string().optional().describe("Replaces the step notes (markdown). Empty string clears them."),
  appendNotes: z.string().optional().describe("Appended to existing notes as a new paragraph."),
  images: z
    .array(z.string().min(1))
    .max(MAX_LAUNCH_IMAGES)
    .optional()
    .describe(
      onMachine
        ? "Absolute paths of image files (screenshots) to attach to the task and show under this step. Up to 10, each up to 5 MB."
        : NO_IMAGE_PATHS_ON_CORTEX,
    ),
  captions: z
    .array(z.string().max(MAX_CAPTION_LENGTH))
    .max(MAX_LAUNCH_IMAGES)
    .optional()
    .describe(
      onMachine
        ? 'One short caption per image, in the same order as `images`: what it shows, such as "Menu open, dark" ' +
            'or "Phone width". The user reads them under the screenshots. An empty one, or none, shows the file name.'
        : NO_IMAGE_PATHS_ON_CORTEX,
    ),
  actor: actorField,
});

/** What help says of a task's number, which a shell takes for a comment when it starts with `#`. */
const typedTask = "The task's number, such as 42, or its id.";

export const TASK_COMMANDS = [
  command({
    name: "tasks show",
    group: "tasks",
    summary: "Show a task: its plan, current step, links and latest notes",
    keywords: ["get", "read", "plan", "steps", "logbook"],
    examples: [{ run: "tasks show 42", does: "Everything on task #42" }],
    input: {
      task: taskField,
      logbook: z
        .number()
        .int()
        .min(0)
        .max(100)
        .optional()
        .describe("How many recent Logbook entries to show (default 10)."),
    },
    positionals: ["task"],
    flags: { task: { about: typedTask }, logbook: { value: "count" } },
    board: "task",
    mcp: {
      name: "get_task",
      title: "Get task",
      agents: true,
      apps: true,
      description: ({ onMachine }) =>
        "The 'where was I' call. Full task detail: description, plan context, every phase/step with its status " +
        "and id (1.2 [x] ...), the current step, links with live PR/thread state, and recent Logbook entries including " +
        "handover notes. ALWAYS call this before resuming work on an existing task, then act on any 'Missing links' " +
        (onMachine
          ? "it lists (the task's ticket and, if you're working on it, your own session or thread). Images the user pasted into the text (a screenshot of a bug) " +
            "are listed under 'Images' with their absolute file paths: open them with your file tools."
          : "it lists (the task's ticket). Images the user pasted into the text (a screenshot of a bug) " +
            "are listed under 'Images' with their ids and addresses: look at one with get_task_image when you need it."),
    },
  }),
  command({
    name: "step",
    group: "tasks",
    summary: "Update a step of a task's plan: its status, notes and screenshots",
    details:
      "Mark a step in_progress when you start it and done the moment it is finished. `--image` attaches a screenshot from this computer (PNG, JPEG, WebP or GIF, up to 5 MB); give each a `--caption`, in the same order.",
    keywords: ["done", "progress", "plan", "screenshot", "notes"],
    examples: [
      { run: "step 42 2.3 done", does: "Mark step 2.3 of task #42 done" },
      {
        run: 'step 42 2.3 --image menu.png --caption "Menu open, dark"',
        does: "Attach a screenshot to the step",
      },
    ],
    input: stepInput({ onMachine: true }),
    positionals: ["task", "step", "status"],
    flags: {
      task: { about: typedTask },
      step: { about: "The step, as `tasks show` numbers it: `2.3`." },
      images: { name: "image", short: "i", value: "file", files: true, about: "A screenshot to put under the step." },
      captions: { name: "caption", value: "text", about: "What the screenshot shows." },
      notes: { value: "text", about: "The step's notes, in place of those it has. An empty text clears them." },
      appendNotes: { value: "text", about: "A paragraph to add to its notes." },
      title: { value: "text" },
      actor: { hidden: true },
    },
    changes: true,
    board: "task",
    mcp: {
      name: "update_step",
      title: "Update a plan step",
      agents: true,
      apps: true,
      input: stepInput,
      description: ({ onMachine }) =>
        "Keep the plan current as you work: mark a step in_progress when you start it and done the moment it's " +
        "finished (blocked with a note if stuck, skipped if no longer needed), one call per step, never saved up for " +
        "the end of a phase. If steps can only be verified together, still mark each in_progress as you start it and " +
        "done once it is written, with testing as its own step. `notes` replaces the step's notes; `appendNotes` " +
        "adds a paragraph (findings, commands run, file paths). To change several steps at once use update_plan, " +
        "never set_plan. " +
        (onMachine
          ? "`images` attaches screenshots: absolute paths of PNG, JPEG, WebP or GIF files on this " +
            "machine (each up to 5 MB, so save captures as JPEG or WebP at a sensible width). The board stores them " +
            "with the task and shows them together in its Screenshots section, and under the step; a bad path attaches " +
            "nothing. Give each a short caption in `captions`: what it shows, in which state."
          : NO_IMAGE_PATHS_ON_CORTEX),
    },
  }),
] as const;
