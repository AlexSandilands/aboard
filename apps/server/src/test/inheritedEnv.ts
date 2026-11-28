import { isServerOnlyVariable } from "../integrations/childEnv.ts";

// Vitest setup: the suite runs without the variables a board or runner passes its children, so `pnpm check` behaves
// the same on a desktop, in an Autopilot run (whose push guard is GIT_CONFIG_PARAMETERS) and under a runner service
// (SERVICE=1, LAUNCHER). The fixtures and wiring cope with them on their own; `test:hostile-env` keeps them, to
// prove it.
export const KEEP_INHERITED_ENV = "TEST_KEEP_INHERITED_ENV";

if (process.env[KEEP_INHERITED_ENV] !== "1") {
  for (const key of Object.keys(process.env)) {
    if (isServerOnlyVariable(key)) delete process.env[key];
  }
}
