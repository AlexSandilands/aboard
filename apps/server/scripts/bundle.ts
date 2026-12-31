/**
 * Bundles the server into one ESM file (`dist/server.mjs`) that runs on plain Node or an Electron
 * utilityProcess, with no tsx or node_modules at runtime, and its migrations next to it.
 *
 * `--tarballs [platform...]` then builds the headless server release from it (scripts/tarball.ts): every platform
 * when none is named.
 */
import { fileURLToPath } from "node:url";
import { BRAND } from "../../../packages/contracts/src/brand.ts";
import { SERVER_PLATFORMS, isServerPlatform } from "../../../packages/contracts/src/fleet/runnerInstall.ts";
import { bundleServer } from "./bundleServer.ts";
import { buildServerTarballs } from "./tarball.ts";

// pnpm forwards a literal "--" when the caller used one to separate its own flags.
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const tarballs = args[0] === "--tarballs";
const platforms = tarballs ? args.slice(1) : [];
const unknown = tarballs ? platforms.find((arg) => !isServerPlatform(arg)) : args[0];
if (unknown !== undefined) {
  console.error(`unknown argument "${unknown}" (--tarballs [${SERVER_PLATFORMS.join(" | ")} ...])`);
  process.exit(2);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const outdir = `${root}dist`;

// The command line comes with every server and with the desktop app (docs/features/cli.md#getting-it).
await bundleServer({ server: `${root}src/main.ts`, cli: `${root}../cli/src/main.ts` }, outdir);
console.log(`bundled ${outdir}/server.mjs and cli.mjs`);

if (tarballs) {
  await buildServerTarballs({
    distDir: outdir,
    webDir: `${root}../web/dist`,
    outDir: `${root}release`,
    cacheDir: `${root}node_modules/.cache/node-runtime`,
    version: BRAND.version,
    platforms: platforms.length > 0 ? platforms.filter(isServerPlatform) : SERVER_PLATFORMS,
  });
}
