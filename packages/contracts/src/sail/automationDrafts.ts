import { z } from "zod";
import {
  AUTOMATION_BUNDLE_FORMAT,
  AUTOMATION_BUNDLE_VERSION,
  AutomationBundle,
  bundleToDefinition,
  parseAutomationBundle,
} from "./automationBundle.ts";
import { checkCustomDefinition, CreateCustomAutomationInput } from "./customAutomations.ts";
import { normalizeLabels } from "../labels.ts";

// What an agent sends to draft_automation (docs/features/sail.md#drafts): an automation in the shape of a shared file,
// kept on the board as a proposal that waits for the user's yes.

/** The most new automations waiting for the user's yes at once. */
export const AUTOMATION_DRAFTS_MAX = 20;
export const AUTOMATION_DRAFT_NOTE_MAX = 2_000;
/** As JSON, the same cap as a file picked on the import page. */
export const AUTOMATION_DRAFT_BYTES_MAX = 500_000;

/** What the agent sends: the automation in the shape of a shared file, and a note to the user. */
export const DraftAutomationInput = z.object({
  /** An `AutomationBundle`; `format` and `version` may be left out and are filled in. */
  automation: z.record(z.string(), z.unknown()),
  /** What it is for and anything the user should check, shown with it on its page. */
  note: z.string().trim().max(AUTOMATION_DRAFT_NOTE_MAX).default(""),
  /**
   * The custom automation this is a new version of: its id, its key (`custom:<id>`) or its name. The user's yes then
   * changes that automation in place, keeping its id, switches and run history.
   */
  replaces: z.string().trim().min(1).optional(),
});
export type DraftAutomationInput = z.input<typeof DraftAutomationInput>;

/** The page where the owner of a cloud board reads what an agent asks for on an automation, and says yes to it. */
export const automationRequestPath = (automationId: string): string =>
  `/settings/automations/custom/${encodeURIComponent(automationId)}/review`;

/**
 * The agent's automation as a shared file, or every problem with it, each with where it is, so an agent can fix them
 * all and send it again. Runs the checks an import runs on the definition, with the inputs at their defaults and the
 * slots empty, so one that passes can be switched on once the user fills them in.
 */
export function checkAutomationDraft(
  automation: Record<string, unknown>,
): { ok: true; bundle: AutomationBundle } | { ok: false; errors: string[] } {
  const raw = { format: AUTOMATION_BUNDLE_FORMAT, version: AUTOMATION_BUNDLE_VERSION, ...automation };
  if (JSON.stringify(raw).length > AUTOMATION_DRAFT_BYTES_MAX) {
    return { ok: false, errors: [`The automation is over ${AUTOMATION_DRAFT_BYTES_MAX} characters as JSON`] };
  }
  // A newer `version` is told as such rather than as a malformed body.
  if (typeof raw.version === "number" && raw.version > AUTOMATION_BUNDLE_VERSION) {
    const newer = parseAutomationBundle(raw);
    if (!newer.ok) return { ok: false, errors: [newer.error] };
  }
  const parsed = AutomationBundle.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
      ),
    };
  }
  const bundle = parsed.data;
  try {
    normalizeLabels(bundle.filters.labels);
  } catch (error) {
    return { ok: false, errors: [`filters.labels: ${(error as Error).message}`] };
  }
  const def = CreateCustomAutomationInput.safeParse(bundleToDefinition(bundle));
  if (!def.success) {
    return { ok: false, errors: def.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`) };
  }
  const problem = checkCustomDefinition(def.data);
  return problem ? { ok: false, errors: [problem] } : { ok: true, bundle };
}
