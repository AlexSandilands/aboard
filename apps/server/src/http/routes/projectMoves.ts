import {
  MOVED_TASKS_PATH,
  PROJECT_MOVES_PATH,
  ProjectMoveInput,
  ProjectMovePreviewInput,
  REPOSITORY_ELSEWHERE_PATH,
  repositoryAddressOf,
  TASK_MOVES_PATH,
  TaskMoveInput,
  TaskMoveRequest,
} from "@repo/contracts";
import type { Hono } from "hono";
import type { AppContext } from "../../app.ts";
import type { BoardScope } from "../../boards/types.ts";
import { handle, parseBody } from "../respond.ts";
import { boardsOwnerOnly } from "./boards.ts";

/**
 * Moving one of this board's projects (ADR 0040), or some of its tasks (ADR 0059), to another board of the server. The
 * owner's alone, as changing boards is: no agent's credential or tool does it.
 */
export function registerProjectMoveRoutes(
  app: Hono,
  { config, server }: { config: AppContext["config"]; server: Pick<BoardScope, "boardId" | "projectMoves"> },
): void {
  // Where this board's tasks went: anyone who can read the board may follow its old numbers.
  app.get(
    MOVED_TASKS_PATH,
    handle((c) => c.json(server.projectMoves().movedAway(server.boardId))),
  );
  const owners = boardsOwnerOnly(config);
  for (const path of [PROJECT_MOVES_PATH, TASK_MOVES_PATH]) {
    app.use(path, owners);
    app.use(`${path}/*`, owners);
  }
  app.get(
    REPOSITORY_ELSEWHERE_PATH,
    handle((c) => {
      const address = repositoryAddressOf(c.req.query("address") ?? "");
      return c.json(address ? server.projectMoves().repositoryElsewhere(server.boardId, address) : []);
    }),
  );
  app.post(
    `${PROJECT_MOVES_PATH}/preview`,
    handle(async (c) =>
      c.json(server.projectMoves().preview(server.boardId, await parseBody(c, ProjectMovePreviewInput))),
    ),
  );
  app.post(
    PROJECT_MOVES_PATH,
    handle(async (c) => c.json(await server.projectMoves().move(server.boardId, await parseBody(c, ProjectMoveInput)))),
  );
  app.post(
    `${TASK_MOVES_PATH}/preview`,
    handle(async (c) => c.json(server.projectMoves().previewTasks(server.boardId, await parseBody(c, TaskMoveInput)))),
  );
  app.post(
    TASK_MOVES_PATH,
    handle(async (c) =>
      c.json(await server.projectMoves().moveTasks(server.boardId, await parseBody(c, TaskMoveRequest))),
    ),
  );
}
