import { isInheritedGitConfig, isServerOnlyVariable } from "../integrations/childEnv.ts";

/**
 * Variables a parent may pass down that would point the fixtures' git somewhere else, besides the git config
 * childEnvironment drops (an Autopilot push guard, whose core.hooksPath refuses the fixtures' `git push origin main`):
 * another repository or an ssh command. Named one by one, not all GIT_*: the fixture sets GIT_CONFIG_GLOBAL and
 * GIT_CONFIG_NOSYSTEM itself.
 */
const GIT_REPOSITORY_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE|SSH_COMMAND)$/;

/** Whether `name` would point a test's git somewhere other than its fixture. */
export const isGitRedirect = (name: string): boolean =>
  isInheritedGitConfig(name) || GIT_REPOSITORY_ENV.test(name.toUpperCase());

/** `process.env` without git redirects and the board's own variables, for the processes a test starts. */
export const testEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !isGitRedirect(key) && !isServerOnlyVariable(key)));
