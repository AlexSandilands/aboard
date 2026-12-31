import { SailLimits, taskLabel, type SailMachine } from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { ago, columns, commandWord, lines, plural } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { serverOf } from "./server.ts";

export interface SailRunning {
  board: string;
  automation: string;
  /** `#42`, or null for work that belongs to no task. */
  task: string | null;
  title: string | null;
  machine: string | null;
  status: string;
  startedAt: string | null;
}

/** What Sail has going on every board that runs. */
export function sailRunning(on: CommandOn): SailRunning[] {
  return serverOf(on)
    .boards.readable()
    .filter((b) => !b.archived)
    .flatMap(({ name: board, ctx: { services } }) => {
      const titles = new Map(services.sail.automations().map((a) => [a.key, a.title]));
      return services.sail.status().active.map((run): SailRunning => {
        const task = run.taskId ? services.tasks.summary(run.taskId) : null;
        return {
          board,
          automation: titles.get(run.automation) ?? run.automation,
          task: task && taskLabel(task),
          title: task?.title ?? null,
          machine: run.machine?.name ?? null,
          status: run.status,
          startedAt: run.startedAt,
        };
      });
    });
}

const machinesOf = (on: CommandOn): SailMachine[] => on.ctx.integrations.sailSync.machines();

function machineNamed(on: CommandOn, named: string): SailMachine {
  const machines = machinesOf(on);
  const found = machines.find((m) => m.id === named.trim() || m.name.toLowerCase() === named.trim().toLowerCase());
  if (!found) {
    const known = machines.map((m) => m.name).join(", ") || "none";
    throw new AppError("NOT_FOUND", `No machine is called ${named}. Connected to Cortex: ${known}`);
  }
  return found;
}

interface Limits {
  /** What each machine without a limit of its own follows. */
  each: number;
  machines: Array<{ name: string; max: number; own: boolean }>;
}

const limitsNow = (on: CommandOn): Limits => ({
  each: on.services.sail.engine().maxConcurrent,
  machines: machinesOf(on).map((m) => ({
    name: m.name,
    max: m.limits.maxConcurrent,
    own: m.ownLimits.includes("maxConcurrent"),
  })),
});

const limitsText = ({ each, machines }: Limits): string =>
  lines(
    `${plural(each, "agent")} at once on each machine.`,
    ...machines.filter((m) => m.own).map((m) => `${m.name}: ${m.max}, its own limit.`),
  );

export const sailActions = [
  action("sail status", {
    run: (_args, on) => ({
      paused: on.services.sail.status().paused,
      limits: limitsNow(on),
      running: sailRunning(on),
    }),
    text: ({ paused, limits, running }, on) =>
      lines(
        paused
          ? `Sail is paused: it starts nothing new. ${commandWord(on, "sail resume")} lets it go on.`
          : "Sail is on.",
        limitsText(limits),
        running.length === 0 ? "Nothing runs now." : `Running now: ${running.length}`,
        running.length > 0 &&
          columns(
            running.map((r) => [
              `  ${r.automation}`,
              r.board,
              r.machine ?? "",
              r.startedAt ? `since ${ago(r.startedAt)}` : r.status,
              r.task ? `${r.task} ${r.title}` : "",
            ]),
          ),
      ),
  }),

  action("sail pause", {
    run: (_args, on) => {
      on.services.sail.setPaused(true);
      return { paused: true, running: sailRunning(on).length };
    },
    text: ({ running }) =>
      lines(
        "Sail is paused: it starts nothing new on any board.",
        running > 0 && `${plural(running, "run")} already going will finish.`,
      ),
  }),

  action("sail resume", {
    ask: () => ({
      title: "Let Sail start work again?",
      body: "It is paused now. It goes on with everything that is switched on, on every board.",
      facts: [],
      yes: "Resume Sail",
    }),
    prepare: (args, on) => {
      if (!on.services.sail.status().paused) throw new AppError("CONFLICT", "Sail isn't paused");
      return args;
    },
    run: (_args, on) => ({ paused: on.services.sail.setPaused(false).paused }),
    text: () => "Sail goes on.",
  }),

  action("sail limits", {
    prepare: (args, on) => {
      if (args.max === "default") {
        if (!args.machine)
          throw new AppError(
            "VALIDATION",
            `"default" is for one machine: name it${on.over === "cli" ? " with --machine" : ""}`,
          );
      } else if (!SailLimits.shape.maxConcurrent.safeParse(Number(args.max)).success) {
        const { minValue, maxValue } = SailLimits.shape.maxConcurrent;
        throw new AppError("VALIDATION", `The limit is a number from ${minValue} to ${maxValue}`);
      }
      return args.machine ? { ...args, machine: machineNamed(on, args.machine).id } : args;
    },
    ask: ({ max, machine }, on) => {
      const { each } = limitsNow(on);
      const on1 = machine ? machineNamed(on, machine) : null;
      return {
        title: on1
          ? max === "default"
            ? `Let ${on1.name} follow the limit of the others?`
            : `Let ${plural(Number(max), "agent")} run at once on ${on1.name}?`
          : `Let ${plural(Number(max), "agent")} run at once on each machine?`,
        body: "It takes effect at once, for every board. Agents that are at work go on.",
        facts: [
          { label: "Now", value: String(on1 ? on1.limits.maxConcurrent : each) },
          { label: "Then", value: max === "default" ? String(each) : max },
        ],
        yes: "Change limit",
      };
    },
    run: ({ max, machine }, on) => {
      const { sail } = on.services;
      if (machine) {
        sail.setMachineLimits(machine, max === "default" ? { reset: true } : { maxConcurrent: Number(max) });
      } else sail.updateEngine({ maxConcurrent: Number(max) });
      return limitsNow(on);
    },
    text: limitsText,
  }),
];
