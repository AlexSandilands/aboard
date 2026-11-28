import { brandEnv } from "@repo/contracts";

/**
 * Variables a parent may pass down that would point the fixtures' git somewhere else: an Autopilot push guard
 * (core.hooksPath in GIT_CONFIG_PARAMETERS refuses the fixtures' `git push origin main`), another repository, an
 * ssh command. Named one by one, not all GIT_*: the fixture sets GIT_CONFIG_GLOBAL and GIT_CONFIG_NOSYSTEM itself.
 */
export const GIT_REDIRECTS = /^GIT_(CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)|DIR|WORK_TREE|INDEX_FILE|SSH_COMMAND)$/;

/** Whether a test's process should not inherit `name`: a git redirect or one of the board's own variables. */
const isInheritedOnly = (name: string): boolean => {
  const upper = name.toUpperCase();
  return GIT_REDIRECTS.test(upper) || upper.startsWith(brandEnv("").toUpperCase());
};

/** `process.env` without the variables a test's processes must not inherit. */
export const testEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !isInheritedOnly(key)));
