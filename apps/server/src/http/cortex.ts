import type { Hono } from "hono";
import { needsRunner } from "../errors.ts";
import { errorResponse } from "./respond.ts";

/**
 * The routes that reach the user's computer without going through the integrations (integrations/cortex.ts) or a
 * service that refuses by itself, and what each does, for the cortex role (docs/features/cortex.md).
 */
const REFUSED: readonly (readonly [methods: string[], path: string, feature: string])[] = [
  [["GET"], "/api/fs/browse", "Browsing folders"],
  [["GET", "POST"], "/api/skill-sync", "Installing the board's skill into agent apps"],
  [["GET", "POST"], "/api/skill-sync/*", "Installing the board's skill into agent apps"],
  [["POST"], "/api/sail/custom/test-script", "Running a script"],
  [["GET"], "/api/tasks/:id/review-prompt", "Local review"],
  [["POST"], "/api/sail/orchestrate/:id/run", "Running Orchestrate"],
];

/** Registered before the API routes, so these answer in their place. */
export function registerCortexRefusals(app: Hono): void {
  for (const [methods, path, feature] of REFUSED) {
    app.on(methods, path, (c) => errorResponse(c, needsRunner(feature)));
  }
}
