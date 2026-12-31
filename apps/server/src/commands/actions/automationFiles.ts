import { createHash } from "node:crypto";
import {
  AUTOMATION_GROUPS,
  automationBundle,
  BUNDLE_SKILL_BODY_MAX,
  bundleToDefinition,
  BundleSkill,
  CreateCustomAutomationInput,
  customAutomationKey,
  describeCustomTrigger,
  parseAutomationBundle,
  resolvedModeLabel,
  taskLabel,
  type AutomationBundle,
  type CommandArgs,
  type CustomAutomation,
  type SailAutomation,
  type SailScopeEntry,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import type { Services } from "../../services/types.ts";
import { automationNamed, automationsOf, placeNamed, placeText, type SailPlace } from "../automationNames.ts";
import { projectNamed } from "../projects.ts";
import { columns, lines, toType } from "../text.ts";
import { action } from "../types.ts";
import { inShort } from "../values.ts";
import { customOf, definitionParts, runsOnYours } from "./automations.ts";
import { entryOf, fieldTakes } from "./sailSet.ts";

// Every automation with its switches, and the user's own as files (docs/features/sail.md#sharing-automations).

interface ListedAutomation {
  automation: SailAutomation;
  entry: SailScopeEntry;
}

/** The place as a command line names it, so that what it is told to type next is for the same one. */
const placeFlag = (services: Services, place: SailPlace): string =>
  place.kind === "board"
    ? ""
    : place.kind === "project"
      ? ` --project ${place.id}`
      : // Without its #, which starts a comment in a shell.
        ` --epic ${taskLabel(services.tasks.summary(place.id)).replace("#", "")}`;

/** All of an automation that is lost when it is deleted, apart from its switches. */
const madeOf = ({ name, trigger, filters, action: does, machineId, proposal, updatedAt }: CustomAutomation): string =>
  createHash("sha256")
    .update(JSON.stringify([name, trigger, filters, does, machineId ?? null, proposal ?? null, updatedAt]))
    .digest("base64url");

const listed = (services: Services, place: SailPlace): ListedAutomation[] => {
  const entries = services.sail.scope(place.kind, place.id, place.projectId);
  return automationsOf(services).flatMap((automation) => {
    const entry = entries.find((e) => e.automation === automation.key);
    return entry ? [{ automation, entry }] : [];
  });
};

/** Whether it is on there, and which scope says so. */
function stateText({ automation, entry }: ListedAutomation, place: SailPlace): string {
  if (automation.alwaysOn) return "always on";
  const from = entry.source === "default" || entry.source === place.kind ? "" : `, from the ${entry.source}`;
  return `${resolvedModeLabel(entry).toLowerCase()}${from}`;
}

function settingsText({ automation, entry }: ListedAutomation, place: SailPlace): string {
  const { fields } = automation;
  if (fields.length === 0) return "It has no settings.";
  const rows = fields.map((field) => [
    `  ${field.key}`,
    inShort(entry.effectiveConfig[field.key], 40),
    Object.hasOwn(entry.config, field.key) ? "set here" : place.kind === "board" ? "default" : "inherited",
    `${field.label}: ${fieldTakes(field)}`,
  ]);
  return lines("Settings:", columns(rows));
}

/** What the yes to a file is for: the file as it was read, and the projects by their ids. */
type ImportAsked = CommandArgs<"automations import"> & { projectIds: string[] };

/** The yes to a delete is for the automation as it was then. */
type DeleteAsked = CommandArgs<"automations delete"> & { was: string };

function bundleOf(file: unknown): AutomationBundle {
  const parsed = parseAutomationBundle(file);
  if (!parsed.ok) throw new AppError("VALIDATION", parsed.error);
  return parsed.bundle;
}

export const automationFileActions = [
  action("automations list", {
    run: (args, { services }) => {
      const place = placeNamed(services, args);
      const where = placeText(services, place);
      if (args.automation === undefined) return { place, where, automations: listed(services, place), one: false };
      const automation = automationNamed(services, args.automation);
      return {
        place,
        where,
        automations: [{ automation, entry: entryOf(services, place, automation.key) }],
        one: true,
      };
    },
    text: ({ place, where, automations, one }, on) => {
      if (one) {
        const [it] = automations;
        const { automation } = it!;
        return lines(
          `${automation.title} (${automation.key}) is ${stateText(it!, place)} ${where}.`,
          automation.description,
          automation.blocked && `It can't be switched on now: ${automation.blocked}`,
          "",
          settingsText(it!, place),
          !automation.alwaysOn &&
            `\n${toType(on, `sail set ${automation.key}${placeFlag(on.services, place)} --set name=value`)} changes one.`,
        );
      }
      return AUTOMATION_GROUPS.flatMap(({ value, label }) => {
        const those = automations.filter((a) => a.automation.group === value);
        const rows = those.map((a) => [`  ${a.automation.title}`, stateText(a, place), a.automation.key]);
        return those.length > 0 ? [`${label}, ${where}\n${columns(rows)}`] : [];
      }).join("\n\n");
    },
  }),

  action("automations export", {
    run: ({ automation }, on) => {
      const custom = customOf(on, automation);
      const name = custom.action.kind === "agent" ? custom.action.skill : "";
      const held = name ? on.services.skills.find(name) : null;
      const skill =
        held && held.body.length <= BUNDLE_SKILL_BODY_MAX
          ? BundleSkill.safeParse({ name: held.name, body: held.body })
          : null;
      return {
        automation: automationBundle(custom, skill?.success ? skill.data : null),
        /** The skill it names, which the file goes without: the board doesn't hold it. */
        missingSkill: name && !skill?.success ? name : null,
      };
    },
    // The file alone, so that it can be saved as it is.
    text: ({ automation }) => JSON.stringify(automation, null, 2),
  }),

  action("automations import", {
    shared: () => true,
    prepare: (args, { services }): ImportAsked => {
      const bundle = bundleOf(args.automation);
      const projectIds = [...new Set((args.projects ?? []).map((ref) => projectNamed(services, ref).id))];
      const unknown = [
        ...Object.keys(args.inputs ?? {}).filter((name) => !bundle.inputs.some((i) => i.name === name)),
        ...Object.keys(args.slots ?? {}).filter((name) => !bundle.slots.some((s) => s.name === name)),
      ];
      if (unknown.length > 0) {
        throw new AppError("VALIDATION", `“${bundle.name}” has no input or tool slot called ${unknown.join(", ")}`);
      }
      return { ...args, projectIds };
    },
    ask: ({ automation, inputs, slots, projectIds }, { services }) => {
      const bundle = bundleOf(automation);
      const definition = CreateCustomAutomationInput.parse(bundleToDefinition(bundle, { inputs, slots, projectIds }));
      const { json, texts } = definitionParts(definition);
      return {
        title: `Add the automation “${bundle.name}” from a file?`,
        body: [
          runsOnYours(definition),
          "It starts in Preview, where it only records what it would do. A check script runs for real there too.",
          bundle.skill && `Its skill “${bundle.skill.name}” goes to every machine, for every agent there.`,
          "Read all of it first.",
        ]
          .filter(Boolean)
          .join(" "),
        facts: [
          { label: "When", value: describeCustomTrigger(definition.trigger) },
          {
            label: "Where",
            value: projectIds.map((id) => services.projects.get(id).title).join(", ") || "every project",
          },
        ],
        texts: [
          ...texts.map(([label, text]) => ({ label: `Its ${label}`, before: null, after: text })),
          ...(bundle.skill
            ? [{ label: `The skill ${bundle.skill.name}`, before: null, after: bundle.skill.body }]
            : []),
          { label: "All its settings", before: null, after: json },
        ],
        yes: "Add automation",
      };
    },
    run: ({ automation, inputs, slots, projectIds }, { services }) => {
      const made = services.customAutomations.importBundle({
        bundle: automation,
        ...(inputs ? { inputs } : {}),
        ...(slots ? { slots } : {}),
        projectIds,
        // The yes was given with both in view.
        installSkill: true,
        confirmScript: true,
      });
      return { ...made, key: customAutomationKey(made.automation.id) };
    },
    text: ({ automation, key, skill }, on) =>
      lines(
        `Added “${automation.name}”, in Preview.`,
        skill && `Its skill is kept as ${skill.name}.`,
        // Not `sail set`, which would switch it on in every project, whichever it was added for.
        `${toType(on, `sail runs --automation ${key}`)} shows what it would do, and ${toType(on, `automations approve ${key}`)} switches it on where it is in Preview.`,
      ),
  }),

  action("automations delete", {
    shared: () => true,
    prepare: (args, on): DeleteAsked => {
      const custom = customOf(on, args.automation);
      return { ...args, automation: custom.id, was: madeOf(custom) };
    },
    ask: ({ automation }, on) => {
      const custom = customOf(on, automation);
      return {
        title: `Delete the automation “${custom.name}” for good?`,
        body: "Its switches go with it, on every board. What it did stays in the run history.",
        facts: [{ label: "When it runs", value: describeCustomTrigger(custom.trigger) }],
        yes: "Delete automation",
      };
    },
    run: ({ automation, was }, on) => {
      const custom = customOf(on, automation);
      const { id, name } = custom;
      if (madeOf(custom) !== was) {
        throw new AppError("CONFLICT", `“${name}” was changed since this was asked. Look again, and ask again`);
      }
      on.services.customAutomations.delete(id);
      return { deleted: { id, name } };
    },
    text: ({ deleted }) => `Deleted “${deleted.name}”.`,
  }),
];
