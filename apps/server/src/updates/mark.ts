import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CortexUpdateOutcome } from "@repo/contracts";
import { z } from "zod";
import { readJson, removeDurably, writeDurably } from "../durableFile.ts";
import { messageOf } from "../integrations/util.ts";
import { TRIAL_FILE, TRIAL_START } from "./trial.ts";

// What an update of Cortex writes down in its install's folder, `<root>/update/` (ADRs 0057, 0060): how far it is, for whichever
// version starts next; the same in plain lines for the launcher, which runs before Node; and how it ended. Each is read
// by another version than wrote it, so they are only ever added to.

const UpdateMark = z.object({
  /**
   * `asked`: the next start copies the data (the image's only, ADR 0060). `copying`: the data is being copied, and nothing
   * has changed. `trying`: the new version is on trial. `back`: it didn't work out, and the old release puts the copy back.
   */
  stage: z.enum(["asked", "copying", "trying", "back"]),
  /** The versions, and the names of their folders in `releases/`. */
  from: z.string(),
  to: z.string(),
  fromRelease: z.string(),
  toRelease: z.string(),
  /** The data folders, each with its part of the copy. */
  homes: z.array(z.string()),
  /** The boards that opened before the update, which the new version has to open. */
  boards: z.array(z.object({ id: z.string(), name: z.string() })),
  /** What went wrong: in the last try with `trying`, and what decided it with `back`. */
  why: z.string().nullable(),
});
export type UpdateMark = z.infer<typeof UpdateMark>;

/** In the install's folder, empty: a version on trial wants the port that the image's entry point answers on (ADR 0060). */
const PORT_FILE = "update/wants-port";

/** An outcome as it is kept: `told` once its owner was notified. */
const KeptOutcome = CortexUpdateOutcome.extend({ told: z.boolean() });
export type KeptOutcome = z.infer<typeof KeptOutcome>;

export interface UpdateFiles {
  /** Null when no update is under way. Throws when it can't be read. */
  mark(): UpdateMark | null;
  setMark(mark: UpdateMark): void;
  /** Lets the launcher count the new release's starts. */
  beginTrial(mark: UpdateMark): void;
  /** How often the new release was started. */
  starts(): number;
  /** Counts a start: the image's entry point does, where the service has the launcher. */
  countStart(): void;
  onTrial(): boolean;
  /** The new version is about to listen, so the image's entry point lets go of the port. Once for each start of it. */
  askForPort(): void;
  portWanted(): boolean;
  /** Ends the update: the launcher's file first, as it would go on counting. */
  clear(): void;
  outcome: () => KeptOutcome | null;
  setOutcome(outcome: KeptOutcome): void;
}

export function updateFiles(root: string): UpdateFiles {
  const markPath = join(root, "update", "mark.json");
  const trialPath = join(root, TRIAL_FILE);
  const portPath = join(root, PORT_FILE);
  const outcomePath = join(root, "update", "outcome.json");
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  return {
    mark: () => UpdateMark.nullable().parse(readJson(markPath)),
    setMark: (mark) => writeDurably(markPath, json(mark)),
    beginTrial: (mark) => writeDurably(trialPath, `${mark.fromRelease}\n${mark.toRelease}\n`),
    starts() {
      try {
        return readFileSync(trialPath, "utf8")
          .split("\n")
          .filter((line) => line === TRIAL_START).length;
      } catch {
        return 0;
      }
    },
    countStart() {
      // What the last try asked isn't this one's.
      rmSync(portPath, { force: true });
      writeDurably(trialPath, `${readFileSync(trialPath, "utf8")}${TRIAL_START}\n`);
    },
    askForPort: () => writeFileSync(portPath, ""),
    portWanted: () => existsSync(portPath),
    onTrial: () => existsSync(trialPath),
    clear() {
      removeDurably(trialPath);
      removeDurably(markPath);
    },
    outcome() {
      try {
        return KeptOutcome.nullable().parse(readJson(outcomePath));
      } catch {
        // Only what the page says of the last update: nothing depends on it.
        return null;
      }
    },
    setOutcome: (outcome) => writeDurably(outcomePath, json(outcome)),
  };
}

/** For `service status`: how far an update is, or how the last one ended. Null when there was none. */
export function updateLine(root: string): string | null {
  const files = updateFiles(root);
  try {
    const mark = files.mark();
    if (mark) {
      const { stage, from, to, why } = mark;
      if (stage === "asked") return `${from} → ${to}, about to copy the data`;
      if (stage === "copying") return `${from} → ${to}, copying the data`;
      if (stage === "trying") return `${from} → ${to}, starting the new version (${files.starts()} so far)`;
      return `${from} → ${to} didn't work, going back${why ? `: ${why}` : ""}`;
    }
  } catch (error) {
    return `its state can't be read: ${messageOf(error)}`;
  }
  const last = files.outcome();
  if (!last) return null;
  return last.result === "done"
    ? `${last.from} → ${last.to} done at ${last.at}`
    : `${last.from} → ${last.to} failed at ${last.at}: ${last.why ?? "no reason given"}`;
}
