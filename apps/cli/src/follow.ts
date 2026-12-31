import {
  BRAND,
  claimedRun,
  commandEnded,
  commandNamed,
  MAX_COMMAND_WAIT_S,
  type CommandReply,
  type CommandRun,
} from "@repo/contracts";
import { CliError, EXIT, pause, type Cli, type ExitCode } from "./cli.ts";
import { saveDownload } from "./boardFile.ts";
import { isAway, type Client } from "./client.ts";
import type { Target } from "./target.ts";

// What comes of a command: its text, or the wait for the owner's yes and for what takes long.

export interface Shown {
  json: boolean;
  wait: boolean;
  /** An agent passed on a yes with it. */
  saidYes?: boolean;
  /** Puts a file the command gave on this computer, and gives what to print instead. */
  keep?: (data: unknown) => { data: unknown; text: string };
  /** Where to save a file that is fetched from the command once it is done. In this folder unless set. */
  output?: string;
}

/**
 * How often in a row Cortex may not answer while a command is followed: it may be restarting, and a runner that lost it
 * waits longer before each try to reach it again.
 */
const TRIES = 40;

const print = (cli: Cli, value: unknown): void => cli.out(JSON.stringify(value, null, 2));

/** What the owner is asked, so that who runs it knows what they will read on the board. */
function announce(
  cli: Cli,
  run: CommandRun,
  named: string,
  target: Pick<Target, "url" | "via">,
  saidYes = false,
): void {
  const { question } = run;
  if (question) {
    cli.say(question.title);
    cli.say(question.body);
    for (const { label, value } of question.facts) cli.say(`  ${label}: ${value}`);
    // Whoever says yes reads them there, in full.
    for (const { label, after } of question.texts ?? []) {
      const lines = after.split("\n").length;
      cli.say(`  ${label}: ${lines === 1 ? "a line" : `${lines} lines`}, shown with the question`);
    }
  }
  const where = target.via === "cortex" ? ` at ${target.url}` : "";
  if (saidYes) {
    cli.say(
      question?.always
        ? "\nThis one always takes a yes on the board: one that was passed on doesn't count for it."
        : "\nA yes that was passed on doesn't count here: that takes a change of settings, by an agent on a machine whose agents may pass on your yes.",
    );
  }
  cli.say(`\nThis waits for a yes on the board${where}, in Needs attention. Request ${named}.`);
}

/** `named`: the run by its id, with the claim that gets an agent what only it is given. */
const notNow = (run: CommandRun, named: string): string =>
  run.state === "waiting"
    ? `No answer yet. The request lasts an hour. Go on with: ${BRAND.id} requests wait ${named}`
    : `Still running. Go on with: ${BRAND.id} requests wait ${named}`;

/** What it ended with, when that isn't a result. */
const ENDED: Partial<Record<CommandRun["state"], (run: CommandRun) => string>> = {
  failed: (run) => run.error ?? "It failed",
  refused: (run) => `${run.answeredBy ?? "The owner"} said no on the board. Nothing was changed`,
  expired: () => "Nobody answered on the board within an hour. Nothing was changed",
  cancelled: () => "It was taken back. Nothing was changed",
};

/** Whether a command gives a file that is fetched from its run. */
const givesDownload = (name: string): boolean =>
  Object.values(commandNamed(name)?.flags ?? {}).some((flag) => flag?.saveTo === "download");

/** Prints how a command ended, and says what the command line ends with. */
async function conclude(
  cli: Cli,
  client: Client,
  { run, result: given }: CommandReply,
  named: string,
  { json, keep, output }: Shown,
): Promise<ExitCode> {
  const failed = run && ENDED[run.state];
  if (failed) throw new CliError(failed(run), { code: run.state.toUpperCase() });
  let result = given && keep ? keep(given.data) : given;
  if (run && givesDownload(run.command)) {
    const savedTo = await saveDownload(cli, client, named, output);
    result = {
      data: { ...(given?.data as object | undefined), savedTo },
      text: `Saved ${savedTo}\n${given?.text ?? ""}`.trim(),
    };
  }
  if (json) print(cli, result?.data ?? null);
  else cli.out(result?.text || "Done.");
  return EXIT.done;
}

/**
 * Shows a reply, and follows one that hasn't ended: for as long as it takes when a person reads along, for a minute
 * otherwise, since an agent's shell ends what takes longer. Ctrl-C takes back a command that still waits. `claim`: the one
 * its request was named with, where the reply doesn't give one.
 */
export async function follow(
  cli: Cli,
  client: Client,
  target: Pick<Target, "url" | "via">,
  first: CommandReply,
  shown: Shown,
  claim = first.claim,
): Promise<ExitCode> {
  let reply = first;
  const named = reply.run ? claimedRun(reply.run.id, claim) : "";
  if (!reply.run || commandEnded(reply.run.state)) return conclude(cli, client, reply, named, shown);
  if (reply.run.state === "waiting") announce(cli, reply.run, named, target, shown.saidYes);
  if (cli.tty && shown.wait) {
    cli.say(
      reply.run.state === "waiting"
        ? "Waiting. Ctrl-C takes it back."
        : "Running. Ctrl-C stops watching it, not the command.",
    );
  }
  const until = !shown.wait ? 0 : cli.tty ? Number.POSITIVE_INFINITY : Date.now() + cli.patienceMs;
  let misses = 0;
  while (reply.run && !commandEnded(reply.run.state)) {
    const left = until - Date.now();
    if (left <= 0) {
      if (shown.json) print(cli, { request: { ...reply.run, id: named } });
      cli.say(notNow(reply.run, named));
      return EXIT.waiting;
    }
    try {
      reply = await client.look(named, Math.min(MAX_COMMAND_WAIT_S, Math.max(1, Math.ceil(left / 1000))));
      misses = 0;
    } catch (error) {
      if (cli.interrupted.aborted) return stopped(cli, client, reply.run!, named);
      if (!isAway(error)) throw error;
      if (++misses >= TRIES) {
        cli.say(`Once Cortex answers again, go on with: ${BRAND.id} requests wait ${named}`);
        throw error;
      }
      await pause(cli.retryMs, cli.interrupted);
      if (cli.interrupted.aborted) return stopped(cli, client, reply.run!, named);
    }
  }
  return conclude(cli, client, reply, named, shown);
}

async function stopped(cli: Cli, client: Client, run: CommandRun, named: string): Promise<ExitCode> {
  if (run.state !== "waiting") {
    cli.say(notNow(run, named));
    return EXIT.interrupted;
  }
  try {
    await client.run({ command: "requests cancel", args: { id: run.id } }, { always: true });
    cli.say("Taken back. Nothing was changed.");
  } catch {
    cli.say(`Couldn't take it back. Do that with: ${BRAND.id} requests cancel ${run.id}`);
  }
  return EXIT.interrupted;
}
