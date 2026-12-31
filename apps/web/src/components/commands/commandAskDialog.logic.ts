import { BRAND, commandNamed, type CommandRun, typedCommand } from "@repo/contracts";
import { askedBy } from "./commandAsks.logic";

const MINUTE = 60_000;

/** "in 12 minutes": how long a request still waits. */
export function runsOut(expiresAt: string, now: Date): string {
  const minutes = Math.ceil((Date.parse(expiresAt) - now.getTime()) / MINUTE);
  if (minutes <= 1) return "in less than a minute";
  return minutes >= 60 ? "in an hour" : `in ${minutes} minutes`;
}

export interface AskFact {
  label: string;
  value: string;
  /** A command, set as one. */
  code?: true;
}

/** What was typed, without a text that the window shows in full below it. */
const argsBeside = ({ args, question }: CommandRun): CommandRun["args"] =>
  question?.texts?.length
    ? Object.fromEntries(
        Object.entries(args).map(([key, value]) => [
          key,
          typeof value === "string" && value.includes("\n") ? "…" : value,
        ]),
      )
    : args;

/** What the window lists of a request: what it is about, then who asks, what they typed and how long it waits. */
export function askFacts(ask: CommandRun, now: Date): AskFact[] {
  const known = commandNamed(ask.command);
  const typed = known ? typedCommand(known, argsBeside(ask)) : ask.command;
  return [
    ...(ask.question?.facts ?? []),
    { label: "Asked by", value: askedBy(ask) },
    { label: "Command", value: `${BRAND.id} ${typed}`, code: true },
    ...(ask.expiresAt ? [{ label: "Runs out", value: runsOut(ask.expiresAt, now) }] : []),
  ];
}

/** Whether a yes is to something that waits for one whoever asks: it can't be taken back, or replaces what is there. */
export const isWeighty = (ask: Pick<CommandRun, "command" | "question">): boolean =>
  ask.question?.always ?? commandNamed(ask.command)?.right === "alwaysAsks";

/** Under the question: who it is that waits for the answer. */
export const askNote = ({ by }: Pick<CommandRun, "by">): string =>
  by.agent ? "An agent asks for this. Nothing happens until you say yes." : "Only say yes if you asked for this.";
