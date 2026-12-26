import { createHash, randomUUID } from "node:crypto";
import {
  actorTitle,
  checkCustomDefinition,
  CUSTOM_PROMPT_MAX,
  editableTargetKey,
  planSkillName,
  reviewSkillName,
  SAIL_IMPROVE_ACTOR_PREFIX,
  SAIL_IMPROVE_TITLE,
  SaveSkillInput,
  SuggestChangeInput,
  type BoardSkill,
  type EditablePrompt,
  type EditablePromptText,
  type EditableTarget,
  type PlanSkillRef,
  type Suggestion,
  type SuggestionList,
  type SuggestionView,
} from "@repo/contracts";
import { nowIso } from "../db/database.ts";
import { AppError, notFound } from "../errors.ts";
import type { Core } from "./core.ts";
import type { CustomAutomationsService } from "./customAutomations.ts";
import type { NotificationsService } from "./notifications.ts";
import type { SailService } from "./sail.ts";
import type { SkillsService } from "./skills.ts";
import type { ProjectsService, SettingsService } from "./types.ts";

// Suggested changes (docs/features/suggestions.md): agents propose rewrites of prompts and skills the user can edit,
// and only the user's accept writes anything. The skills are the board's own (services/skills.ts), which it holds and
// installs on every machine, so accepting one changes it for all of them.

/** How many decided suggestions the list keeps showing below the open ones. */
const DECIDED_SHOWN = 30;

/** A short hash of a text: what an agent read, passed back so a change only lands on that text. */
export const promptHash = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * A skill setting naming one of the board's skills, as Settings' pickers give one (`GET /api/skills`): the path is
 * where a machine installs it, and the name is what counts.
 */
const boardSkillRef = (name: string) => ({
  source: "global" as const,
  name,
  path: `~/.claude/skills/${name}/SKILL.md`,
});

export interface SuggestionsService {
  /**
   * What agents may propose changes to: the skills the board's settings, built-in automations' settings and custom
   * automations use, and custom automations' prompts.
   */
  editable(): EditablePrompt[];
  /** One editable prompt with its current text and hash. NOT_FOUND for a key `editable` doesn't list. */
  read(key: string): EditablePromptText;
  /**
   * Records an agent's proposed change, replacing any open one for the same target, and notifies the user. CONFLICT
   * when the text changed since the agent read it, VALIDATION when the change is empty or can't be saved there, or
   * when a Dream run gives no evidence for it.
   */
  suggest(input: SuggestChangeInput, actor: string): { suggestion: Suggestion; replaced: Suggestion | null };
  list(): SuggestionList;
  /** A target's latest suggestions, newest first, so an agent can see what was accepted or rejected before. */
  forTarget(key: string, limit?: number): Suggestion[];
  get(id: string): Suggestion;
  /**
   * Applies an open suggestion if its target still has the text the agent read, else marks it stale (returned with
   * that status, not thrown). A built-in skill is saved as the user's own skill, and what named it switches to that.
   */
  accept(id: string, actor: string): Suggestion;
  reject(id: string, actor: string): Suggestion;
  /**
   * Holds one run to its limits after the fact, for a run that can't be held to them by its tools (Dream).
   * Looks only at the open suggestions made under `runActor`, oldest first: those whose target
   * `allowed` refuses are rejected, then those past the first `max`. Each is rejected as `by`, with an outcome saying
   * why, so it isn't read as the user's verdict. Returns what stays open and what it rejected.
   */
  limitRun(
    runActor: string,
    limits: { max: number; allowed: (targetKey: string) => boolean },
    by: string,
  ): { kept: Suggestion[]; dropped: Suggestion[] };
}

/** What a suggestion replaced by a newer one for its target records. */
const SUPERSEDED_OUTCOME = "Replaced by a newer suggestion for the same target.";

export function createSuggestionsService(
  core: Core,
  deps: {
    settings: SettingsService;
    projects: ProjectsService;
    customAutomations: CustomAutomationsService;
    notifications: NotificationsService;
    skills: SkillsService;
    sail: Pick<SailService, "chosenSkills">;
  },
): SuggestionsService {
  const { repos } = core;

  /** Every editable target, keyed, with where each is used. Read fresh each time: settings and skills change. */
  const targets = (): Map<string, EditablePrompt> => {
    const found = new Map<string, EditablePrompt>();
    const add = (target: EditableTarget, title: string, usedBy: string, builtin = false) => {
      const key = editableTargetKey(target);
      const known = found.get(key);
      if (known) {
        if (!known.usedBy.includes(usedBy)) known.usedBy.push(usedBy);
        return;
      }
      found.set(key, { key, target, title, usedBy: [usedBy], builtin });
    };
    /** A skill the board holds, by the name a setting or an automation gives; one it doesn't hold is a machine's own. */
    const addSkill = (name: string, usedBy: string) => {
      const skill = deps.skills.find(name);
      if (!skill) return;
      const builtin = skill.source === "builtin";
      add(
        { kind: "skill", name: skill.name },
        `${builtin ? "Built-in skill" : "Skill"} ${skill.name}`,
        usedBy,
        builtin,
      );
    };
    const addSkillRef = (which: "review" | "plan", ref: PlanSkillRef, usedBy: string) =>
      addSkill(which === "review" ? reviewSkillName(ref) : planSkillName(ref), usedBy);

    const settings = deps.settings.get();
    addSkillRef("review", settings.reviewSkill, "Review skill (board)");
    addSkillRef("plan", settings.planSkill, "Planning skill (board)");
    // The skills chosen in built-in automations' settings, which a Dream run may suggest changes to: one a project
    // inherits from the board is listed once, as the board's.
    const onBoard = new Set<string>();
    for (const { automation, field, name } of deps.sail.chosenSkills(null)) {
      onBoard.add(`${automation.key}:${field}:${name}`);
      addSkill(name, `${field} of ${automation.title} (board)`);
    }
    for (const project of deps.projects.list()) {
      if (project.reviewSkill) addSkillRef("review", project.reviewSkill, `Review skill of project ${project.title}`);
      if (project.planSkill) addSkillRef("plan", project.planSkill, `Planning skill of project ${project.title}`);
      for (const { automation, field, name } of deps.sail.chosenSkills(project.id)) {
        if (onBoard.has(`${automation.key}:${field}:${name}`)) continue;
        addSkill(name, `${field} of ${automation.title} in project ${project.title}`);
      }
    }
    for (const custom of deps.customAutomations.list()) {
      if (custom.action.kind !== "agent") continue;
      const usedBy = `Custom automation ${custom.name}`;
      add({ kind: "automation", automationId: custom.id }, `Prompt of custom automation ${custom.name}`, usedBy);
      if (custom.action.skill) addSkill(custom.action.skill, `Skill of custom automation ${custom.name}`);
    }
    return found;
  };

  const resolve = (key: string): EditablePrompt => {
    const target = targets().get(key.trim());
    if (!target) throw notFound("Editable prompt", key);
    return target;
  };

  const skillOf = (name: string): BoardSkill => {
    const skill = deps.skills.find(name);
    if (!skill) throw new AppError("NOT_FOUND", `The board no longer has the skill ${name}`);
    return skill;
  };

  const textOf = (prompt: EditablePrompt): string => {
    const { target } = prompt;
    switch (target.kind) {
      case "automation": {
        const custom = deps.customAutomations.get(target.automationId);
        if (custom.action.kind !== "agent") throw notFound("Editable prompt", prompt.key);
        return custom.action.prompt;
      }
      case "skill":
        return skillOf(target.name).body;
    }
  };

  const read = (key: string): EditablePromptText => {
    const prompt = resolve(key);
    const text = textOf(prompt);
    return { ...prompt, text, hash: promptHash(text) };
  };

  const get = (id: string): Suggestion => {
    const found = repos.suggestions.get(id);
    if (!found) throw notFound("Suggestion", id);
    return found;
  };

  /** Closes a suggestion with a status, and tells open browsers. */
  const close = (
    suggestion: Suggestion,
    status: Suggestion["status"],
    actor: string,
    outcome: string | null,
  ): Suggestion =>
    core.write((fx) => {
      const next: Suggestion = { ...suggestion, status, resolvedAt: nowIso(), resolvedBy: actor, outcome };
      repos.suggestions.update(next);
      fx.suggestions();
      return next;
    });

  const open = (id: string): Suggestion => {
    const suggestion = get(id);
    if (suggestion.status !== "open") throw new AppError("CONFLICT", `This suggestion is already ${suggestion.status}`);
    return suggestion;
  };

  /** Keeps the target's line endings, so a text with CRLF doesn't change on every line. */
  const sameLineEndings = (current: string, proposed: string): string =>
    current.includes("\r\n") && !proposed.includes("\r\n") ? proposed.replace(/\n/g, "\r\n") : proposed;

  /** A free name for the user's copy of a built-in skill: `<name>-custom`, then `-custom-2`, `-3`… */
  const copyName = (name: string): string => {
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? `${name}-custom` : `${name}-custom-${n}`;
      if (!deps.skills.find(candidate)) return candidate;
    }
  };

  /**
   * Keeps a changed built-in skill as the user's own (built-ins change with the app only), and points every setting
   * and custom automation that named the built-in at it. One write: a step that fails leaves nothing behind.
   */
  const copyBuiltin = (builtin: BoardSkill, body: string): string =>
    core.write(() => {
      const name = deps.skills.add({ name: copyName(builtin.name), body }).name;
      const ref = boardSkillRef(name);
      const settings = deps.settings.get();
      if (same(reviewSkillName(settings.reviewSkill), builtin.name)) deps.settings.update({ reviewSkill: ref });
      if (same(planSkillName(settings.planSkill), builtin.name)) deps.settings.update({ planSkill: ref });
      for (const project of deps.projects.list()) {
        if (project.reviewSkill && same(reviewSkillName(project.reviewSkill), builtin.name)) {
          deps.projects.update(project.id, { reviewSkill: ref });
        }
        if (project.planSkill && same(planSkillName(project.planSkill), builtin.name)) {
          deps.projects.update(project.id, { planSkill: ref });
        }
      }
      for (const custom of deps.customAutomations.list()) {
        if (custom.action.kind === "agent" && custom.action.skill && same(custom.action.skill, builtin.name)) {
          deps.customAutomations.update(custom.id, { action: { ...custom.action, skill: name } }, { notTheirs: true });
        }
      }
      return name;
    });

  /** Writes the change to its target and says what it did. */
  const apply = (prompt: EditablePrompt, current: string, proposed: string): string => {
    const { target } = prompt;
    switch (target.kind) {
      case "skill": {
        const skill = skillOf(target.name);
        if (skill.source === "builtin") {
          const name = copyBuiltin(skill, proposed);
          return `Saved as your own skill ${name}, and switched what used ${skill.name} to it.`;
        }
        deps.skills.update(skill.name, sameLineEndings(current, proposed));
        return `Updated the skill ${skill.name}. Every machine gets the new text with its next skill sync.`;
      }
      case "automation": {
        const custom = deps.customAutomations.get(target.automationId);
        if (custom.action.kind !== "agent") throw notFound("Editable prompt", prompt.key);
        deps.customAutomations.update(
          custom.id,
          { action: { ...custom.action, prompt: proposed.trim() } },
          { notTheirs: true },
        );
        return `Updated the prompt of custom automation ${custom.name}.`;
      }
    }
  };

  /** Why `proposed` can't be saved to the target, or null. */
  const problemWith = (prompt: EditablePrompt, current: string, proposed: string): string | null => {
    // Line endings don't count: accepting keeps the target's, and the diff the user sees ignores them.
    const normal = (text: string) => text.replace(/\r\n/g, "\n").trim();
    if (normal(proposed) === normal(current)) return "The proposed text is the same as the current text";
    if (prompt.target.kind === "skill") {
      const body = SaveSkillInput.shape.body.safeParse(proposed);
      return body.success ? null : `A skill's text: ${body.error.issues[0]?.message}`;
    }
    const custom = deps.customAutomations.get(prompt.target.automationId);
    if (custom.action.kind !== "agent") return null;
    const next = proposed.trim();
    if (next.length > CUSTOM_PROMPT_MAX)
      return `A custom automation's prompt is at most ${CUSTOM_PROMPT_MAX} characters`;
    return checkCustomDefinition({ ...custom, action: { ...custom.action, prompt: next } });
  };

  const view = (suggestion: Suggestion, known: Map<string, EditablePrompt>): SuggestionView => {
    const prompt = known.get(suggestion.targetKey);
    let current: SuggestionView["current"] = null;
    if (suggestion.status === "open") {
      try {
        current =
          prompt && promptHash(textOf(prompt)) === suggestion.baseHash ? "same" : prompt ? "changed" : "missing";
      } catch {
        current = "missing";
      }
    }
    return { ...suggestion, current, builtin: prompt?.builtin ?? false };
  };

  return {
    editable: () => [...targets().values()],

    read,

    suggest(input, actor) {
      const { target: key, baseHash, proposed, rationale, evidence } = SuggestChangeInput.parse(input);
      if (evidence.length === 0 && actor.startsWith(SAIL_IMPROVE_ACTOR_PREFIX)) {
        throw new AppError(
          "VALIDATION",
          `${SAIL_IMPROVE_TITLE} suggests nothing without evidence: name the runs or tasks, or quote the lines, in evidence`,
        );
      }
      const prompt = resolve(key);
      const current = textOf(prompt);
      if (promptHash(current) !== baseHash.trim()) {
        throw new AppError(
          "CONFLICT",
          `${prompt.title} changed since you read it (hash ${promptHash(current)}, not ${baseHash.trim()})`,
        );
      }
      const problem = problemWith(prompt, current, proposed);
      if (problem) throw new AppError("VALIDATION", problem);
      return core.write((fx) => {
        const now = nowIso();
        const previous = repos.suggestions.openFor(prompt.key);
        const replaced = previous ? close(previous, "superseded", actor, SUPERSEDED_OUTCOME) : null;
        const suggestion: Suggestion = {
          id: randomUUID(),
          targetKey: prompt.key,
          target: prompt.target,
          title: prompt.title,
          baseText: current,
          baseHash: promptHash(current),
          proposed,
          rationale,
          evidence,
          status: "open",
          actor,
          createdAt: now,
          resolvedAt: null,
          resolvedBy: null,
          outcome: null,
        };
        repos.suggestions.insert(suggestion);
        fx.suggestions();
        const firstLine = rationale.split("\n")[0]!.trim();
        deps.notifications.notify({
          kind: "suggestion",
          title: `Suggested change to ${prompt.title}`,
          body: `${actorTitle(actor)}: ${firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine}`,
          dedupeKey: `suggestion:${suggestion.id}`,
        });
        return { suggestion, replaced };
      });
    },

    list() {
      const known = targets();
      return {
        items: repos.suggestions.list(DECIDED_SHOWN).map((s) => view(s, known)),
        open: repos.suggestions.openCount(),
      };
    },

    forTarget: (key, limit = 5) => repos.suggestions.forTarget(key, limit),

    get,

    accept(id, actor) {
      const suggestion = open(id);
      let prompt: EditablePrompt;
      let current: string;
      try {
        prompt = resolve(suggestion.targetKey);
        current = textOf(prompt);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "NOT_FOUND") throw error;
        return close(suggestion, "stale", actor, "Its target is no longer in use or can't be read.");
      }
      if (promptHash(current) !== suggestion.baseHash) {
        return close(
          suggestion,
          "stale",
          actor,
          "The text changed after the agent read it, so the change wasn't applied.",
        );
      }
      return core.write(() => close(suggestion, "accepted", actor, apply(prompt, current, suggestion.proposed)));
    },

    reject(id, actor) {
      return close(open(id), "rejected", actor, null);
    },

    limitRun(runActor, { max, allowed }, by) {
      const made = repos.suggestions.list(0).filter((s) => s.status === "open" && s.actor === runActor);
      const kept: Suggestion[] = [];
      const dropped: Suggestion[] = [];
      for (const s of made) {
        const why = !allowed(s.targetKey)
          ? "Not a kind of target this automation is set to suggest changes to."
          : kept.length >= max
            ? `Over the limit of ${max} suggestions for one run, so it was dropped.`
            : null;
        if (!why) {
          kept.push(s);
          continue;
        }
        core.write((fx) => {
          dropped.push(close(s, "rejected", by, why));
          // It had replaced the target's open suggestion, which was fine as it stood: bring that one back, if
          // nothing else is open for the target now.
          const replaced = repos.suggestions
            .forTarget(s.targetKey, 10)
            .find(
              (o) =>
                o.status === "superseded" &&
                o.resolvedBy === runActor &&
                o.actor !== runActor &&
                o.outcome === SUPERSEDED_OUTCOME,
            );
          if (replaced && !repos.suggestions.openFor(s.targetKey)) {
            repos.suggestions.update({
              ...replaced,
              status: "open",
              resolvedAt: null,
              resolvedBy: null,
              outcome: null,
            });
            fx.suggestions();
          }
        });
      }
      return { kept, dropped };
    },
  };
}
