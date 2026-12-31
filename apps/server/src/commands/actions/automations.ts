import {
  automationRequestPath,
  awaitsFirstYes,
  boardsNamed,
  CHOOSE_A_MACHINE,
  customAutomationId,
  customAutomationKey,
  describeCustomTrigger,
  folderLeftOut,
  NO_REPOSITORY,
  requestProjectTitle,
  type AutomationRequest,
  type CommandArgs,
  type CustomAutomation,
  type CustomDefinition,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { machineArgs } from "../../mcp/machineNames.ts";
import { boardUrl } from "../../mcp/shared.ts";
import { skillOnPage } from "../../services/automationRequests.ts";
import { projectNamed } from "../projects.ts";
import { toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";

// Custom automations on a board in the cloud (docs/features/cortex.md#automations-agents-write). An agent writes them
// and they stay off until the owner's yes: on the page, spoken to their connector, or to `automations approve`.

export function customOf({ services, over }: CommandOn, ref: string): CustomAutomation {
  const id = customAutomationId(ref) ?? ref;
  const named = ref.toLowerCase();
  const found = services.customAutomations.list().find((c) => c.id === id || c.name.toLowerCase() === named);
  if (found) return found;
  const lists = over === "cli" ? "`automations show` lists them" : "get_automation with no argument lists them.";
  throw new AppError("NOT_FOUND", `No custom automation "${ref}". ${lists}`);
}

/** A definition with what runs set apart from it, as it is written. */
export function definitionParts(definition: Pick<CustomDefinition, "name" | "trigger" | "filters" | "action">): {
  json: string;
  texts: Array<[label: string, text: string]>;
} {
  const { name, trigger, filters, action: does } = definition;
  const texts: Array<[string, string]> = [];
  const apart = (label: string, text: string): string => {
    texts.push([label, text]);
    return `(the ${label} below)`;
  };
  const written =
    does.kind === "agent"
      ? {
          ...does,
          prompt: apart("prompt", does.prompt),
          check: does.check ? { ...does.check, body: apart("check script", does.check.body) } : does.check,
        }
      : does.kind === "shell"
        ? { ...does, command: apart("command", does.command) }
        : { ...does, body: apart("script", does.body) };
  return { json: JSON.stringify({ name, trigger, filters, action: written }, null, 2), texts };
}

/** A definition in full, which can be read and sent back unchanged. */
function definitionText(definition: CustomDefinition): string[] {
  const { json, texts } = definitionParts(definition);
  return [json, ...texts.flatMap(([label, text]) => [`--- ${label} ---`, text, `--- end of ${label} ---`])];
}

const machineText = ({ noRepository, leftOut, machineName }: AutomationRequest["projects"][number]): string => {
  if (noRepository) return NO_REPOSITORY;
  if (!machineName) return `no machine (${CHOOSE_A_MACHINE}: it waits until the user does)`;
  return leftOut ? `${folderLeftOut(machineName)}, so nothing runs there` : `on ${machineName}`;
};

const whereText = (request: AutomationRequest): string[] => {
  const scheduled = request.next.trigger.kind === "schedule";
  const lines = request.projects.map((p) => `- ${requestProjectTitle(p)}: ${machineText(p)}`);
  return [
    request.everywhere ? "Runs in every project, ones added later too:" : "Runs in:",
    ...(lines.length > 0 ? lines : [request.boards.length > 0 ? "- no project of this board" : "- no project"]),
    ...(request.boards.length > 0 ? [`- projects of ${boardsNamed(request.boards)}`] : []),
    ...(scheduled ? [] : ["A task that is set to a machine, or is on one, has it run there instead."]),
  ];
};

export const runsText = (definition: Pick<CustomDefinition, "action">): string => {
  const { action: does } = definition;
  if (does.kind === "shell") return "It runs a command on the user's machine, as them.";
  if (does.kind === "script") return "It runs a script on the user's machine, as them.";
  return does.check
    ? "It runs a script on the user's machine, as them, which decides whether to start an agent there."
    : "It starts an agent on the user's machine.";
};

/** The same, said to the one whose machine it is. */
export const runsOnYours = (definition: Pick<CustomDefinition, "action">): string =>
  runsText(definition).replace("the user's machine, as them", "your machine, as you").replace("the user's", "your");

const pageOf = ({ ctx }: CommandOn, id: string): string => `${boardUrl(ctx)}${automationRequestPath(id)}`;

/** How the one who reads it can have the yes to it given. */
function yesText(request: AutomationRequest, on: CommandOn): string {
  const { over, app } = on;
  if (request.refusal) return `No yes to it is taken now: ${request.refusal}.`;
  const key = customAutomationKey(request.automationId);
  if (over === "cli") {
    return request.skill
      ? `Say yes to it on its page on the board, as it brings a skill.`
      : `${toType(on, `automations approve ${key}`)} asks for the yes on the board.`;
  }
  if (app) {
    return request.skill
      ? `${skillOnPage(request.skill.name)}: approve_automation can't take it.`
      : `Once the user has said yes to exactly this: approve_automation(automation: "${key}", version: "${request.version}").`;
  }
  return request.skill
    ? "Only the user says yes, on its page on the board, as it brings a skill: there is no tool for you to do it."
    : "Only the user says yes, on its page on the board or to their connector: there is no tool for you to do it.";
}

function requestText(request: AutomationRequest, on: CommandOn): string[] {
  const name = request.current.name;
  const by = request.by
    ? ` Asked by ${request.by.name ?? "an agent"}, ${request.at?.slice(0, 16).replace("T", " ")} UTC.`
    : "";
  const head =
    request.kind === "change"
      ? `A change to "${name}" waits for the user's yes.${by} Until then it stays as it is.`
      : `"${name}" is off.${request.refusal ? "" : " The user's yes switches it on."}${by}`;
  return [
    on.over === "cli" ? head.replaceAll("the user's yes", "your yes").replace("The user's yes", "Your yes") : head,
    ...(request.note ? [`Note: ${request.note}`] : []),
    ...(request.skill
      ? [`It brings the skill "${request.skill.name}", kept in the board's skills once the user says yes.`]
      : []),
    `When: ${describeCustomTrigger(request.next.trigger)}. ${runsText(request.next)}`,
    ...whereText(request),
    yesText(request, on),
    `Its page: ${pageOf(on, request.automationId)}`,
  ];
}

interface ShownAutomation {
  key: string;
  name: string;
  /** `waiting`: it is off, and has never had a yes. */
  state: "waiting" | "on" | "preview" | "off";
  /** The other boards whose projects have it on, by their own switches, which this board can't change. */
  elsewhere: Array<{ board: Parameters<typeof boardsNamed>[0][number]; preview: boolean }>;
  /** A change to it waits for a yes. */
  changeWaits: boolean;
  automation: CustomAutomation;
}

function shown({ services }: CommandOn, custom: CustomAutomation): ShownAutomation {
  const key = customAutomationKey(custom.id);
  const everywhere = services.sail.modes().find((m) => m.scopeKind === "board" && m.automation === key)?.mode;
  const own = services.sail.ownOn().get(key);
  return {
    key,
    name: custom.name,
    state: awaitsFirstYes(custom)
      ? "waiting"
      : everywhere === "on" || own?.preview === false
        ? "on"
        : everywhere === "preview" || own
          ? "preview"
          : "off",
    elsewhere: services.sail
      .elsewhere()
      .filter((e) => e.automation === key)
      .map(({ board, preview }) => ({ board, preview })),
    changeWaits: Boolean(custom.proposal?.definition),
    automation: custom,
  };
}

/** One line of the list: what it is, whether it is on, and what waits. */
function listLine({ key, name, state, elsewhere, changeWaits, automation }: ShownAutomation): string {
  const states = {
    waiting: "off, waiting for the user's first yes",
    on: "on",
    preview: "in Preview: it records what it would do",
    off: "off",
  };
  const there =
    elsewhere.length > 0
      ? `; ${elsewhere.every((e) => e.preview) ? "in Preview" : "on"} in projects of ${boardsNamed(elsewhere.map((e) => e.board))}`
      : "";
  const change = changeWaits ? "; a change to it waits for the user's yes" : "";
  return `- ${name} (${key}): ${describeCustomTrigger(automation.trigger)}; ${states[state]}${there}${change}`;
}

type ApproveAsked = CommandArgs<"automations approve"> & { version: string };

export const automationActions = [
  action("automations show", {
    run: ({ automation }, on) => {
      const { services } = on;
      if (!automation) {
        return { automations: services.customAutomations.list().map((c) => shown(on, c)), one: false, request: null };
      }
      const custom = customOf(on, automation);
      return { automations: [shown(on, custom)], one: true, request: services.automationRequests.get(custom.id) };
    },
    text: ({ automations, one, request }, on) => {
      if (!one) {
        return automations.length === 0
          ? "The board has no custom automations."
          : ["Custom automations:", ...automations.map(listLine)].join("\n");
      }
      const [it] = automations;
      const custom = it!.automation;
      const out = [listLine(it!), ""];
      if (custom.offBecause) out.push(`After an update, the user has to check it: ${custom.offBecause}`, "");
      if (request) out.push(...requestText(request, on), "");
      if (request?.kind === "change") out.push("The version asked for:", ...definitionText(request.next), "");
      out.push(request?.kind === "change" ? "As it is now:" : "The automation:", ...definitionText(custom));
      return out.join("\n");
    },
  }),

  action("automations draft", {
    run: (args, on) => {
      const { services, ctx } = on;
      const runOn = machineArgs(ctx, args);
      const request = services.automationRequests.propose(
        {
          automation: args.automation,
          note: args.note ?? "",
          ...(args.replaces ? { replaces: args.replaces } : {}),
        },
        {
          inputs: args.inputs ?? {},
          slots: args.slots ?? {},
          ...(args.projects
            ? { projectIds: [...new Set(args.projects.map((ref) => projectNamed(services, ref).id))] }
            : {}),
          ...(runOn === undefined ? {} : { machineId: runOn }),
        },
      );
      return { request, page: pageOf(on, request.automationId) };
    },
    text: ({ request }, on) => {
      const named = `"${request.current.name}" (${customAutomationKey(request.automationId)})`;
      const first =
        request.kind === "change"
          ? `Proposed a change to ${named}. Nothing has changed yet.`
          : `Saved ${named}, switched off. Nothing runs yet.`;
      return [first, "", ...requestText(request, on)].join("\n");
    },
  }),

  action("automations approve", {
    prepare: (args, on): ApproveAsked => {
      const { id, name } = customOf(on, args.automation);
      // Over MCP the yes was given already, to the version it is passed with: the service holds it to that.
      if (on.over === "mcp" && args.version) return { automation: id, version: args.version };
      const request = on.services.automationRequests.get(id);
      if (!request) throw new AppError("CONFLICT", `"${name}" is on already, and no change to it is waiting`);
      if (request.refusal) throw new AppError("VALIDATION", request.refusal);
      if (request.skill) {
        throw new AppError("CONFLICT", `${skillOnPage(request.skill.name)}: ${pageOf(on, id)}`);
      }
      return { automation: id, version: args.version ?? request.version };
    },
    ask: ({ automation }, on) => {
      const request = on.services.automationRequests.get(automation);
      if (!request) throw new AppError("CONFLICT", "No change to it is waiting any more");
      const { name } = request.current;
      const change = request.kind === "change";
      return {
        title: change ? `Take the change to “${name}”?` : `Switch on “${name}”?`,
        body: `${runsOnYours(request.next)} Read all of it first: ${pageOf(on, automation)}`,
        facts: [
          { label: "When", value: describeCustomTrigger(request.next.trigger) },
          {
            label: "Where",
            value: [
              ...(request.everywhere ? ["every project"] : request.projects.map(requestProjectTitle)),
              ...(request.boards.length > 0 ? [`projects of ${boardsNamed(request.boards)}`] : []),
            ].join(", "),
          },
          ...(request.by ? [{ label: "Written by", value: request.by.name ?? "an agent" }] : []),
          ...(request.note ? [{ label: "Note", value: request.note }] : []),
        ],
        yes: change ? "Take the change" : "Switch on",
      };
    },
    run: ({ automation, version }: ApproveAsked, { services }) => {
      const request = services.automationRequests.get(automation);
      const { id, name } = services.automationRequests.approve(automation, version);
      return { automation: { key: customAutomationKey(id), name }, request };
    },
    text: ({ automation: { name }, request }) => {
      const did =
        request?.kind === "change"
          ? `The change to "${name}" is in${request.live ? ", and it is on" : "; its switches are as they were"}.`
          : `"${name}" is on.`;
      return [did, ...(request ? whereText(request) : [])].join("\n");
    },
  }),
];
