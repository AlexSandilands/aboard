import {
  AGENT_HARNESSES,
  AgentHarness,
  BoardOperationId,
  type BoardOperationId as OperationName,
  CliEffort,
  cliEffortFor,
  CliModel,
  type CommandArgs,
  describeChoice,
  INHERIT,
  type ModelChoice,
  modelChoiceKey,
  ModelTier,
  type ModelTierSetting,
  OPERATIONS,
  parseModelChoiceKey,
  runProfiles,
  type AppSettings,
  type UpdateSettingsInput,
} from "@repo/contracts";
import { AppError } from "../../errors.ts";
import { ago, columns, lines, toType } from "../text.ts";
import { action, type CommandOn } from "../types.ts";
import { changes } from "../values.ts";
import { typedSetting } from "./settings.ts";

// Which model runs what (docs/features/sail.md#models): the board's setting for each kind of work, and what the tiers
// and the owner's own models stand for.

const plain = (name: string): string => name.toLowerCase().replaceAll(/[-_ ]/g, "");

/** What `models set` changes: a kind of work, or a tier or own model (`profile`, by its id). */
type Subject = { op: OperationName } | { profile: string };

const profileOf = (settings: AppSettings, id: string) => runProfiles(settings).find((p) => p.id === id);

/** A tier or an own model by its id, else by its name; `tier:` or `profile:` before it says which of them it is. */
function profileNamed(settings: AppSettings, typed: string) {
  const [, kind, name = ""] = /^(?:(tier|profile):)?(.*)$/s.exec(typed)!;
  const all = runProfiles(settings).filter((p) => !kind || (p.tier !== null) === (kind === "tier"));
  const exact = all.find((p) => p.id === name);
  if (exact) return exact;
  for (const by of ["id", "name"] as const) {
    const found = all.filter((p) => plain(p[by]) === plain(name));
    if (found.length > 1) {
      const ids = found.map((p) => (p.tier ? `tier:${p.id}` : `profile:${p.id}`)).join(", ");
      throw new AppError("CONFLICT", `${found.length} models are called ${name}. Give the id of one: ${ids}`);
    }
    if (found[0]) return found[0];
  }
  return undefined;
}

/** Its id beside its name, where another has the same name. */
const idIfShared = (settings: AppSettings, { id, name }: { id: string; name: string }): string =>
  runProfiles(settings).some((p) => p.id !== id && plain(p.name) === plain(name)) ? ` [${id}]` : "";

/** A provider by its key or its name: `claude-code`, `Claude Code`. */
function providerNamed(name: string): AgentHarness {
  const found = AgentHarness.options.find(
    (h) => plain(h) === plain(name) || plain(AGENT_HARNESSES[h].label) === plain(name),
  );
  if (!found) {
    throw new AppError("VALIDATION", `There is no provider ${name}. There are: ${AgentHarness.options.join(", ")}`);
  }
  return found;
}

/** `<provider>:<model>`, in parts. */
function modelOf(typed: string): { provider: AgentHarness; model: string } {
  const key = typed.startsWith("model:") ? typed.slice("model:".length) : typed;
  const at = key.indexOf(":");
  if (at < 1) {
    throw new AppError("VALIDATION", `Say whose model ${typed} is, as <provider>:<model>: \`claude-code:${typed}\``);
  }
  const model = key.slice(at + 1).trim();
  if (!CliModel.safeParse(model).success) throw new AppError("VALIDATION", `"${model}" is no model's name`);
  return { provider: providerNamed(key.slice(0, at)), model };
}

function effortOf(typed: string | undefined): CliEffort | undefined {
  if (typed === undefined) return undefined;
  const effort = CliEffort.safeParse(typed.toLowerCase());
  if (!effort.success) {
    throw new AppError("VALIDATION", `There is no effort ${typed}. There are: ${CliEffort.options.join(", ")}`);
  }
  return effort.data;
}

/** What a kind of work is to run on, as it is typed. */
function choiceOf(settings: AppSettings, typed: string, effort: CliEffort | undefined): ModelChoice {
  const named = profileNamed(settings, typed);
  const known: ModelChoice | null =
    typed === INHERIT ? INHERIT : named ? (named.tier ? { tier: named.tier } : { profile: named.id }) : null;
  if (known) {
    if (effort) throw new AppError("VALIDATION", "--effort goes with a provider's model. A tier has its own");
    return known;
  }
  const withEffort = (choice: Extract<ModelChoice, { provider: AgentHarness }>): ModelChoice => {
    if (effort && !cliEffortFor(choice.provider, effort)) {
      throw new AppError("VALIDATION", `${AGENT_HARNESSES[choice.provider].label} has no effort ${effort}`);
    }
    return { ...choice, ...(effort ? { effort } : {}) };
  };
  // As the board's settings write it, effort and all.
  const key = parseModelChoiceKey(typed);
  if (key !== INHERIT && "provider" in key) return withEffort(key);
  if (!typed.includes(":")) {
    const names = runProfiles(settings).map((p) => p.id);
    throw new AppError(
      "NOT_FOUND",
      `There is no model ${typed}. Give ${names.join(", ")}, inherit, or a provider's as <provider>:<model>`,
    );
  }
  return withEffort(modelOf(typed));
}

/** A choice as a person reads it: "Deep tier (Opus, high effort)". */
function choiceText(settings: AppSettings, op: OperationName, choice: ModelChoice | null): string {
  if (choice === null) return `the default, ${choiceText(settings, op, OPERATIONS[op].default)}`;
  if (choice === INHERIT) return OPERATIONS[op].taskScoped ? "the task's own model" : "whatever it follows";
  if ("provider" in choice) return describeChoice({ profile: null, explicit: choice })!;
  const id = "tier" in choice ? choice.tier : choice.profile;
  const profile = profileOf(settings, id);
  const text = profile && describeChoice({ profile, explicit: null });
  return text ? `${text}${idIfShared(settings, profile)}` : `${id}, a model that is gone`;
}

/** What a tier or an own model stands for. */
function settingText({ description, t3, cli, cliEffort, provider }: ModelTierSetting): string {
  const models = AgentHarness.options.flatMap((h) =>
    cli?.[h] ? [`${h}:${cli[h]}${cliEffort?.[h] ? ` (${cliEffort[h]})` : ""}`] : [],
  );
  const all = [
    description,
    t3 && `T3 Code: ${t3.label}`,
    ...models,
    provider && `${AGENT_HARNESSES[provider].label} first`,
  ].filter(Boolean);
  return all.length > 0 ? all.join(", ") : "nothing set";
}

/** The setting with what was typed changed in it. */
function settingWith(setting: ModelTierSetting, args: CommandArgs<"models set">): ModelTierSetting {
  if (args.model === null) throw new AppError("VALIDATION", "Say whose model to take out: `claude-code:none`");
  const effort = effortOf(args.effort);
  const next: ModelTierSetting = { ...setting, cli: { ...setting.cli }, cliEffort: { ...setting.cliEffort } };
  if (args.model !== undefined) {
    const { provider, model } = modelOf(args.model);
    if (model === "none") {
      delete next.cli![provider];
      delete next.cliEffort![provider];
    } else {
      next.cli![provider] = model;
      // Another model's effort isn't this one's.
      if (effort) next.cliEffort![provider] = effort;
      else if (setting.cli?.[provider] !== model) delete next.cliEffort![provider];
    }
  } else if (effort) {
    const has = AgentHarness.options.filter((h) => setting.cli?.[h]);
    if (has.length !== 1) throw new AppError("VALIDATION", "Name the model the effort is for, as <provider>:<model>");
    next.cliEffort![has[0]!] = effort;
  }
  if (args.description !== undefined) next.description = args.description || null;
  if (args.prefer === null) delete next.provider;
  else if (args.prefer !== undefined) next.provider = providerNamed(args.prefer);
  return next;
}

/** The change of the settings that gives `subject` its model. */
function patchFor(settings: AppSettings, subject: Subject, to: Asked["to"]): UpdateSettingsInput {
  if ("op" in subject) return { operationModels: { [subject.op]: to as ModelChoice | null } };
  const setting = to as ModelTierSetting;
  const tier = ModelTier.safeParse(subject.profile);
  if (tier.success) return { modelTiers: { [tier.data]: setting } };
  return {
    modelProfiles: settings.modelProfiles.map(({ id, name, labels, ...rest }) =>
      id === subject.profile ? { id, name, labels, ...setting } : { id, name, labels, ...rest },
    ),
  };
}

type Asked = CommandArgs<"models set"> & {
  subject: Subject;
  was: ModelChoice | ModelTierSetting | null;
  to: ModelChoice | ModelTierSetting | null;
};

const current = (settings: AppSettings, subject: Subject): Asked["was"] => {
  if ("op" in subject) return settings.operationModels[subject.op] ?? null;
  const setting = profileOf(settings, subject.profile)?.setting;
  if (!setting) return null;
  const { description, t3, cli, cliEffort, provider } = setting;
  return {
    description,
    t3,
    ...(cli && Object.keys(cli).length > 0 ? { cli } : {}),
    ...(cliEffort && Object.keys(cliEffort).length > 0 ? { cliEffort } : {}),
    ...(provider ? { provider } : {}),
  };
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const nameOf = (settings: AppSettings, subject: Subject): string => {
  if ("op" in subject) return OPERATIONS[subject.op].label;
  const profile = profileOf(settings, subject.profile);
  return profile ? `${profile.name}${idIfShared(settings, profile)}` : subject.profile;
};

const textOf = (settings: AppSettings, subject: Subject, value: Asked["was"]): string =>
  "op" in subject
    ? choiceText(settings, subject.op, value as ModelChoice | null)
    : value === null
      ? "nothing set"
      : settingText(value as ModelTierSetting);

const changeOf = (on: CommandOn, { subject, was, to }: Pick<Asked, "subject" | "was" | "to">) => {
  const settings = on.services.settings.get();
  return {
    label: nameOf(settings, subject),
    before: textOf(settings, subject, was),
    after: textOf(settings, subject, to),
  };
};

export const modelActions = [
  action("models list", {
    run: async ({ available }, { services, ctx }) => {
      const settings = services.settings.get();
      return {
        work: BoardOperationId.options.map((id) => ({
          name: typedSetting(id),
          label: OPERATIONS[id].label,
          model: settings.operationModels[id] ? modelChoiceKey(settings.operationModels[id]) : null,
          means: choiceText(settings, id, settings.operationModels[id] ?? null),
        })),
        models: runProfiles(settings).map((p) => ({
          name: p.id,
          label: p.name,
          tier: p.tier !== null,
          setting: p.setting,
        })),
        available: available ? (await ctx.integrations.agentModels()).harnesses : null,
      };
    },
    text: ({ work, models, available }, on) =>
      lines(
        "What each kind of work runs on:",
        columns(work.map((w) => [`  ${w.name}`, w.label, w.means])),
        "\nThe tiers, and your own models:",
        columns(models.map((m) => [`  ${m.name}`, m.tier ? `${m.label} tier` : m.label, settingText(m.setting)])),
        ...(available ?? []).map((h) =>
          lines(
            `\n${AGENT_HARNESSES[h.harness].label}${h.scannedAt ? `, looked up ${ago(h.scannedAt)}` : ""}:`,
            h.error,
            ...h.models.map(
              (m) =>
                `  ${h.harness}:${m.value}${m.label && m.label !== m.value ? ` (${m.label})` : ""}${m.effortLevels?.length ? `: ${m.effortLevels.join(", ")}` : ""}`,
            ),
            h.models.length === 0 && !h.error && "  None listed",
          ),
        ),
        !available && `\n${toType(on, "models list --available")} lists the models your machines' programs offer.`,
      ),
  }),

  action("models set", {
    // The models are one set for every board.
    shared: () => true,
    prepare: (args, { services }): Asked => {
      const settings = services.settings.get();
      const op = BoardOperationId.options.find(
        (id) => plain(id) === plain(args.name) || plain(OPERATIONS[id].label) === plain(args.name),
      );
      const profile = op ? undefined : profileNamed(settings, args.name);
      if (!op && !profile) {
        throw new AppError(
          "NOT_FOUND",
          `There is no ${args.name} to set a model for. There are: ${[...BoardOperationId.options.map(typedSetting), ...runProfiles(settings).map((p) => p.id)].join(", ")}`,
        );
      }
      const { model, effort, description, prefer } = args;
      if ([model, effort, description, prefer].every((given) => given === undefined)) {
        throw new AppError("VALIDATION", "Say which model, or what else to change");
      }
      if (op && (description !== undefined || prefer !== undefined || model === undefined)) {
        throw new AppError("VALIDATION", "A kind of work takes a model, and --effort with a provider's own model");
      }
      const subject: Subject = op ? { op } : { profile: profile!.id };
      const was = current(settings, subject);
      const wanted = op
        ? model === null || model === "default"
          ? null
          : choiceOf(settings, model!, effortOf(effort))
        : settingWith(was as ModelTierSetting, args);
      // As it would be stored. What the settings would refuse, such as an effort the provider doesn't have, is said now
      // and not after a yes.
      const to = current(services.settings.preview(patchFor(settings, subject, wanted)), subject);
      if (same(was, to)) {
        throw new AppError("CONFLICT", `${nameOf(settings, subject)} is ${textOf(settings, subject, was)} already`);
      }
      return { ...args, subject, was, to };
    },
    ask: (args, on) => ({
      title: `Change the model ${"op" in args.subject ? "for" : "of"} ${changeOf(on, args).label}?`,
      body:
        "op" in args.subject
          ? "Every run of this kind starts on it from now on."
          : "All that names it runs on this from now on.",
      ...changes([changeOf(on, args)]),
      yes: "Change model",
    }),
    run: ({ subject, was, to }, on) => {
      const { services } = on;
      const settings = services.settings.get();
      if (!same(current(settings, subject), was)) {
        throw new AppError("CONFLICT", "That model was changed since this was asked. Look again, and ask again");
      }
      const did = changeOf(on, { subject, was, to });
      services.settings.update(patchFor(settings, subject, to));
      return did;
    },
    text: ({ label, before, after }) => `${label}: ${before} → ${after}`,
  }),
];
