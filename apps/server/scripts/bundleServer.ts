import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Bundles `entryPoints` (output name → source file) into ESM files in `outdir` that run on plain Node, with the
 * migrations beside them, where `openDatabase` looks: it reads them relative to its own module URL. The server's
 * release and the cloud server's image (apps/cortex/scripts/bundle.ts) are both made with it.
 *
 * The code stays in memory for as long as the server runs, so it is written small: no spaces or comments (names stay, for
 * stack traces), the licences in a file beside it, and only ASCII, as one character outside Latin-1 makes V8 hold all of
 * it at two bytes a character. esbuild escapes them everywhere but in a regular expression and a `String.raw` text, which
 * write them as `\u2026` in the source (bundleServer.test.ts).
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
    minifyWhitespace: true,
    // Lines short enough that an uncaught error, which prints the line it came from, doesn't print the whole server.
    lineLimit: 500,
    legalComments: "external",
    logLevel: "warning",
  });
  cpSync(fileURLToPath(new URL("../src/db/migrations", import.meta.url)), `${outdir}/migrations`, { recursive: true });
}
