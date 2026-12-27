import {
  BRAND_REPOSITORY,
  brandEnv,
  type CortexRelease,
  type CortexRunBy,
  type CortexUpdate,
  releaseNotesUrl,
  runnerInstallCommand,
} from "@repo/contracts";

// What the sandbox's Settings → Cortex shows of new versions (PUT /api/demo/cortex-update), since a build from source
// has none: an update on each kind of host, a pre-release, and one that is up to date.

const VERSION = "1.4.2";
const NEWER = "1.5.0";

export const DEMO_CORTEX_UPDATES = [
  "up-to-date",
  "not-checked",
  "service",
  "docker",
  "railway",
  "desktop",
  "other",
  "docker-prerelease",
  "docker-from-prerelease",
  "railway-prerelease",
] as const;
export type DemoCortexUpdate = (typeof DEMO_CORTEX_UPDATES)[number];

export function demoCortexUpdate(example: DemoCortexUpdate, now: number): CortexUpdate {
  const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  const release = (version: string): CortexRelease => ({
    version,
    prerelease: version.includes("-"),
    url: BRAND_REPOSITORY ? releaseNotesUrl(BRAND_REPOSITORY, version) : "https://example.com/releases",
    publishedAt: ago(50),
  });
  const on = (runBy: CortexRunBy, over: Partial<CortexUpdate> = {}): CortexUpdate => ({
    version: VERSION,
    runBy,
    checkedAt: ago(3),
    release: release(NEWER),
    installCommand: null,
    ...over,
  });
  switch (example) {
    case "up-to-date":
      return on("docker", { release: null });
    case "not-checked":
      return on("docker", { release: null, checkedAt: null });
    case "service":
      return on("service", {
        installCommand: runnerInstallCommand(NEWER, { env: { [brandEnv("CORTEX_BIND")]: "private" } }),
      });
    case "desktop":
      return on("desktop", { release: null, checkedAt: null });
    case "docker-prerelease":
      return on("docker", { version: "1.5.0-rc.1", release: release("1.5.0-rc.2") });
    case "docker-from-prerelease":
      return on("docker", { version: "1.5.0-rc.2" });
    case "railway-prerelease":
      return on("railway", { version: "1.5.0-rc.1", release: release("1.5.0-rc.2") });
    case "docker":
    case "railway":
    case "other":
      return on(example);
  }
}
