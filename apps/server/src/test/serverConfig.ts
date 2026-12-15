import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND } from "@repo/contracts";
import type { Config } from "../config.ts";
import { harnessHomesFrom } from "../services/skillSync.ts";

/**
 * The config of a whole server for a test: a free port, a new temp data dir (the test removes `homeDir`) and nothing of
 * the developer's own.
 */
export function serverConfig(overrides: Partial<Config> = {}): Config {
  const homeDir = overrides.homeDir ?? mkdtempSync(join(tmpdir(), `${BRAND.id}-server-`));
  return {
    role: "board",
    port: 0,
    webPort: 5317,
    host: "127.0.0.1",
    bind: "loopback",
    homeDir,
    dbPath: join(homeDir, "data.sqlite"),
    token: null,
    webDist: null,
    t3Home: "/nonexistent",
    pollers: false,
    userHome: "/nonexistent",
    harnessHomes: harnessHomesFrom({}, "/nonexistent"),
    sessionDirs: {
      claudeDir: "/nonexistent/.claude",
      copilotDir: "/nonexistent/.copilot",
      antigravityDir: "/nonexistent/.gemini/antigravity-cli",
      antigravityAppDir: "/nonexistent/.gemini/antigravity",
      codexHome: "/nonexistent/.codex",
    },
    worktreesDir: join(homeDir, "worktrees"),
    attachmentsDir: join(homeDir, "attachments"),
    modelPricesPath: join(homeDir, "model-prices.json"),
    ...overrides,
  };
}

/**
 * A Cortex for this computer, as `pnpm sandbox --cortex` runs one (ADR 0041): `local` sign-in, and this computer's
 * runner inside it with a temp data dir of its own (the test removes it too) and nothing of the developer's. `runner:
 * false` leaves the runner out.
 */
export function localCortexConfig(
  overrides: Partial<Config> = {},
  { runner = true, runnerHome }: { runner?: boolean; runnerHome?: string } = {},
): Config {
  const base = serverConfig({ role: "cortex", ...overrides });
  const { userHome, harnessHomes, t3Home, sessionDirs } = base;
  return {
    ...base,
    signIn: {
      provider: { kind: "local" },
      ownerEmail: "",
      redirectUrl: null,
      cookieSecret: "a cookie secret that only tests use",
    },
    localRunner: runner
      ? {
          homeDir: runnerHome ?? mkdtempSync(join(tmpdir(), `${BRAND.id}-runner-`)),
          port: 0,
          userHome,
          harnessHomes,
          t3Home,
          sessionDirs,
        }
      : null,
    ...overrides,
  };
}
