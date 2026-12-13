import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Bundles `entryPoints` (output name → source file) into ESM files in `outdir` that run on plain Node, with the
 * migrations beside them, where `openDatabase` looks: it reads them relative to its own module URL. The server's
 * release and the cloud server's image (apps/cortex/scripts/bundle.ts) are both made with it.
 */
export async function bundleServer(entryPoints: Record<string, string>, outdir: string): Promise<void> {
  rmSync(outdir, { recursive: true, force: true });
  await build({
    entryPoints,
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    // Bundled CommonJS deps call require() for Node built-ins, which ESM output lacks.
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    logLevel: "warning",
  });
  cpSync(fileURLToPath(new URL("../src/db/migrations", import.meta.url)), `${outdir}/migrations`, { recursive: true });
}
