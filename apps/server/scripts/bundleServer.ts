import { cpSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

/** What brand.ts reads of the root package.json. esbuild takes a JSON file whole, and with it the author's address. */
const BRAND_FIELDS = new Set(["name", "displayName", "version", "repository"]);
const brandOnly: Plugin = {
  name: "brand-only",
  setup(bundler) {
    bundler.onLoad({ filter: /[\\/]package\.json$/ }, ({ path }) => {
      if (path !== fileURLToPath(new URL("../../../package.json", import.meta.url))) return null;
      const all = Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
      return {
        contents: JSON.stringify(Object.fromEntries(all.filter(([field]) => BRAND_FIELDS.has(field)))),
        loader: "json",
      };
    });
  },
};

/**
 * Bundles `entryPoints` (output name → source file) into ESM files in `outdir` that run on plain Node, with the
 * migrations beside them, where `openDatabase` looks: it reads them relative to its own module URL. The server's
 * release and the cloud server's image (apps/cortex/scripts/bundle.ts) are both made with it.
 *
 * The code stays in memory for as long as the server runs, so it is written small: no spaces or comments (names stay, for
 * stack traces), the licences in a file beside it, and only ASCII, as one character outside Latin-1 makes V8 hold all of
 * it at two bytes a character. esbuild escapes them everywhere but in a regular expression and a `String.raw` text, which
 * write them as `\u2026` in the source: the build fails until they do.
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
    plugins: [brandOnly],
    minifyWhitespace: true,
    // Lines short enough that an uncaught error, which prints the line it came from, doesn't print the whole server.
    lineLimit: 500,
    legalComments: "external",
    logLevel: "warning",
  });
  for (const name of Object.keys(entryPoints)) {
    const code = readFileSync(`${outdir}/${name}.mjs`, "utf8");
    const wide = [...code.matchAll(/[^\n]{0,60}[^\p{ASCII}][^\n]{0,20}/gu)].map(([around]) => around);
    if (wide.length > 0) throw new Error(`Write these characters of ${name}.mjs as escapes:\n${wide.join("\n")}`);
  }
  cpSync(fileURLToPath(new URL("../src/db/migrations", import.meta.url)), `${outdir}/migrations`, { recursive: true });
}
