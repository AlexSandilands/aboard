import type { Db } from "../database.ts";
import { createActivityRepo } from "./activity.ts";
import { createProjectFoldersRepo } from "./projectFolders.ts";
import { createAttachmentsRepo } from "./attachments.ts";
import { createAttentionDismissalsRepo } from "./attentionDismissals.ts";
import { createPasskeysRepo } from "./passkeys.ts";
import { createConnectorAccessRepo } from "./connectorAccess.ts";
import { createDevicesRepo } from "./devices.ts";
import { createSailAutoPausesRepo } from "./sailAutoPauses.ts";
import { createSailCustomRepo } from "./sailCustom.ts";
import { createSailDraftsRepo } from "./sailDrafts.ts";
import { createSailRecurringRepo } from "./sailRecurring.ts";
import { createSailRunsRepo } from "./sailRuns.ts";
import { createSailSettingsRepo } from "./sailSettings.ts";
import { createSailWorkRepo } from "./sailWork.ts";
import { createLogbookRepo } from "./logbook.ts";
import { createHoldsRepo } from "./holds.ts";
import { createMachinePicksRepo } from "./machinePicks.ts";
import { createMachineUptimeRepo } from "./machineUptime.ts";
import { createImageCopiesRepo } from "./imageCopies.ts";
import { createSecretsRepo } from "./secrets.ts";
import { createImportsRepo } from "./imports.ts";
import { createLabelsRepo } from "./labels.ts";
import { createLinksRepo } from "./links.ts";
import { createFleetRepo } from "./fleet.ts";
import { createNotificationsRepo } from "./notifications.ts";
import { createPlansRepo } from "./plans.ts";
import { createProjectsRepo } from "./projects.ts";
import { createRelationsRepo } from "./relations.ts";
import { createRepoPrReviewsRepo } from "./repoPrReviews.ts";
import { createReviewsRepo } from "./reviews.ts";
import { createSessionUsageRepo } from "./sessionUsage.ts";
import { createSettingsRepo } from "./settings.ts";
import { createSkillsRepo } from "./skills.ts";
import { createSocialRepo } from "./social.ts";
import { createSql } from "./sql.ts";
import { createSuggestionsRepo } from "./suggestions.ts";
import { createTemplatesRepo } from "./templates.ts";
import { createTasksRepo } from "./tasks.ts";
import { createTaskSessionRequestsRepo } from "./taskSessionRequests.ts";
import { createWorkingCopiesRepo } from "./workingCopies.ts";

/** Whether this runner's board has the approval gate, in `runner_state`. */
export const GATED_STATE = "approvals";

/**
 * All table repositories over one database. `inCloud` is the cortex role's: tasks run only on machines, so a summary
 * says when one has none to start on.
 */
export function createRepos(db: Db, { inCloud = false }: { inCloud?: boolean } = {}) {
  const sql = createSql(db);
  const workingCopies = createWorkingCopiesRepo(sql);
  return {
    inCloud,
    /**
     * Whether nothing starts without the owner's approval (services/approvals.ts): a cloud board, and a machine whose
     * board says it has the gate.
     */
    gated: (): boolean => inCloud || workingCopies.state(GATED_STATE) === "1",
    projects: createProjectsRepo(sql),
    tasks: createTasksRepo(sql),
    plans: createPlansRepo(sql),
    attachments: createAttachmentsRepo(sql),
    attentionDismissals: createAttentionDismissalsRepo(sql),
    links: createLinksRepo(sql),
    logbook: createLogbookRepo(sql),
    imageCopies: createImageCopiesRepo(sql),
    secrets: createSecretsRepo(sql),
    imports: createImportsRepo(sql),
    labels: createLabelsRepo(sql),
    relations: createRelationsRepo(sql),
    reviews: createReviewsRepo(sql),
    settings: createSettingsRepo(sql),
    skills: createSkillsRepo(sql),
    templates: createTemplatesRepo(sql),
    sailSettings: createSailSettingsRepo(sql),
    sailRuns: createSailRunsRepo(sql),
    sailRecurring: createSailRecurringRepo(sql),
    sailCustom: createSailCustomRepo(sql),
    sailDrafts: createSailDraftsRepo(sql),
    sailAutoPauses: createSailAutoPausesRepo(sql),
    sailWork: createSailWorkRepo(sql),
    notifications: createNotificationsRepo(sql),
    social: createSocialRepo(sql),
    suggestions: createSuggestionsRepo(sql),
    repoPrReviews: createRepoPrReviewsRepo(sql),
    taskSessionRequests: createTaskSessionRequestsRepo(sql),
    sessionUsage: createSessionUsageRepo(sql),
    activity: createActivityRepo(sql),
    projectFolders: createProjectFoldersRepo(sql),
    devices: createDevicesRepo(sql),
    connectors: createConnectorAccessRepo(sql),
    passkeys: createPasskeysRepo(sql),
    fleet: createFleetRepo(sql),
    holds: createHoldsRepo(sql),
    machinePicks: createMachinePicksRepo(sql),
    machineUptime: createMachineUptimeRepo(sql),
    workingCopies,
  };
}
export type Repos = ReturnType<typeof createRepos>;
