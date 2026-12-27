import { ATTACHMENT_EXTENSIONS, attachmentNamesIn } from "./attachments.ts";
import type { PlanStep, TaskSummary } from "./schemas.ts";

// The screenshots of a task's UI changes: the images in its plan steps' notes, which update_step attaches
// (docs/features/attachments.md#the-screenshots-section). Nothing is stored for them but the notes' own text.

/** A step title or note that asks for a screen capture. */
export const CAPTURE_WORDS = /screen[ -]?(?:capture|shot)/i;

/** Whether the board treats the task as UI work, which is to come with screenshots: the label says so. */
export const isUiTask = (task: Pick<TaskSummary, "labels">): boolean =>
  task.labels.some((label) => label.toLowerCase() === "ui");

export interface TaskScreenshot {
  /** The attachment's id. */
  id: string;
  /** What to show under it (see imageCaption). */
  caption: string;
  /** The step it is attached to, "3.2". */
  step: string;
  stepTitle: string;
}

const FILE_EXTENSION = new RegExp(`\\.(?:${[...Object.values(ATTACHMENT_EXTENSIONS), "jpeg"].join("|")})$`, "i");

/** An image's name as a caption: a caption as it was written, a file name ("menu-open.jpg") tidied to "Menu open". */
export function imageCaption(name: string): string {
  const text = name.trim();
  if (!FILE_EXTENSION.test(text)) return text === "" || text === "image" ? "Image" : text;
  const words = text
    .replace(FILE_EXTENSION, "")
    .replace(/[-_\s]+/g, " ")
    .trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Image";
}

/**
 * A plan's screenshots, each once: those of steps titled as a screen capture first, then the rest, both in plan order.
 * Images in the description aren't among them: they are usually the bug.
 */
export function planScreenshots(
  phases: ReadonlyArray<{ steps: ReadonlyArray<Pick<PlanStep, "title" | "notes">> }>,
): TaskScreenshot[] {
  const steps = phases.flatMap((phase, p) => phase.steps.map((step, s) => ({ step, label: `${p + 1}.${s + 1}` })));
  const isCapture = ({ step }: (typeof steps)[number]) => CAPTURE_WORDS.test(step.title);
  const found = new Map<string, TaskScreenshot>();
  for (const { step, label } of [...steps.filter(isCapture), ...steps.filter((s) => !isCapture(s))]) {
    for (const [id, name] of attachmentNamesIn(step.notes)) {
      if (!found.has(id)) found.set(id, { id, caption: imageCaption(name), step: label, stepTitle: step.title });
    }
  }
  return [...found.values()];
}
