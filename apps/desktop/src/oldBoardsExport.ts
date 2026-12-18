import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// Writing the old board server's boards to the file the owner chose (#410), with the server's `old-boards export`.

/**
 * Runs `run`, which writes a board file at the path it is given, and puts what it wrote in place of `file` only once it
 * is whole: a file of that name the owner chose to replace stays as it was until then, and a failed export leaves
 * nothing behind. It writes first in a folder of its own beside the file, so a rename puts it in place and nothing else
 * there is touched. What it said names `file`, not the path it wrote first.
 */
export async function exportReplacing(
  file: string,
  run: (path: string) => Promise<{ code: number | null; output: string }>,
): Promise<{ ok: boolean; lines: string }> {
  let folder: string | null = null;
  try {
    folder = mkdtempSync(join(dirname(file), `.${basename(file)}.exporting-`));
    const temp = join(folder, basename(file));
    const { code, output } = await run(temp);
    const lines = output.replaceAll(temp, file);
    if (code !== 0 || !existsSync(temp)) return { ok: false, lines };
    renameSync(temp, file);
    return { ok: true, lines };
  } catch (error) {
    return { ok: false, lines: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      if (folder) rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      // What it says is what the export did; a folder left behind is only that.
      console.warn(`couldn't remove ${folder}:`, error);
    }
  }
}
