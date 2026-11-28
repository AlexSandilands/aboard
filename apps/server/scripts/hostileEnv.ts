// Runs the server suite with the environment an agent on a runner service used to inherit: the service's own
// variables and an Autopilot push guard that refuses every push. The vitest setup normally removes them
// (src/test/inheritedEnv.ts); this keeps them, so it proves the fixtures and wiring don't depend on that cleanup.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAND, brandEnv } from "@repo/contracts";
import { folderGuardEnv } from "../src/autopilot/pushGuard.ts";
import { KEEP_INHERITED_ENV } from "../src/test/inheritedEnv.ts";

const root = mkdtempSync(join(tmpdir(), `${BRAND.id}-hostile-env-`));
const hooks = join(root, "hooks");
mkdirSync(hooks);
const prePush = join(hooks, "pre-push");
writeFileSync(prePush, "#!/bin/sh\necho 'refused by the hostile-env push guard' >&2\nexit 1\n");
chmodSync(prePush, 0o755);
// A launcher in the layout the install script makes, so the self-updater would find an install to update.
const release = join(root, "releases", "0.0.0");
const launcher = join(release, "bin", BRAND.id);
mkdirSync(join(release, "bin"), { recursive: true });
writeFileSync(launcher, "");
symlinkSync(release, join(root, "current"), "junction");

const result = spawnSync("pnpm", ["exec", "vitest", "run", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    [KEEP_INHERITED_ENV]: "1",
    [brandEnv("SERVICE")]: "1",
    [brandEnv("LAUNCHER")]: launcher,
    ...folderGuardEnv(hooks.replace(/\\/g, "/")),
  },
});
rmSync(root, { recursive: true, force: true });
process.exit(result.status ?? 1);
