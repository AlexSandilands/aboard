import {
  SAIL_IMPROVE,
  SAIL_ORCHESTRATE,
  SAIL_START_PLANNED,
  type SailConfig,
  type SailEngineSettings,
} from "./sail.ts";
import { SAIL_DIGEST } from "./digest.ts";
import { describeCustomTrigger, type CustomDefinition } from "./customAutomations.ts";
import { SAIL_MERGE_EPIC_PRS } from "./delivery.ts";
import { SAIL_FIX_PRS, SAIL_REVIEW_PRS, resolvePrReviewers } from "./prReview.ts";
import { SAIL_RECURRING, WEEKDAY_NAMES } from "./recurring.ts";

// One sentence per automation, read from its effective config, for the top of its detail in Settings → Sail:
// what it watches for and what it does, in the words the user would use. Pure, so the web and tests share it.

const AUTO_ARCHIVE = "auto_archive";

const num = (config: SailConfig, key: string, fallback: number): number =>
  typeof config[key] === "number" ? config[key] : fallback;
const str = (config: SailConfig, key: string, fallback: string): string =>
  typeof config[key] === "string" && config[key] !== "" ? config[key] : fallback;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** "the default workflow", or "the tdd-first skill": a skill ref (`{ source, name }`) as a phrase. */
function skillPhrase(value: unknown, builtin: string): string {
  if (value && typeof value === "object" && "name" in value && typeof value.name === "string" && value.name !== "") {
    return `the ${value.name} skill`;
  }
  return builtin;
}

/** "a, b and c". */
function listPhrase(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** A prompt's first line, cut to about 60 characters. */
function promptGist(prompt: string): string {
  const line = prompt.trim().split("\n")[0]!.trim();
  return line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line;
}

function customSentence(custom: CustomDefinition): string {
  const when = describeCustomTrigger(custom.trigger);
  const action = custom.action;
  switch (action.kind) {
    case "agent": {
      const gist = promptGist(action.prompt);
      // The quote closes the sentence when the prompt's own line already ends one.
      const ask = `ask an agent: "${gist}"${/[.!?…]$/.test(gist) ? "" : "."}`;
      return action.check
        ? `${when}, run a ${action.check.language} check script and, for each item it prints, ${ask}`
        : `${when}, ${ask}`;
    }
    case "shell":
      return `${when}, run \`${promptGist(action.command)}\`.`;
    case "script":
      return `${when}, run a ${action.language} script.`;
  }
}

/**
 * What an automation does, given its effective config (defaults and every scope's keys). A custom automation is described from its trigger and action; anything unknown falls back to
 * its description.
 * `zone` is the board's, for a reader in another one: it is named behind the digest's time, which the board itself keeps.
 * A cloud board's schedules go by its own clock too, wherever they run (ADR 0044).
 */
export function automationSentence(
  automation: { key: string; description: string },
  config: SailConfig,
  options: { custom?: CustomDefinition | null; zone?: string | null } = {},
): string {
  if (options.custom) return customSentence(options.custom);
  switch (automation.key) {
    case SAIL_START_PLANNED:
      return `When a Planned task is flagged for Sail, has a plan and nothing blocks it, start an agent on it following ${skillPhrase(config.skill, "the default workflow")}.`;
    case SAIL_ORCHESTRATE:
      return `Every ${plural(num(config, "everyMinutes", 30), "minute")}, if a project has work in flight, an agent looks it over: nudges or restarts stalled threads, retries failed runs, lists what's ready to merge and flags what needs you.`;
    case SAIL_IMPROVE:
      return `Every ${WEEKDAY_NAMES[Number(str(config, "weekday", "1"))] ?? "Monday"} at ${str(config, "time", "07:00")}, an agent reads the last ${plural(num(config, "lookBackDays", 7), "day")} of runs, failures and review rounds and suggests up to ${plural(num(config, "maxSuggestions", 3), "change")} to the prompts and skills agents run with. Nothing changes until you accept it in Settings → Suggestions.`;
    case SAIL_REVIEW_PRS: {
      const rounds = `, up to ${plural(num(config, "rounds", 3), "round")} per PR`;
      const drafts = config.reviewDrafts === true ? " (drafts too)" : "";
      const reviewers = resolvePrReviewers(null, config).length;
      const review = reviewers > 1 ? `have ${reviewers} independent reviewers review it` : "review it";
      return `When a task's PR${drafts} gets new commits, ${review} with ${skillPhrase(config.skill, "the built-in review skill")} and post the findings on it as comments${rounds}. Also review open PRs by the people you choose that no task links to: ask for changes or hand them to you. A clean one is approved where you allow it, and otherwise waits for you.`;
    }
    case SAIL_FIX_PRS: {
      const triggers = [
        config.onChecks !== false && "failing checks",
        config.onConflicts !== false && "conflicts",
        config.onChangesRequested !== false && "a review requesting changes",
        config.onComments !== false && "new review comments",
        config.onSummaries !== false && "review summaries or PR comments asking for changes",
        config.onSailReview !== false &&
          `findings from Sail's review at ${str(config, "fixThreshold", "major")} or above`,
      ].filter((t): t is string => typeof t === "string");
      return triggers.length === 0
        ? "Every trigger is off, so it never fixes anything."
        : `When a task's PR has ${listPhrase(triggers)}, send an agent to fix it.`;
    }
    case SAIL_MERGE_EPIC_PRS:
      return config.intoMain === true
        ? "When a task's PR is reviewed, green and mergeable, merge it: into its epic's branch if the epic has one, or into main if you flagged the task Auto-merge."
        : "When a task's PR into its epic's branch is reviewed, green and mergeable, merge it into that branch. Into main is off, so nothing merges into main.";
    case SAIL_RECURRING:
      return "Make a task from a template whenever a recurring rule, in any project, comes due.";
    case AUTO_ARCHIVE:
      return `Archive tasks that have been in Done for ${plural(num(config, "days", 14), "day")}, and finished epics with their tasks.`;
    case SAIL_DIGEST: {
      const days = config.weekdaysOnly === true ? "Every weekday" : "Every day";
      const what = config.mode === "summarised" ? "an agent's summary" : "a plain list";
      return `${days} at ${str(config, "time", "09:00")}${options.zone ? ` (${options.zone})` : ""}, write ${what} of what changed on the board.`;
    }
    default:
      return automation.description;
  }
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** The engine's limits in one line, for the status strip: "1 at a time · no caps · quiet 22:00–07:00 (off)". */
export function limitsSummary(
  engine: Pick<SailEngineSettings, "maxConcurrent" | "dailyRunCap" | "dailySpendCapUsd" | "quietHours" | "dryRun">,
): string {
  const caps = [
    engine.dailyRunCap !== null && `${plural(engine.dailyRunCap, "run")} a day`,
    engine.dailySpendCapUsd !== null && `${usd(engine.dailySpendCapUsd)} a day`,
  ].filter((c): c is string => typeof c === "string");
  const quiet = engine.quietHours.enabled
    ? `quiet ${engine.quietHours.start}–${engine.quietHours.end}`
    : "no quiet hours";
  return [
    `${engine.maxConcurrent} at a time`,
    caps.length > 0 ? caps.join(", ") : "no caps",
    quiet,
    ...(engine.dryRun ? ["dry run"] : []),
  ].join(" · ");
}

/** Today's runs and spend for the strip: "7 runs today · $1.12". */
export function todaySummary(today: { agentRuns: number; spendUsd: number }): string {
  return `${plural(today.agentRuns, "agent run")} today · ${usd(today.spendUsd)}`;
}
