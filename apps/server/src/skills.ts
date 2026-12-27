import { parseSkillFrontmatter, type SkillInfo } from "@repo/contracts";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Folders that hold Agent Skills (`<name>/SKILL.md`), as the harnesses that read them define them: Claude
 * Code, Copilot, Codex, Antigravity (`~/.gemini/config/skills` and its CLI's own `~/.gemini/antigravity-cli/skills`; in a
 * project `.gemini/skills` and `.agent/skills`) and the cross-harness `.agents` convention.
 */
const GLOBAL_ROOTS = [
  ".claude/skills",
  ".copilot/skills",
  ".codex/skills",
  ".gemini/config/skills",
  ".gemini/antigravity-cli/skills",
  ".agents/skills",
];
const PROJECT_ROOTS = [".claude/skills", ".github/skills", ".gemini/skills", ".agent/skills", ".agents/skills"];

/**
 * What was made of some files, kept until one of them changes: a runner is asked about the same skills by every board, at
 * every connection.
 */
export interface FileMemo {
  /**
   * What `make` makes of the texts of `paths` (null for one that isn't a file that can be read), from memory while none
   * changed since. `key` says what is made of them.
   */
  of<T>(key: string, paths: readonly string[], make: (texts: Array<string | null>) => T): Promise<T>;
}

/**
 * How long a file must have been left alone before what was made of it is kept: a second change within a clock tick of the
 * first, to the same size, would leave it looking unchanged.
 */
const SETTLED_MS = 2_000;

export function createFileMemo(deps: { read?: (path: string) => Promise<string>; now?: () => number } = {}): FileMemo {
  const read = deps.read ?? ((path) => readFile(path, "utf8"));
  const now = deps.now ?? Date.now;
  const kept = new Map<string, { stamp: string; made: unknown }>();
  /** What changes whenever the file does, and when that was; null for no file. */
  const look = async (path: string): Promise<{ stamp: string; changedAt: number } | null> => {
    try {
      const s = await stat(path, { bigint: true });
      if (!s.isFile()) return null;
      return {
        stamp: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":"),
        changedAt: Number(s.mtimeMs > s.ctimeMs ? s.mtimeMs : s.ctimeMs),
      };
    } catch {
      return null;
    }
  };
  return {
    async of<T>(key: string, paths: readonly string[], make: (texts: Array<string | null>) => T): Promise<T> {
      const id = [key, ...paths].join("\0");
      const seen = await Promise.all(paths.map(look));
      const stamp = seen.map((file) => file?.stamp ?? "").join("|");
      const known = kept.get(id);
      if (known?.stamp === stamp) return known.made as T;
      kept.delete(id);
      const texts = await Promise.all(seen.map(async (file, i) => (file ? read(paths[i]!).catch(() => null) : null)));
      const made = make(texts);
      const settled = seen.every((file, i) => (file ? texts[i] !== null && now() - file.changedAt > SETTLED_MS : true));
      if (settled && seen.some((file) => file !== null)) kept.set(id, { stamp, made });
      return made;
    },
  };
}

async function skillsIn(dir: string, source: SkillInfo["source"], root: string, files: FileMemo): Promise<SkillInfo[]> {
  const entries = await readdir(dir).catch((): string[] => []);
  const found = await Promise.all(
    entries.map(async (entry): Promise<SkillInfo | null> => {
      const path = join(dir, entry, "SKILL.md");
      const meta = await files.of("frontmatter", [path], ([text]) =>
        text == null ? null : parseSkillFrontmatter(text.slice(0, 4096)),
      );
      // Null: not a skill folder.
      return meta && { source, name: meta.name ?? entry, description: meta.description, path, root };
    }),
  );
  return found.filter((skill) => skill !== null);
}

/** Skills installed for the user (under `homeDir`) and in the project's workspace, by source then name. */
export async function discoverSkills(
  opts: { homeDir: string; workspaceRoot?: string | null },
  files: FileMemo = createFileMemo(),
): Promise<SkillInfo[]> {
  const { homeDir, workspaceRoot } = opts;
  const global = (
    await Promise.all(GLOBAL_ROOTS.map((root) => skillsIn(join(homeDir, root), "global", `~/${root}`, files)))
  ).flat();
  const project = workspaceRoot
    ? (
        await Promise.all(PROJECT_ROOTS.map((root) => skillsIn(join(workspaceRoot, root), "project", root, files)))
      ).flat()
    : [];
  const byName = (a: SkillInfo, b: SkillInfo) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root);
  return [...project.sort(byName), ...global.sort(byName)];
}

/** The text of an installed skill (its folder or its frontmatter name) from the user's own skills, or null. */
export async function readInstalledSkill(homeDir: string, name: string, files?: FileMemo): Promise<string | null> {
  const found = (await discoverSkills({ homeDir }, files)).find((s) => s.name === name);
  return found ? readFile(found.path, "utf8").catch(() => null) : null;
}
