import type { BoardSnapshot } from "@repo/contracts";
import { loadSailStatus } from "./sail.ts";
import type { Core } from "./core.ts";
import { GENERAL_PROJECT_KEY } from "./projects.ts";
import { assembleSummaries, listTasks } from "./summaries.ts";
import type { BoardService } from "./types.ts";

/** The full board payload: visible projects, their non-archived tasks, label colours, integration and Sail status. */
export function createBoardService(core: Core): BoardService {
  return {
    snapshot(): BoardSnapshot {
      const projects = core.repos.projects.list(false);
      const visible = new Set(projects.map((p) => p.id));
      const records = listTasks(core.repos).filter((t) => visible.has(t.projectId));
      const tasks = [...assembleSummaries(core.repos, records).values()].map((t) => t.summary);
      const generalId = core.repos.settings.all().get(GENERAL_PROJECT_KEY);
      return {
        projects,
        generalProjectId: typeof generalId === "string" ? generalId : null,
        tasks,
        labelColors: core.repos.labels.colors(),
        integrations: { t3: core.t3Status() },
        sail: loadSailStatus(core.repos),
      };
    },
  };
}
