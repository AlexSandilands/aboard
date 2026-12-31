import { BRAND, commandNamed, type CommandRun, taskLabel, typedCommand } from "@repo/contracts";
import { boardUrlOf } from "../../config.ts";
import { AppError } from "../../errors.ts";
import { ago, columns, facts, inTime, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { sailRunning } from "./sail.ts";
import { serverOf } from "./server.ts";

/** Of each board, this many tasks that need the owner are named. */
const NAMED = 5;

const addressOf = (on: CommandOn): string => boardUrlOf({ ...on.ctx.config, pagePath: () => "" });

const DEVICE_KINDS = {
  browser: "this computer, which is trusted",
  cli: "a computer's command line",
  client: "an agent's credential",
  connector: "a connected app",
  runner: "a machine",
} as const;

const STATES = {
  waiting: "waits for a yes",
  running: "running",
  done: "done",
  failed: "failed",
  refused: "refused",
  expired: "not answered in time",
  cancelled: "taken back",
} as const satisfies Record<CommandRun["state"], string>;

/** The command as it was typed, near enough to know it again. One from another version may not be on the list. */
function typed({ command, args }: CommandRun): string {
  const known = commandNamed(command);
  const all = known ? typedCommand(known, args) : command;
  return all.length > 80 ? `${all.slice(0, 79)}…` : all;
}

const runRow = (run: CommandRun): string[] => [
  run.id,
  ago(run.createdAt),
  run.by.name,
  run.state === "waiting" && run.expiresAt ? `${STATES.waiting}, runs out ${inTime(run.expiresAt)}` : STATES[run.state],
  run.error ? `${typed(run)}: ${run.error.split("\n")[0]}` : typed(run),
];

/** One with all that was asked: what a setting was before is read here, to change it back. */
const runText = (run: CommandRun): string =>
  lines(
    typed(run),
    facts([
      ["Id", run.id],
      ["Run by", `${run.by.name}, ${ago(run.createdAt)}`],
      ["State", STATES[run.state]],
      ["Answered by", run.answeredBy],
      ["Board", run.board?.name],
      ["Error", run.error],
    ]),
    run.question && `\n${run.question.title}`,
    run.question && facts(run.question.facts.map(({ label, value }) => [label, value])),
    ...(run.question?.texts ?? []).map(({ label, before, after }) =>
      lines(before !== null && `\n${label}, before:\n${before}`, `\n${label}, after:\n${after}`),
    ),
  );

export const startActions = [
  action("whoami", {
    run: (_args, on) => {
      const { caller, services, ctx } = on;
      const device = services.devices.list().find((d) => d.id === caller.deviceId) ?? null;
      return {
        server: addressOf(on),
        version: BRAND.version,
        signIn: ctx.config.signIn?.provider.kind ?? null,
        name: caller.name,
        agent: caller.agent,
        device: device && {
          id: device.id,
          kind: device.kind,
          name: device.name,
          createdAt: device.createdAt,
          expiresAt: device.expiresAt,
        },
      };
    },
    text: (me) =>
      facts([
        ["Cortex", `${me.server} (v${me.version})`],
        ["Signed in as", me.name],
        ["Rights", me.agent ? "an agent's: some commands wait for a yes on the board" : "yours"],
        [
          "Key",
          me.device
            ? `${DEVICE_KINDS[me.device.kind]}, made ${ago(me.device.createdAt)}`
            : "none needed on this computer",
        ],
        ["Key ends", me.device?.expiresAt && me.device.kind === "cli" && `${inTime(me.device.expiresAt)} without use`],
      ]),
  }),

  action("status", {
    run: async (_args, on) => {
      const server = serverOf(on);
      const { ctx, services } = on;
      const boards = server.boards
        .readable()
        .filter((b) => !b.archived)
        .map(({ id, name, ctx: { services: its } }) => {
          const tasks = its.board.snapshot().tasks.filter((t) => !t.archivedAt);
          const flagged = tasks.filter((t) => t.attention.length > 0);
          return {
            id,
            name,
            inProgress: tasks.filter((t) => t.kind !== "epic" && t.status === "in_progress").length,
            inReview: tasks.filter((t) => t.kind !== "epic" && t.status === "review").length,
            needsYou: flagged.map((t) => ({
              task: taskLabel(t),
              title: t.title,
              why: t.attention.map((a) => a.message).join("; "),
            })),
          };
        });
      const failed = server.boards
        .all()
        .flatMap((b) => (b.state === "failed" ? [{ name: b.name, error: b.error }] : []));
      const backup = server.backup()?.view() ?? null;
      const check = server.updates()?.state() ?? null;
      return {
        server: addressOf(on),
        version: BRAND.version,
        newVersion: check?.release?.version ?? null,
        boards,
        failedBoards: failed,
        machines: ctx.integrations.fleet.list().machines.map((m) => ({
          name: m.name,
          online: m.connection === "connected",
          error: m.error,
          agentsAtWork: m.agentsAtWork,
          lastSeenAt: m.lastSeenAt,
        })),
        sail: { paused: services.sail.status().paused, running: sailRunning(on).length },
        backup: backup && {
          repository: backup.repository?.name ?? null,
          bucket: backup.bucket?.name ?? null,
          lastSuccessAt: backup.status.lastSuccessAt,
          lastError: backup.status.lastError ?? backup.bucket?.database.error ?? null,
          held: backup.repository?.held != null,
        },
        requests: server.commands().waiting(on.caller).length,
      };
    },
    text: (s) => {
      const saved = s.backup;
      return lines(
        `Cortex v${s.version} at ${s.server}${s.newVersion ? `. v${s.newVersion} is out: \`cortex version\`` : ""}`,
        "",
        "Boards",
        columns(
          s.boards.map((b) => [
            `  ${b.name}`,
            `${b.inProgress} in progress`,
            `${b.inReview} in review`,
            `${b.needsYou.length} need you`,
          ]),
        ),
        ...s.failedBoards.map((b) => `  ${b.name} can't be opened: ${b.error}`),
        "",
        "Machines",
        s.machines.length === 0
          ? "  none"
          : columns(
              s.machines.map((m) => [
                `  ${m.name}`,
                m.online ? "online" : "offline",
                m.online
                  ? m.agentsAtWork === null
                    ? ""
                    : `${plural(m.agentsAtWork, "agent")} at work`
                  : m.lastSeenAt
                    ? `last seen ${ago(m.lastSeenAt)}`
                    : (m.error ?? ""),
              ]),
            ),
        "",
        facts([
          ["Sail", `${s.sail.paused ? "paused" : "on"}, ${plural(s.sail.running, "run")} going`],
          [
            "Backup",
            !saved || (!saved.repository && !saved.bucket)
              ? "none"
              : saved.held
                ? "held: `backup status`"
                : saved.lastError
                  ? "failing: `backup status`"
                  : saved.repository
                    ? `${saved.repository}, ${saved.lastSuccessAt ? ago(saved.lastSuccessAt) : "none yet"}`
                    : `bucket ${saved.bucket}`,
          ],
          ["Requests", s.requests > 0 && `${s.requests} waiting for a yes: \`requests list\``],
        ]),
        s.boards.some((b) => b.needsYou.length > 0) && "\nNeeds you",
        ...s.boards.flatMap((b) => [
          ...b.needsYou.slice(0, NAMED).map((t) => `  ${b.name} ${t.task} ${t.title}: ${t.why}`),
          ...(b.needsYou.length > NAMED ? [`  ${b.name}: ${b.needsYou.length - NAMED} more`] : []),
        ]),
      );
    },
  }),

  action("requests list", {
    run: ({ all }, on) => {
      const commands = serverOf(on).commands();
      const lately = all ? commands.history({ limit: 20, asked: true }, on.caller) : [];
      return { requests: [...commands.waiting(on.caller), ...lately] };
    },
    text: ({ requests }) => (requests.length === 0 ? "Nothing waits for a yes." : columns(requests.map(runRow))),
  }),

  action("requests cancel", {
    run: ({ id }, on) => serverOf(on).commands().cancel(id, on.caller),
    text: (run) => `Took back ${run.id}: ${typed(run)}`,
  }),

  action("history", {
    run: ({ id, limit, command, state }, on) => {
      const commands = serverOf(on).commands();
      if (id !== undefined) {
        if (limit ?? command ?? state)
          throw new AppError("VALIDATION", "Name a command, or say which to list, not both");
        return { runs: [commands.inFull(id, on.caller)], one: true as const };
      }
      return {
        runs: commands.history(
          { limit: limit ?? 20, ...(command ? { prefix: command } : {}), ...(state ? { state } : {}) },
          on.caller,
        ),
      };
    },
    text: ({ runs, one = false }) =>
      one ? runText(runs[0]!) : runs.length === 0 ? "No command has changed anything yet." : columns(runs.map(runRow)),
  }),
];
