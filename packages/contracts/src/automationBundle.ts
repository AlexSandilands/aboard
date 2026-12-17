import { z } from "zod";
import { BRAND } from "./brand.ts";
import { INHERIT, readLegacyModelChoice } from "./modelProfiles.ts";
import { WINDOWS_RESERVED_MESSAGE, windowsReservedName } from "./skillSync.ts";
import {
  AutomationInputDecl,
  AutomationSlotDecl,
  CUSTOM_INPUTS_MAX,
  CUSTOM_NAME_MAX,
  CUSTOM_SLOTS_MAX,
  CustomAction,
  CustomScript,
  CustomTrigger,
  variablesNamedBy,
  type CreateCustomAutomationInput,
  type CustomAutomation,
  type CustomDefinition,
} from "./customAutomations.ts";

// A custom automation as a file someone can share and anyone can import (docs/features/sail.md#sharing-automations). The
// file holds the definition without what is the sharer's own: their projects, their epic, when it was armed, and the
// tools they filled its slots with (people use different MCP servers). It declares the inputs the importer fills in and
// the tool slots they fill with tools of their own.

export const AUTOMATION_BUNDLE_FORMAT = `${BRAND.id}.automation`;
/** Every file without a script, so a board from before scripts reads what a newer one writes. */
export const PLAIN_BUNDLE_VERSION = 1 as const;
/** A file carrying a script: an older board would drop a check script and refuse a script action. */
export const SCRIPT_BUNDLE_VERSION = 2 as const;
/**
 * The newest version this board reads, and the one a file is written as when it needs variables or declares inputs on a
 * command or script: a board from before them would refuse it as invalid rather than say it is newer. Bumped when the
 * file's shape changes in a way an older reader can't take.
 */
export const AUTOMATION_BUNDLE_VERSION = 3 as const;
export const BUNDLE_SKILL_BODY_MAX = 100_000;

/** A skill carried in the file by its text, kept in the importer's board's skills on import after they confirm. */
export const BundleSkill = z.object({
  /** The folder it is written to, so no path characters. */
  name: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "Use letters, digits, - and _ in a skill's name")
    .refine((name) => !windowsReservedName(name), WINDOWS_RESERVED_MESSAGE),
  /** The whole `SKILL.md`. */
  body: z.string().min(1).max(BUNDLE_SKILL_BODY_MAX),
});
export type BundleSkill = z.infer<typeof BundleSkill>;

/** A script a file carries: the action itself, or the check an agent runs first. */
export interface BundleScript {
  role: "script" | "check";
  script: CustomScript;
}

/**
 * Every script an action would run, in the order a reader should see them. An agent's `check` is parsed here too, so
 * the places that guard or confirm scripts don't depend on the action schema having kept it.
 */
export function actionScripts(action: CustomAction): BundleScript[] {
  if (action.kind === "script") return [{ role: "script", script: action }];
  if (action.kind !== "agent") return [];
  const check = CustomScript.safeParse((action as { check?: unknown }).check);
  return check.success ? [{ role: "check", script: check.data }] : [];
}

/** Whether saving this action sets up something that runs as the user: a command, a script or a check script. */
export const actionRunsCode = (action: CustomAction): boolean =>
  action.kind === "shell" || actionScripts(action).length > 0;

/** Whether an action needs what version 3 added: inputs on a command or script, or variables. */
const needsVariablesVersion = (action: CustomAction, inputs: number): boolean =>
  (action.kind !== "agent" && inputs > 0) || variablesNamedBy(action).length > 0;

/** The version a file for this action is written as: the oldest that can hold it. */
export const bundleVersionFor = (action: CustomAction): AutomationBundle["version"] =>
  needsVariablesVersion(action, action.inputs.length)
    ? AUTOMATION_BUNDLE_VERSION
    : actionScripts(action).length > 0
      ? SCRIPT_BUNDLE_VERSION
      : PLAIN_BUNDLE_VERSION;

export const AutomationBundle = z
  .object({
    format: z.literal(AUTOMATION_BUNDLE_FORMAT),
    version: z.union([
      z.literal(PLAIN_BUNDLE_VERSION),
      z.literal(SCRIPT_BUNDLE_VERSION),
      z.literal(AUTOMATION_BUNDLE_VERSION),
    ]),
    name: z.string().trim().min(1).max(CUSTOM_NAME_MAX),
    /** What it does, for the person importing it. */
    description: z.string().trim().max(1_000).default(""),
    trigger: CustomTrigger,
    /** Only what travels: where it runs (projects, epics) is the sharer's. */
    filters: z
      .object({ labels: z.array(z.string().trim().min(1)).default([]), epicTasks: z.boolean().default(true) })
      .default({ labels: [], epicTasks: true }),
    /** The action's own `inputs` (and an agent's `slots`) are ignored: they are declared next to it. */
    action: CustomAction,
    inputs: z.array(AutomationInputDecl).max(CUSTOM_INPUTS_MAX).default([]),
    slots: z.array(AutomationSlotDecl).max(CUSTOM_SLOTS_MAX).default([]),
    /** The skill the action names, when the sharer included it. */
    skill: BundleSkill.optional(),
  })
  .superRefine((bundle, ctx) => {
    if (bundle.action.kind !== "agent" && bundle.slots.length > 0) {
      ctx.addIssue({ code: "custom", message: "Only an agent can have tool slots", path: ["action"] });
    }
    // A version 1 reader would read this as a file without its script, so it must say it is a newer one.
    if (bundle.version < SCRIPT_BUNDLE_VERSION && actionScripts(bundle.action).length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `A script needs a version ${SCRIPT_BUNDLE_VERSION} file`,
        path: ["version"],
      });
    }
    // Inputs on a command or script are new in version 3; an older reader refuses them, so the file must say it is newer.
    if (bundle.version < AUTOMATION_BUNDLE_VERSION && bundle.action.kind !== "agent" && bundle.inputs.length > 0) {
      ctx.addIssue({
        code: "custom",
        message: `Inputs on a command or script need a version ${AUTOMATION_BUNDLE_VERSION} file`,
        path: ["version"],
      });
    }
  });
export type AutomationBundle = z.infer<typeof AutomationBundle>;

/**
 * A file from before 041_operation_models names an agent's model as a `tier` (null for the task's): it becomes the
 * `model` choice, read like any other old choice (readLegacyModelChoice).
 */
function withLegacyModel(json: unknown): unknown {
  const action = (json as { action?: unknown }).action;
  if (!action || typeof action !== "object" || !("tier" in action) || "model" in action) return json;
  const { tier, ...rest } = action as Record<string, unknown>;
  const model = tier === null || tier === undefined ? INHERIT : readLegacyModelChoice({ tier });
  return { ...(json as object), action: { ...rest, ...(model ? { model } : {}) } };
}

const Header = z.object({ format: z.literal(AUTOMATION_BUNDLE_FORMAT), version: z.number().int().min(1) });

/** The file's contents as a bundle, or what is wrong with it. A file from a newer version is refused as such. */
export function parseAutomationBundle(
  json: unknown,
): { ok: true; bundle: AutomationBundle } | { ok: false; error: string } {
  const header = Header.safeParse(json);
  if (!header.success) return { ok: false, error: `This isn't a ${BRAND.name} automation file` };
  if (header.data.version > AUTOMATION_BUNDLE_VERSION) {
    return {
      ok: false,
      error: `This file is version ${header.data.version}, made by a newer ${BRAND.name}. Update to import it.`,
    };
  }
  const parsed = AutomationBundle.safeParse(withLegacyModel(json));
  if (parsed.success) return { ok: true, bundle: parsed.data };
  const issue = parsed.error.issues[0]!;
  const where = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return { ok: false, error: `The automation file is invalid (${where}${issue.message})` };
}

/**
 * An agent action without its provider for the user's own MCP servers: that choice is the user's, made for where they
 * set their servers up, so a shared file or a draft never carries one and an import follows the importer's board.
 */
const withoutMcpProvider = <T extends { mcpProvider?: unknown }>({
  mcpProvider: _mcp,
  ...rest
}: T): Omit<T, "mcpProvider"> => rest;

/**
 * The file for an automation: its inputs with their current values as the defaults and its slots without tools.
 * `skill` is the text of the skill the action names, when it is found and should travel with it.
 */
export function automationBundle(
  def: Pick<CustomDefinition, "name" | "trigger" | "filters" | "action">,
  skill: BundleSkill | null = null,
): AutomationBundle {
  const { action } = def;
  return {
    format: AUTOMATION_BUNDLE_FORMAT,
    version: bundleVersionFor(action),
    name: def.name,
    description: "",
    trigger: def.trigger,
    filters: { labels: def.filters.labels, epicTasks: def.filters.epicTasks },
    // Variables aren't in the file: their values are the sharer's, and the importer's board says which it needs.
    action:
      action.kind === "agent" ? { ...withoutMcpProvider(action), inputs: [], slots: [] } : { ...action, inputs: [] },
    inputs: action.inputs.map(({ name, label, type, value }) => ({ name, label, type, default: value })),
    slots:
      action.kind === "agent" ? action.slots.map(({ name, label, description }) => ({ name, label, description })) : [],
    ...(skill && action.kind === "agent" ? { skill } : {}),
  };
}

/** What an input starts at on import: its default, except that a yes / no input with none starts at no. */
export const inputStartValue = (input: Pick<AutomationInputDecl, "type" | "default">): string =>
  input.type === "boolean" && input.default === "" ? "false" : input.default;

/** What the importer chooses on top of the file. */
export interface BundleFill {
  /** Input values by name; an input left out takes its default. */
  inputs?: Record<string, string>;
  /** The tools filling each slot by name; a slot left out stays empty. */
  slots?: Record<string, readonly string[]>;
  /** Only in these projects, or everywhere when none (CreateCustomAutomationInput.projectIds). */
  projectIds?: readonly string[];
  /**
   * The skill the action ends up naming. Leave it out to keep what the file says, except that a file with a skill of
   * its own and no installed copy names none: null clears it.
   */
  skill?: string | null;
}

/** The definition to save for an imported file. Unchecked: run it through `checkCustomDefinition` like any other. */
export function bundleToDefinition(bundle: AutomationBundle, fill: BundleFill = {}): CreateCustomAutomationInput {
  const { action } = bundle;
  const inputs = bundle.inputs.map((input) => ({
    ...input,
    value: fill.inputs?.[input.name] ?? inputStartValue(input),
  }));
  return {
    name: bundle.name,
    trigger: bundle.trigger,
    filters: { labels: bundle.filters.labels, epicTasks: bundle.filters.epicTasks },
    projectIds: [...(fill.projectIds ?? [])],
    action:
      action.kind === "agent"
        ? {
            ...withoutMcpProvider(action),
            skill: fill.skill !== undefined ? (fill.skill ?? "") : bundle.skill ? "" : action.skill,
            inputs,
            slots: bundle.slots.map((slot) => ({ ...slot, tools: [...(fill.slots?.[slot.name] ?? [])] })),
          }
        : { ...action, inputs },
  };
}

/** What importing sends: the file, what the importer filled in, and whether to write the file's skill. */
export const ImportAutomationInput = z.object({
  /** Checked by `parseAutomationBundle`, so a file from a newer version is told so rather than refused as malformed. */
  bundle: z.unknown(),
  inputs: z.record(z.string(), z.string()).default({}),
  slots: z.record(z.string(), z.array(z.string())).default({}),
  /** Only in these projects (in Preview), or everywhere when empty: its switches, like a new automation's. */
  projectIds: z.array(z.string().min(1)).default([]),
  /** Keep the file's skill in the board's skills, which its machines install. Only after the user has seen it. */
  installSkill: z.boolean().default(false),
  /** The importer has read the file's scripts and agrees they run on their machine. Required when it has one. */
  confirmScript: z.boolean().default(false),
  /** The agent's draft this file came from, deleted once it is imported (docs/features/sail.md#drafts). */
  draftId: z.string().min(1).optional(),
});
export type ImportAutomationInput = z.input<typeof ImportAutomationInput>;

/** A skill an import kept in the board's skills. `renamed` when another skill had the file's name. */
export interface InstalledSkill {
  name: string;
  renamed: boolean;
}

/** What an import made: the automation, and the skill written for it when there was one. */
export interface ImportedAutomation {
  automation: CustomAutomation;
  skill: InstalledSkill | null;
}
