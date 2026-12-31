import { randomBytes } from "node:crypto";
import {
  ACTIVE_COMMAND_LIMITS,
  BRAND,
  claimOf,
  COMMAND_ASK_MS,
  commandEnded,
  commandNamed,
  type Command,
  type CommandArgs,
  type CommandName,
  type CommandQuestion,
  type CommandReply,
  type CommandResult,
  type CommandRight,
  type CommandRun,
  type CommandRunState,
  type Requester,
  type RunCommandInput,
  withoutLogins,
  withoutRepositoryLogins,
} from "@repo/contracts";
import { z } from "zod";
import type { Boards, ReadableBoard } from "../boards/types.ts";
import type { CommandRunRecord } from "../db/repos/commandRuns.ts";
import type { ServerStore } from "../boards/store.ts";
import { AppError, notFound } from "../errors.ts";
import { messageOf, type Logger } from "../integrations/util.ts";
import { chooseBoard, findBoard, NAMELESS_TOOLS } from "../mcp/boardRouting.ts";
import type { PassedOnCall } from "../mcp/shared.ts";
import { sha256 } from "../services/access/credentials.ts";
import { asRequester } from "../services/requester.ts";
import type { Services } from "../services/types.ts";
import { actionOf } from "./actions/index.ts";
import { projectNamed, projectsNamed } from "./projects.ts";
import { refusedBoard } from "./refusedBoard.ts";
import { inCommands } from "./text.ts";
import type { CommandCaller, CommandFile, CommandOn } from "./types.ts";
import { inShort } from "./values.ts";

// The one way in for commands (docs/features/cli.md, ADR 0061): who may run what, the owner's yes and the record are
// here and nowhere else. `POST /api/commands` and a machine's ask both come through `run`.

/** How long a call waits for a command to end before it answers that it is still running. */
const ANSWER_WITHIN_MS = 20 * 1000;
/** The same for a caller that doesn't wait: long enough for a quick one to give its result all the same. */
const NOT_WAITING_MS = 1000;
/** What one that ended gave is kept this long, for a terminal that lost its connection. */
const KEEP_RESULT_MS = 24 * 60 * 60 * 1000;
const KEEP_RUNS_MS = 365 * 24 * 60 * 60 * 1000;
const KEEP_RUNS = 5000;
/** Longer results aren't kept: whoever waits for one gets it at once. */
const MAX_KEPT_RESULT = 200_000;
/** What is given only once waits this long for whoever asked: as long as a new key or a join code lasts unused. */
const KEEP_ONCE_MS = 10 * 60 * 1000;
/** How long the file a command gives can be fetched, once it is done. */
const KEEP_FILE_MS = 60 * 60 * 1000;
/** What the record keeps of a text or a list among the arguments. */
const MAX_KEPT_TEXT = 300;
const MAX_KEPT_ITEMS = 50;
/** What a notification has of a long value, before and after. */
const MAX_TOLD = 200;

export interface Commands {
  /** Runs one, or has it wait for the owner's yes. Throws what is wrong with it. */
  run(input: RunCommandInput, caller: CommandCaller): Promise<CommandReply>;
  /**
   * How a run is doing, once it changed or `waitMs` went by. NOT_FOUND for one this caller may not see. `gone`: nobody
   * reads the answer any more, so what is given only once stays for who looks next.
   */
  look(id: string, caller: CommandCaller, waitMs?: number, gone?: AbortSignal): Promise<CommandReply>;
  /** The file a command that is done gives, for whoever ran it. NOT_FOUND for anyone else, and once it is an hour old. */
  file(id: string, caller: CommandCaller): Promise<CommandFile>;
  /** The owner's yes or no, given at `by`. A yes runs what was asked, and this doesn't wait for it to end. */
  answer(id: string, yes: boolean, by: Requester): CommandRun;
  /** Takes back one that waits. NOT_FOUND for one this caller may not see. */
  cancel(id: string, caller: CommandCaller): CommandRun;
  /** Those that wait for a yes, oldest first: all of them for the board's pages, or those `caller` may see. */
  waiting(caller?: CommandCaller): CommandRun[];
  /** Newest first, of those `caller` may see. */
  history(
    filter: { limit: number; prefix?: string; state?: CommandRunState | null; asked?: boolean },
    caller: CommandCaller,
  ): CommandRun[];
  /** One with the texts its question was about, which the lists leave out. NOT_FOUND for one this caller may not see. */
  inFull(id: string, caller: CommandCaller): CommandRun;
  close(): void;
}

export interface CommandsDeps {
  store: Pick<ServerStore, "commandRuns" | "write" | "devicesChanged" | "devices">;
  boards: Boards;
  now: () => Date;
  log: Logger;
  /** Shorter in tests. */
  answerWithinMs?: number;
}

/** Eight letters and digits that are hard to take for one another, as it may be typed. */
const newId = (): string => {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  return [...randomBytes(8)].map((byte) => letters[byte % letters.length]).join("");
};

/** The arguments as the record keeps them: no login in a URL, and long texts and lists cut short, and seen to be. */
function cut(value: unknown): unknown {
  if (typeof value === "string") {
    const text = withoutLogins(value);
    return text.length > MAX_KEPT_TEXT ? `${text.slice(0, MAX_KEPT_TEXT)}…` : text;
  }
  if (Array.isArray(value)) {
    const kept = value.slice(0, MAX_KEPT_ITEMS).map(cut);
    return value.length > kept.length ? [...kept, `… and ${value.length - kept.length} more`] : kept;
  }
  if (value !== null && typeof value === "object") return cutArgs(value as Record<string, unknown>);
  return value;
}
const cutArgs = (args: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args).map(([name, value]) => [name, cut(value)]));

/** What an agent reads of a question about what its own command may not list without a yes. */
const privately = ({ always, yes }: CommandQuestion, command: string): CommandQuestion => ({
  title: `A yes to \`${command}\``,
  body: "What it is about is for the owner to read on the board.",
  facts: [],
  ...(always ? { always } : {}),
  yes,
});

/** The question as `reader` may read it: none is the owner, at the board. */
const questionFor = ({ question, command }: CommandRunRecord, reader?: CommandCaller): CommandQuestion | null =>
  question && reader?.agent && actionOf(command as CommandName)?.asksPrivately
    ? privately(question, command)
    : question;

const shown = (r: CommandRunRecord, reader?: CommandCaller): CommandRun => ({
  id: r.id,
  command: r.command,
  args: r.args,
  board: r.board,
  by: r.by,
  state: r.state,
  // Its texts can be long: they are for whoever is to answer, and for `history <id>`.
  question: withoutTexts(questionFor(r, reader), r.state !== "waiting"),
  createdAt: r.createdAt,
  expiresAt: r.expiresAt,
  answeredAt: r.answeredAt,
  answeredBy: r.answeredBy,
  endedAt: r.endedAt,
  error: r.error,
});

const withoutTexts = (question: CommandQuestion | null, without: boolean): CommandQuestion | null =>
  question && without ? { ...question, texts: undefined } : question;

/** What went wrong, as the record keeps it and a terminal shows it. */
const failureOf = (error: unknown): string =>
  withoutLogins(
    error instanceof AppError
      ? inCommands(error.message)
      : error instanceof z.ZodError
        ? issuesOf(error)
        : messageOf(error),
  );

const issuesOf = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");

const STRICTNESS: readonly CommandRight[] = ["anyone", "agentAsks", "alwaysAsks"];
const stricter = (a: CommandRight, b: CommandRight): CommandRight =>
  STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b;

/** Whether what takes this right, asked for by `caller`, waits for the owner's yes. */
export const needsYes = (right: CommandRight, caller: Pick<CommandCaller, "agent">): boolean =>
  right === "alwaysAsks" || (right === "agentAsks" && caller.agent);

/**
 * The credential whose agents' commands are all `caller` sees; undefined for the owner, who sees every one. An agent
 * hears only of its own: another's arguments and result may be about what it has nothing to do with.
 */
const seesOnly = (caller: CommandCaller): { deviceId: string | null } | undefined =>
  caller.agent ? { deviceId: caller.deviceId } : undefined;

const newClaim = (): string => randomBytes(16).toString("base64url");

const maySee = (record: CommandRunRecord, caller: CommandCaller): boolean => {
  const only = seesOnly(caller);
  return !only || (record.by.agent && record.deviceId === only.deviceId);
};

export function createCommands({ store, boards, now, log, answerWithinMs = ANSWER_WITHIN_MS }: CommandsDeps): Commands {
  const { commandRuns: runs } = store;
  let closed = false;
  let expiry: NodeJS.Timeout | undefined;
  const watching = new Map<string, Set<() => void>>();
  /** What a command gave that is too long to keep, for whoever waits for it now. */
  const long = new Map<string, CommandResult>();
  /** What a command gave with the key or code in it, until whoever asked has had it. Never written down. */
  const once = new Map<string, CommandResult>();

  /** A run changed: whoever waits for it looks again, and pages show who waits for a yes. */
  const changed = (id: string, asks: boolean): void => {
    for (const look of watching.get(id) ?? []) look();
    if (asks) store.devicesChanged();
  };

  const recordOf = (id: string): CommandRunRecord => {
    expire();
    const record = runs.get(claimOf(id).id.toLowerCase());
    if (!record) throw notFound("Request", id);
    return record;
  };

  const end = (
    record: CommandRunRecord,
    state: CommandRunState,
    {
      error = null,
      result = null,
      question = null,
    }: Partial<Pick<CommandRunRecord, "error" | "result" | "question">> = {},
  ): void => {
    if (closed) return;
    const at = now().toISOString();
    const kept = result && JSON.stringify(result).length > MAX_KEPT_RESULT ? null : result;
    if (result && !kept) {
      long.set(record.id, result);
      setTimeout(() => long.delete(record.id), COMMAND_ASK_MS).unref();
    }
    store.write(() => {
      runs.ended(record.id, { state, at, error, result: kept, question });
      runs.prune({
        resultsBefore: new Date(now().getTime() - KEEP_RESULT_MS).toISOString(),
        before: new Date(now().getTime() - KEEP_RUNS_MS).toISOString(),
        keep: KEEP_RUNS,
      });
    });
    changed(record.id, record.state === "waiting");
    if (record.state !== "waiting") return;
    const [board] = boards.readable();
    if (board) {
      letGo(record.command, record.settled as CommandArgs<CommandName>, onFor(board, callerOf(record), []));
    }
  };

  /** One that was to wait for a yes won't run: what was sent ahead for it goes. */
  const letGo = (command: string, args: CommandArgs<CommandName>, on: CommandOn): void => {
    try {
      actionOf(command as CommandName).unused?.(args, on);
    } catch (error) {
      log.warn(`[commands] couldn't clean up after ${command}: ${failureOf(error)}`);
    }
  };

  /** Ends the asks nobody answered in time, and looks again when the next one runs out. */
  function expire(): void {
    if (closed) return;
    clearTimeout(expiry);
    const at = now().toISOString();
    const waiting = runs.waiting();
    for (const record of waiting) if (record.expiresAt! <= at) end(record, "expired");
    const next = waiting.find((r) => r.expiresAt! > at);
    if (next) expiry = setTimeout(expire, Date.parse(next.expiresAt!) - now().getTime() + 50).unref();
  }

  /** The one board in use that has what is `named`. Null when none has, and refused when several do. */
  const boardWhere = (has: (services: Services) => boolean, named: readonly unknown[]): ReadableBoard | null => {
    const having = boards.readable().filter(({ archived, ctx }) => !archived && has(ctx.services));
    if (having.length > 1) {
      throw new AppError(
        "CONFLICT",
        `${having.map((b) => b.name).join(" and ")} each have ${named.join(", ")}. Name the board with --board`,
      );
    }
    return having[0] ?? null;
  };

  /** The board of the projects an automation is for, named as people do. Null when none are named, or no board has them. */
  const boardOfProjects = (projects: unknown): ReadableBoard | null => {
    if (!Array.isArray(projects) || projects.length === 0) return null;
    return boardWhere((services) => projects.every((p) => projectsNamed(services, String(p)).length > 0), projects);
  };

  const boardOf = (command: Command, input: RunCommandInput, args: Record<string, unknown>): ReadableBoard => {
    if (command.board === "none") {
      if (input.board !== undefined) {
        throw new AppError("VALIDATION", `\`${command.name}\` is about the whole server, so it takes no --board`);
      }
      const [any] = boards.readable();
      if (!any) throw new AppError("CONFLICT", "No board here can be opened");
      return any;
    }
    const action = actionOf(command.name as CommandName);
    const given = args as CommandArgs<CommandName>;
    const theirs =
      input.board === undefined
        ? (boardOfProjects(args.projects) ??
          (action.isOn
            ? boardWhere(
                (services) => action.isOn!(given, services),
                Object.values(args).filter((v) => typeof v === "string"),
              )
            : null))
        : null;
    const choice = theirs
      ? { board: theirs }
      : chooseBoard(
          boards,
          { name: command.name, args: { ...args, ...(input.board === undefined ? {} : { board: input.board }) } },
          // A draft or a suggestion that names no board is the default one's, where what it is about is read from.
          {
            writes: command.changes,
            nameless:
              (command.mcp !== null && NAMELESS_TOOLS.has(command.mcp.name)) ||
              (action.shared?.(given) ?? false) ||
              // No board has it, which the action says best.
              action.isOn !== undefined,
          },
        );
    if ("refused" in choice) throw refusedBoard(choice.refused);
    const refused = command.changes ? (choice.board.ctx.server?.readOnly() ?? null) : null;
    if (refused) throw new AppError("CONFLICT", refused);
    return choice.board;
  };

  /** `args` with the project named as people do, by its title or repository, given by its id. */
  const withProject = (input: RunCommandInput, args: Record<string, unknown>): Record<string, unknown> => {
    if (typeof args.projectId !== "string") return args;
    const named = args.projectId;
    let readable = boards.readable();
    if (input.board !== undefined) {
      const wanted = findBoard(boards, input.board);
      // One that is wrong is refused as the board is chosen.
      if (!wanted || "refused" in wanted) return args;
      readable = readable.filter((b) => b.id === wanted.id);
    }
    const on = (some: readonly ReadableBoard[]) =>
      some.flatMap((board) => projectsNamed(board.ctx.services, named).map((project) => ({ board, project })));
    const active = on(readable.filter((b) => !b.archived));
    const found = active.length > 0 ? active : on(readable);
    const [only] = found;
    if (!only) {
      const known = readable.filter((b) => !b.archived).flatMap((b) => b.ctx.services.projects.list());
      throw new AppError(
        "NOT_FOUND",
        `There is no project ${named}. There ${known.length === 1 ? "is" : "are"}: ${known.map((p) => p.title).join(", ") || "none"}`,
      );
    }
    const names = [...new Set(found.map(({ board }) => board.name))];
    if (names.length > 1) {
      throw new AppError(
        "CONFLICT",
        `${names.join(" and ")} each have a project ${named}. Name the board with --board`,
      );
    }
    if (found.length > 1) {
      const ids = found.map(({ project }) => project.id).join(", ");
      throw new AppError("VALIDATION", `${found.length} projects are called ${named}. Pass the id of one: ${ids}`);
    }
    return { ...args, projectId: only.project.id };
  };

  const callerOf = (record: CommandRunRecord): CommandCaller => ({
    agent: record.by.agent,
    name: record.by.name,
    requester: record.requester,
    deviceId: record.deviceId,
  });

  const onFor = (board: ReadableBoard, caller: CommandCaller, files: PassedOnCall["files"]): CommandOn => ({
    ctx: board.ctx,
    services: board.ctx.services,
    // What the owner does in a terminal is the owner's in the Logbook, as at the board.
    actor: () => (caller.agent ? caller.name : "user"),
    client: () => undefined,
    caller,
    over: "cli",
    files,
  });

  /** Tells the owner what an agent did with their word, which no switch of theirs keeps quiet (ADR 0056). */
  const tellOfYes = ({ id, by, question }: CommandRunRecord, { services }: CommandOn): void => {
    if (!question) return;
    const facts = question.facts.map(({ label, value }) => `${label}: ${value}`);
    // Too long to be read here in full: the record has the whole of it.
    const texts = (question.texts ?? []).map(
      ({ label, before, after }) => `${label}: ${inShort(before, MAX_TOLD)} → ${inShort(after, MAX_TOLD)}`,
    );
    const did = [...facts, ...texts];
    // The bell shows four short lines on a phone, so what to do about it, and where all of it is, comes before what it was.
    const undo = `If you didn't say so, change it back${did.length > 0 ? `: \`${BRAND.id} history ${id}\` has what it was` : ""}.`;
    services.notifications.notify({
      kind: "yes_passed_on",
      taskId: null,
      title: `Done with your yes: ${question.yes}`,
      body: `Passed on by ${by.name}. ${undo} ${question.title} ${did.join(". ")}`.trim(),
      dedupeKey: `yes_passed_on:${id}`,
    });
  };

  /** Runs one that is on the record, and puts down how it ended. */
  const execute = async (
    record: CommandRunRecord & { passedOn?: boolean },
    args: CommandArgs<CommandName>,
    on: CommandOn,
    requester: Requester,
  ): Promise<void> => {
    const action = actionOf(record.command as CommandName);
    try {
      const { data, result, kept } = await asRequester(requester, async () => {
        const given = await action.run(args, on);
        const resultOf = (some: unknown): CommandResult => ({ data: some, text: action.text(some, on) });
        return { data: given, result: resultOf(given), kept: action.kept ? resultOf(action.kept(given)) : null };
      });
      const question =
        record.question && action.did
          ? { ...record.question, texts: undefined, ...action.did(data, on) }
          : record.question;
      if (record.passedOn) tellOfYes({ ...record, question }, on);
      if (kept) {
        once.set(record.id, result);
        setTimeout(() => once.delete(record.id), KEEP_ONCE_MS).unref();
      }
      end(record, "done", { result: kept ?? result, question });
    } catch (error) {
      if (!(error instanceof AppError)) log.warn(`[commands] ${record.command} failed: ${failureOf(error)}`);
      end(record, "failed", { error: failureOf(error) });
    }
  };

  /** Agents on a computer share its credential, so an agent that ran something that gives a secret also shows its claim. */
  const askedBy = (record: CommandRunRecord, caller: CommandCaller): boolean =>
    caller.agent === record.by.agent &&
    caller.deviceId === record.deviceId &&
    (!caller.agent || (caller.claim !== undefined && sha256(caller.claim) === record.claimHash));

  /** What only whoever asked is given, and that once: another terminal, or the same one later, gets what was kept. */
  const takeOnce = (record: CommandRunRecord, caller: CommandCaller): CommandResult | null => {
    const result = once.get(record.id);
    if (!result || !askedBy(record, caller)) return null;
    once.delete(record.id);
    return result;
  };

  const replyOf = (record: CommandRunRecord, caller: CommandCaller, gone?: AbortSignal): CommandReply => ({
    run: shown(record, caller),
    result: (gone?.aborted ? null : takeOnce(record, caller)) ?? long.get(record.id) ?? record.result,
  });

  /** Until the run is in another state than `from`, `ms` went by, or whoever waits is `gone`. */
  const settled = async (
    id: string,
    from: CommandRunState,
    ms: number,
    gone?: AbortSignal,
  ): Promise<CommandRunRecord> => {
    const until = Date.now() + ms;
    for (;;) {
      const record = runs.get(id)!;
      const left = until - Date.now();
      if (closed || gone?.aborted || record.state !== from || left <= 0) return record;
      await new Promise<void>((resolve) => {
        const looks = watching.get(id) ?? new Set();
        watching.set(id, looks);
        const done = () => {
          clearTimeout(timer);
          gone?.removeEventListener("abort", done);
          looks.delete(done);
          if (looks.size === 0) watching.delete(id);
          resolve();
        };
        const timer = setTimeout(done, left);
        looks.add(done);
        gone?.addEventListener("abort", done);
      });
      if (closed) return record;
    }
  };

  const refuseTooMany = (caller: CommandCaller): void => {
    const waiting = runs.waiting();
    const own = waiting.filter((r) => r.deviceId === caller.deviceId);
    if (own.length >= ACTIVE_COMMAND_LIMITS.waitingPerDevice || waiting.length >= ACTIVE_COMMAND_LIMITS.waiting) {
      throw new AppError(
        "CONFLICT",
        "Too many commands wait for a yes already. Have them answered on the board, or take some back with `requests cancel`",
      );
    }
  };

  // What a stop of the server cut off never tells how it ended.
  for (const record of runs.running()) end(record, "failed", { error: "Cortex restarted while this ran" });
  expire();

  const start = async (input: RunCommandInput, caller: CommandCaller): Promise<CommandReply> => {
    const command = commandNamed(input.command);
    if (!command || command.runs !== "cortex" || !command.cli) {
      throw new AppError(
        "NOT_FOUND",
        `Cortex has no command \`${input.command}\`. If your command line is newer than Cortex, update Cortex first`,
      );
    }
    const parsed = z.strictObject(command.input).safeParse(input.args);
    if (!parsed.success) throw new AppError("VALIDATION", issuesOf(parsed.error));
    const named = withProject(input, withoutRepositoryLogins(parsed.data));
    const board = boardOf(command, input, named);
    // Where a task is moved to is on its own board.
    const given = (
      typeof named.moveToProjectId === "string"
        ? { ...named, moveToProjectId: projectNamed(board.ctx.services, named.moveToProjectId).id }
        : named
    ) as CommandArgs<CommandName>;
    const files = (input.files ?? []).map((f) => ({ ...f, bytes: new Uint8Array(Buffer.from(f.data, "base64")) }));
    const on = onFor(board, caller, files);
    const action = actionOf(command.name);
    if (caller.losesClaims && (action.kept || action.file)) {
      throw new AppError(
        "CONFLICT",
        `The runner on this machine is too old for \`${command.name}\`: what it gives would never get here. Update the runner first`,
      );
    }
    const args = action.prepare ? await asRequester(caller.requester, async () => action.prepare!(given, on)) : given;

    const right = stricter(command.right, action.right?.(args, on) ?? "anyone");
    const asks = needsYes(right, caller);
    // What only reads is put on the record when it waits for a yes, which is what the record is for then.
    if (!command.changes && !asks && !action.file) {
      const result = await asRequester(caller.requester, async () => {
        const data = await action.run(args, on);
        return { data, text: action.text(data, on) };
      });
      return { run: null, result };
    }

    // By the machine's credential as it is now (ADR 0056), and never for what waits for a yes whoever asks.
    const passedOn =
      asks &&
      right === "agentAsks" &&
      command.spokenYes === true &&
      input.saidYes === true &&
      caller.deviceId !== null &&
      on.services.devices.passesOnYes(caller.deviceId);
    const waits = asks && !passedOn;
    let asked: CommandQuestion | null;
    try {
      if (waits) refuseTooMany(caller);
      asked = asks ? await action.ask!(args, on) : null;
      // Again, as others may have come while the question was made. Nothing comes between this and its place on the record.
      if (waits) refuseTooMany(caller);
    } catch (error) {
      if (waits) letGo(command.name, args, on);
      throw error;
    }
    const question = asked && right === "alwaysAsks" ? { ...asked, always: true } : asked;
    const createdAt = now();
    const claim = caller.agent && (action.kept || action.file) ? newClaim() : undefined;
    const asker = { ...caller, claim };
    const answered = (current: CommandRunRecord): CommandReply => ({
      ...replyOf(current, asker),
      ...(claim ? { claim } : {}),
    });
    const record: CommandRunRecord = {
      id: newId(),
      command: command.name,
      args: cutArgs(given),
      settled: args,
      board: command.board === "none" ? null : { id: board.id, name: board.name },
      by: { agent: caller.agent, name: caller.name },
      deviceId: caller.deviceId,
      claimHash: claim ? sha256(claim) : null,
      requester: caller.requester,
      state: waits ? "waiting" : "running",
      question,
      createdAt: createdAt.toISOString(),
      expiresAt: waits ? new Date(createdAt.getTime() + COMMAND_ASK_MS).toISOString() : null,
      answeredAt: passedOn ? createdAt.toISOString() : null,
      answeredBy: passedOn ? `you, passed on by ${caller.name}` : null,
      endedAt: null,
      error: null,
      result: null,
    };
    store.write(() => runs.add(record));
    if (waits) {
      expire();
      changed(record.id, true);
      return answered(record);
    }
    void execute({ ...record, passedOn }, args, on, caller.requester);
    const answerWithin = input.wait === false ? Math.min(NOT_WAITING_MS, answerWithinMs) : answerWithinMs;
    return answered(await settled(record.id, "running", answerWithin));
  };

  return {
    async run(input, caller) {
      try {
        return await start(input, caller);
      } catch (error) {
        if (error instanceof AppError) error.message = failureOf(error);
        throw error;
      }
    },

    async look(id, caller, waitMs = 0, gone) {
      const record = recordOf(id);
      if (!maySee(record, caller)) throw notFound("Request", id);
      const latest = commandEnded(record.state) ? record : await settled(record.id, record.state, waitMs, gone);
      return replyOf(latest, caller, gone);
    },

    async file(id, caller) {
      const record = recordOf(id);
      const action = actionOf(record.command as CommandName);
      if (!action.file || !maySee(record, caller)) throw notFound("File of request", record.id);
      if (!askedBy(record, caller)) {
        throw new AppError(
          "NOT_FOUND",
          `Only ${record.by.name}, who ran this, can fetch its file${caller.agent ? ", with the longer id that its command printed" : ""}`,
        );
      }
      if (record.state !== "done") {
        throw new AppError("CONFLICT", "This request has no file: it isn't done");
      }
      if (now().getTime() - Date.parse(record.endedAt!) > KEEP_FILE_MS) {
        throw new AppError("NOT_FOUND", "The file of this request was kept for an hour, which is over. Run it again");
      }
      const [board] = boards.readable();
      if (!board) throw new AppError("CONFLICT", "No board here can be opened");
      const given = long.get(record.id) ?? record.result;
      if (!given) throw notFound("File of request", record.id);
      return asRequester(caller.requester, async () => action.file!(given.data, onFor(board, caller, [])));
    },

    answer(id, yes, by) {
      const record = recordOf(id);
      if (record.state !== "waiting") {
        const how =
          record.state === "expired" ? "ran out" : record.state === "cancelled" ? "was taken back" : "was answered";
        throw new AppError("CONFLICT", `This request ${how} already`);
      }
      const answeredBy = by.name ?? "the board";
      const at = now().toISOString();
      if (!yes) {
        store.write(() => runs.answered(record.id, "refused", at, answeredBy));
        end(record, "refused");
        return shown(runs.get(record.id)!);
      }
      const device = record.deviceId === null ? null : store.devices.get(record.deviceId);
      if (record.deviceId !== null && (!device || (device.expiresAt !== null && device.expiresAt <= at))) {
        end(record, "cancelled");
        throw new AppError("CONFLICT", `The key of ${record.by.name} was ended since, so this wasn't run`);
      }
      const board = record.board ? boards.readable().find((b) => b.id === record.board!.id) : boards.readable()[0];
      if (!board) {
        end(record, "failed", { error: "The board can't be opened any more" });
        throw new AppError("CONFLICT", "The board this was for can't be opened any more");
      }
      store.write(() => runs.answered(record.id, "running", at, answeredBy));
      changed(record.id, true);
      const args = record.settled as CommandArgs<CommandName>;
      // The owner's own from here on: it is their yes that runs it.
      void execute({ ...record, state: "running" }, args, onFor(board, callerOf(record), []), by);
      return shown(runs.get(record.id)!);
    },

    cancel(id, caller) {
      const record = recordOf(id);
      if (!maySee(record, caller)) throw notFound("Request", id);
      if (record.state !== "waiting") throw new AppError("CONFLICT", "This request doesn't wait for a yes any more");
      end(record, "cancelled");
      return shown(runs.get(record.id)!, caller);
    },

    waiting(caller) {
      expire();
      return runs
        .waiting()
        .filter((record) => !caller || maySee(record, caller))
        .map((record) => shown(record, caller));
    },

    history(filter, caller) {
      expire();
      return runs.latest({ ...filter, only: seesOnly(caller) }).map((record) => shown(record, caller));
    },

    inFull(id, caller) {
      const record = recordOf(id);
      if (!maySee(record, caller)) throw notFound("Request", id);
      return { ...shown(record), question: questionFor(record, caller) };
    },

    close() {
      closed = true;
      clearTimeout(expiry);
      once.clear();
      for (const looks of watching.values()) for (const look of looks) look();
    },
  };
}
