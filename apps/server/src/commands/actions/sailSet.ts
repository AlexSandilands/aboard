import {
  customAutomationId,
  ModelChoice,
  NONE,
  resolvedModeLabel,
  type CommandArgs,
  type SailAutomation,
  type SailConfig,
  type SailField,
  type SailMode,
  type SailScopeEntry,
} from "@repo/contracts";
import { z } from "zod";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { automationNamed, placeNamed, placeText, type SailPlace } from "../automationNames.ts";
import { lines, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { runsOnYours } from "./automations.ts";
import { changes, setting, shownValue, skillNamed, typedValue } from "../values.ts";

// Sail's switches and settings (docs/features/sail.md#switches-and-scopes), as the board's settings page changes them.

/** How an automation's switch is worded. */
const MODES: Record<SailMode, string> = { on: "on", preview: "in Preview", off: "off", inherit: "as inherited" };

export const entryOf = (services: Services, place: SailPlace, key: string): SailScopeEntry => {
  const entry = services.sail.scope(place.kind, place.id, place.projectId).find((e) => e.automation === key);
  if (!entry) throw new AppError("VALIDATION", "That automation doesn't apply to epics");
  return entry;
};

/** What a field takes, for whoever typed something else. */
export function fieldTakes(field: SailField): string {
  switch (field.kind) {
    case "boolean":
      return "on or off";
    case "number": {
      const range =
        field.min !== undefined && field.max !== undefined
          ? ` from ${field.min} to ${field.max}`
          : field.min !== undefined
            ? ` of at least ${field.min}`
            : "";
      return `a number${range}${field.unit ? ` (${field.unit})` : ""}`;
    }
    case "select":
      return `one of ${field.options.map((o) => o.value).join(", ")}`;
    case "time":
      return "a time, such as 09:00";
    case "model":
      return "a model: inherit, tier:<tier>, profile:<id> or model:<provider>:<model>";
    case "skill":
      return "a skill's name, or builtin";
    case "reviewers":
      return "a list, as JSON";
    case "text":
      return "a text";
  }
}

const FIELD_READS: Partial<Record<SailField["kind"], z.ZodType>> = {
  boolean: z.boolean(),
  number: z.number(),
  model: ModelChoice,
  reviewers: z.array(z.unknown()),
};

function fieldValue(on: CommandOn, field: SailField, text: string): unknown {
  if (field.kind === "skill") return skillNamed(on, text);
  if (field.kind === "select") {
    const wanted = text.trim().toLowerCase();
    const option = field.options.find((o) => o.value.toLowerCase() === wanted || o.label.toLowerCase() === wanted);
    if (option) return option.value;
  }
  const reads = FIELD_READS[field.kind];
  const value = reads ? typedValue(reads, text) : field.kind === "select" ? undefined : text;
  if (value === undefined) throw new AppError("VALIDATION", `${field.key} takes ${fieldTakes(field)}, not "${text}"`);
  return value;
}

const fieldNamed = (automation: SailAutomation, name: string): SailField => {
  const wanted = name.toLowerCase();
  const plain = (text: string) => text.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  const found =
    automation.fields.find((f) => f.key.toLowerCase() === wanted) ??
    automation.fields.find((f) => [f.key, f.label].some((n) => plain(n) === plain(name)));
  if (found) return found;
  const known = automation.fields.map((f) => f.key).join(", ");
  throw new AppError(
    "VALIDATION",
    known ? `${automation.title} has no setting ${name}. It has: ${known}` : `${automation.title} has no settings`,
  );
};

/** The change, as the yes is for it: the whole of what is set in that place, and what it was when it was asked. */
type SetAsked = CommandArgs<"sail set"> & {
  place: SailPlace;
  key: string;
  config: SailConfig;
  /** The settings that change, by key. */
  keys: string[];
  was: Pick<SailScopeEntry, "mode" | "config">;
  /** What one of the user's own runs, and where, as the yes is for that alone. Null when nothing starts by it. */
  runs: string | null;
};

/** `AutomationRequestsService.runsAs` for one of the user's own in this place; null for a built-in. */
const runsAs = (services: Services, key: string, { id, projectId }: SailPlace): string | null => {
  const custom = customAutomationId(key);
  return custom === null ? null : services.automationRequests.runsAs(custom, projectId ?? id);
};

/** Whether it only stops an automation: nothing can start by it. */
const onlyOff = ({ mode, keys }: Pick<SetAsked, "mode" | "keys">): boolean => mode === "off" && keys.length === 0;

/** What the change is, a setting on each line: the value a place falls back on is said too, as that is what counts. */
function changed({ services }: CommandOn, { place, key, mode, config, keys, was }: SetAsked) {
  const automation = automationNamed(services, key);
  const entry = entryOf(services, place, key);
  const below = place.kind === "board" ? "its default" : "inherited";
  const said = (from: SailConfig, field: string): string =>
    Object.hasOwn(from, field) ? shownValue(from[field]) : `${shownValue(entry.effectiveConfig[field])} (${below})`;
  return [
    ...(mode === undefined || mode === was.mode
      ? []
      : [
          {
            label: "Switch",
            before: was.mode === "inherit" ? `${resolvedModeLabel(entry).toLowerCase()} (${below})` : MODES[was.mode],
            after: MODES[mode],
          },
        ]),
    ...keys.map((field) => ({
      label: automation.fields.find((f) => f.key === field)?.label ?? field,
      before: said(was.config, field),
      after: Object.hasOwn(config, field) ? shownValue(config[field]) : below,
    })),
  ];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export const sailSetActions = [
  action("sail set", {
    shared: ({ projectId, epic }) => projectId === undefined && epic === undefined,
    prepare: (args, on): SetAsked => {
      const { services } = on;
      const automation = automationNamed(services, args.automation);
      const place = placeNamed(services, args);
      const { mode, config: own } = entryOf(services, place, automation.key);
      const config = { ...own };
      const keys: string[] = [];
      for (const typed of args.set ?? []) {
        const { key: name, value } = setting(typed);
        const field = fieldNamed(automation, name);
        if (keys.includes(field.key)) throw new AppError("VALIDATION", `${field.key} is set twice`);
        keys.push(field.key);
        if (value.trim().toLowerCase() === NONE) delete config[field.key];
        else config[field.key] = fieldValue(on, field, value);
      }
      if (args.mode === undefined && keys.length === 0) {
        throw new AppError(
          "VALIDATION",
          `Say what to change: a switch (${Object.keys(MODES).join(", ")}) or a setting, with --set name=value`,
        );
      }
      const refused = services.sail.refusedSetting(automation.key, config);
      if (refused !== null) {
        const field = automation.fields.find((f) => f.key === refused);
        throw new AppError(
          "VALIDATION",
          field
            ? `${field.key} takes ${fieldTakes(field)}, not "${shownValue(config[refused])}"`
            : `${automation.title} doesn't take these settings`,
        );
      }
      if ((args.mode === undefined || args.mode === mode) && same(config, own)) {
        throw new AppError("CONFLICT", `${automation.title} is set that way ${placeText(services, place)} already`);
      }
      if (automation.alwaysOn) {
        throw new AppError("VALIDATION", `${automation.title} has no switch: \`recurring list\` has its rules`);
      }
      if ((args.mode === "on" || args.mode === "preview") && automation.blocked) {
        throw new AppError(
          "VALIDATION",
          customAutomationId(automation.key) === null
            ? automation.blocked
            : `${automation.blocked}. ${toType(on, `automations show ${automation.key}`)} says what it waits for`,
        );
      }
      const changing = keys.filter((key) => !same(config[key], own[key]));
      return {
        ...args,
        automation: automation.title,
        place,
        key: automation.key,
        config,
        keys: changing,
        was: { mode, config: own },
        runs: onlyOff({ mode: args.mode, keys: changing }) ? null : runsAs(services, automation.key, place),
      };
    },
    // One of the user's own can run a script on their machine, which is never started by anybody's word but theirs on
    // the board. Switching it off is no such thing.
    right: (args) => (customAutomationId(args.key) !== null && !onlyOff(args) ? "alwaysAsks" : "agentAsks"),
    ask: (args, on) => {
      const { place, mode, was } = args;
      const where = placeText(on.services, place);
      const title = automationNamed(on.services, args.key).title;
      const id = customAutomationId(args.key);
      const custom = id === null ? null : on.services.customAutomations.get(id);
      const checks = custom?.action.kind === "agent" && Boolean(custom.action.check);
      const switches = mode !== undefined && mode !== was.mode;
      const verb = !switches
        ? `Change the settings of “${title}” ${where}?`
        : mode === "inherit"
          ? `Have “${title}” follow what is set above it ${where}?`
          : `Switch “${title}” ${mode === "preview" ? "to Preview" : mode} ${where}?`;
      const asks = changes(changed(on, args));
      return {
        title: verb,
        body: [
          place.kind === "board"
            ? "It is for every board. A project or epic with a switch of its own keeps that."
            : null,
          custom && !onlyOff(args) ? `It is one of your own. ${runsOnYours(custom)}` : null,
          switches && mode === "preview"
            ? `In Preview it only records what it would do${checks ? ", but its check script runs for real there too" : ""}.`
            : null,
        ]
          .filter(Boolean)
          .join(" "),
        ...asks,
        facts: [
          ...asks.facts,
          ...(custom?.offBecause && !onlyOff(args)
            ? [{ label: "An update changed what it runs with", value: custom.offBecause }]
            : []),
        ],
        yes: !switches
          ? "Change it"
          : mode === "off"
            ? "Switch off"
            : mode === "inherit"
              ? "Let it follow"
              : "Switch on",
      };
    },
    run: (args, on) => {
      const { place, key, mode, config, was } = args;
      const { sail } = on.services;
      const now = entryOf(on.services, place, key);
      if (
        now.mode !== was.mode ||
        !same(now.config, was.config) ||
        (args.runs !== null && runsAs(on.services, key, place) !== args.runs)
      ) {
        throw new AppError(
          "CONFLICT",
          `${args.automation} was changed since this was asked. Look again, and ask again`,
        );
      }
      const did = changed(on, args);
      const automation = automationNamed(on.services, key);
      sail.setScope(place.kind, place.id, key, { ...(mode ? { mode } : {}), config }, place.projectId);
      return {
        automation: { key, title: automation.title },
        where: placeText(on.services, place),
        changes: did,
        now: entryOf(on.services, place, key),
        paused: sail.status().paused,
      };
    },
    text: ({ automation, where, changes: did, now, paused }) =>
      lines(
        `${automation.title} ${where}:`,
        ...did.map(({ label, before, after }) => `  ${label}: ${before} → ${after}`),
        `It is ${resolvedModeLabel(now).toLowerCase()} there now.`,
        paused && "Sail is paused, so it starts nothing for the time being.",
      ),
  }),
];
