import {
  brandEnv,
  SKILL_BODY_MAX,
  SkillSyncHarness,
  type ReportedSkill,
  type SkillSyncHarnessResult,
  type SkillsSyncResult,
  type SyncedSkill,
} from "@repo/contracts";
import { mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createTurns, type Turns } from "../integrations/sharing.ts";
import { createFileMemo, discoverSkills, readInstalledSkill, type FileMemo } from "../skills.ts";
import { track } from "../integrations/loopMonitor.ts";
import type { Core } from "./core.ts";
import { promptHash } from "./suggestions.ts";

// The machine's side of the board's skills (docs/features/mcp.md#the-boards-skills): Cortex sends the whole list a
// machine should have (`skills.sync`), and a run the skill its automation names; this writes them into each agent
// app's global skill folder. Only a copy that is still as the board last wrote it is ever rewritten or taken away, so
// one the user changed on the machine stays theirs until Cortex says to write over it, and the app's other skills are never touched.
// It all waits on the disk rather than block on it: a runner may share its event loop with Cortex or the desktop app.

/**
 * In the board's own settings here: what the board installed where. Each board of the server keeps its own, so one
 * board's sync never takes away what another installed.
 */
export const SKILL_INSTALLS_KEY = "skillInstalls";

interface Installed {
  /** Hash of the SKILL.md and the files beside it, as the board last wrote (or adopted) them. */
  hash: string;
  /** The files beside SKILL.md it wrote, by their path in the folder. */
  files: string[];
  /**
   * The folder was there before the board's first copy (one the user made, adopted because its text was the same, or
   * written over): taking the skill away only forgets it, so a skill the board never made isn't deleted.
   */
  adopted?: boolean;
}

type Installs = Partial<Record<SkillSyncHarness, Record<string, Installed>>>;

/** Each harness's own folder, which holds its global `skills/`. */
export type HarnessHomes = Record<SkillSyncHarness, string>;

const defaultHarnessHomes = (userHome: string): HarnessHomes => ({
  claude: join(userHome, ".claude"),
  copilot: join(userHome, ".copilot"),
  codex: join(userHome, ".codex"),
  // agy reads global skills from `config/skills` under its home (agy 1.5.14).
  antigravity: join(userHome, ".gemini", "config"),
});

/**
 * Where each harness reads global skills from: the folder its own env var names (CLAUDE_CONFIG_DIR, COPILOT_HOME,
 * CODEX_HOME; Antigravity's is always ~/.gemini/config), else the default under the user's home. With brandEnv("USER_HOME") set (the sandbox), those env vars
 * still point into the real home, so only the overridden home is used.
 */
export function harnessHomesFrom(env: NodeJS.ProcessEnv, userHome: string): HarnessHomes {
  const defaults = defaultHarnessHomes(userHome);
  if (env[brandEnv("USER_HOME")]) return defaults;
  return {
    claude: env.CLAUDE_CONFIG_DIR || defaults.claude,
    copilot: env.COPILOT_HOME || defaults.copilot,
    codex: env.CODEX_HOME || defaults.codex,
    // Not GEMINI_HOME: agy 1.5.19 keeps its config in ~/.gemini whatever it says (its `mcp add` ignored it).
    antigravity: defaults.antigravity,
  };
}

/** A copy saved with CRLF line endings (an editor, git's autocrlf) is still the same text. */
const hashOf = (body: string, files: Readonly<Record<string, string | null>>) =>
  promptHash(
    [
      body,
      ...Object.keys(files)
        .sort()
        .map((path) => `\0${path}\0${files[path] ?? "\0missing"}`),
    ]
      .join("")
      .replace(/\r\n/g, "\n"),
  );

export interface SkillSyncService {
  /**
   * `skills.sync`: makes each harness listed have exactly `skills` of the board's, and takes the board's away from the
   * others. A copy changed here by hand is left as it is, unless its skill is in `overwrite`.
   */
  sync(args: { skills: SyncedSkill[]; harnesses: SkillSyncHarness[]; overwrite: string[] }): Promise<SkillsSyncResult>;
  /** Before a run: installs the skills it uses, as `sync` would, and takes nothing away. Never throws. */
  install(args: { skills: SyncedSkill[]; harnesses: SkillSyncHarness[] }): Promise<void>;
  /**
   * `skill.read`: one of this machine's own skills, by name, or the copy one agent app has; null when there is none, or
   * one too long to send.
   */
  read(name: string, harness?: SkillSyncHarness): Promise<{ name: string; body: string } | null>;
}

/** The machine's skill folders, which every board's store on it writes to. */
export interface SkillFolders {
  /** What was hashed or read of the skills there, until their files change. */
  files: FileMemo;
  /** One sync or install at a time: two boards may send the same skill. */
  turns: Turns;
}

export const createSkillFolders = (): SkillFolders => ({ files: createFileMemo(), turns: createTurns() });

export function createSkillSyncService(
  core: Core,
  opts: {
    userHome: string;
    harnessHomes?: Partial<HarnessHomes>;
    /** Shared with the machine's other stores, on a runner; this one's own unless set. */
    folders?: SkillFolders;
  },
): SkillSyncService {
  const settings = core.repos.settings;
  const load = (): Installs => (settings.get(SKILL_INSTALLS_KEY) as Installs | undefined) ?? {};
  const save = (installs: Installs) => {
    if (JSON.stringify(installs) === JSON.stringify(load())) return;
    core.write(() => settings.set(SKILL_INSTALLS_KEY, installs));
  };
  const { files: memo, turns } = opts.folders ?? createSkillFolders();

  const homes = { ...defaultHarnessHomes(opts.userHome), ...opts.harnessHomes };
  const skillsDir = (harness: SkillSyncHarness) => join(homes[harness], "skills");
  const folderOf = (harness: SkillSyncHarness, name: string) => join(skillsDir(harness), name);
  /** The skill's copy here, hashed over the files named; null when it has no SKILL.md. */
  const diskHash = (harness: SkillSyncHarness, name: string, files: readonly string[]): Promise<string | null> => {
    const folder = folderOf(harness, name);
    const paths = ["SKILL.md", ...files].map((path) => join(folder, path));
    return memo.of("hash", paths, ([body, ...texts]) =>
      body == null ? null : hashOf(body, Object.fromEntries(files.map((path, i) => [path, texts[i] ?? null]))),
    );
  };

  const write = async (
    harness: SkillSyncHarness,
    skill: SyncedSkill,
    before: Installed | undefined,
  ): Promise<Installed> => {
    const folder = folderOf(harness, skill.name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "SKILL.md"), skill.body);
    for (const [path, text] of Object.entries(skill.files)) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), text);
    }
    // A file the board wrote before and this version no longer has.
    for (const path of before?.files ?? []) if (!(path in skill.files)) await removeFile(folder, path);
    return { hash: hashOf(skill.body, skill.files), files: Object.keys(skill.files), ...adoptedOf(before) };
  };

  /** An adopted copy stays adopted through every later write: the folder was the user's first. */
  const adoptedOf = (before: Installed | undefined): Pick<Installed, "adopted"> =>
    before?.adopted ? { adopted: true } : {};

  /** Deletes a file and the folders it leaves empty, up to the skill's own; anything else the user put there stays. */
  const removeFile = async (folder: string, path: string): Promise<void> => {
    await rm(join(folder, path), { force: true });
    for (let dir = dirname(join(folder, path)); dir.startsWith(folder); dir = dirname(dir)) {
      try {
        await rmdir(dir);
      } catch {
        // Not empty, or already gone.
        return;
      }
      if (dir === folder) return;
    }
  };

  /** Puts one skill in place unless its copy here was changed by hand. Says what it found. */
  const place = async (
    harness: SkillSyncHarness,
    skill: SyncedSkill,
    record: Record<string, Installed>,
    overwrite: boolean,
  ): Promise<"installed" | "differs"> => {
    const wanted = hashOf(skill.body, skill.files);
    const files = Object.keys(skill.files);
    const before = record[skill.name];
    const now = await diskHash(harness, skill.name, files);
    const sameFiles = before !== undefined && [...before.files].sort().join("\0") === [...files].sort().join("\0");
    const ours =
      now === null ||
      (before !== undefined && (sameFiles ? now : await diskHash(harness, skill.name, before.files)) === before.hash);
    // A folder that was there before the board's first copy is the user's: the board keeps it up to date, and never
    // deletes it.
    const found = before === undefined && now !== null;
    // An identical copy (one the user put there, say) is adopted, so it is kept up to date from now on. Only the files
    // the board wrote and this version dropped go.
    if (now === wanted) {
      if (ours && before) {
        for (const path of before.files)
          if (!(path in skill.files)) await removeFile(folderOf(harness, skill.name), path);
      }
      record[skill.name] = { hash: wanted, files, ...(found ? { adopted: true } : adoptedOf(before)) };
      return "installed";
    }
    if (!ours && !overwrite) return "differs";
    const written = await write(harness, skill, before);
    record[skill.name] = found ? { ...written, adopted: true } : written;
    return "installed";
  };

  /**
   * Takes the board's copy of a skill away, unless it was changed here since the board wrote it, or the folder was the
   * user's before the board adopted it (`gone`: only forgotten).
   */
  const takeAway = async (
    harness: SkillSyncHarness,
    name: string,
    installed: Installed,
  ): Promise<"removed" | "kept" | "gone"> => {
    const now = await diskHash(harness, name, installed.files);
    if (now === null || installed.adopted) return "gone";
    if (now !== installed.hash) return "kept";
    const folder = folderOf(harness, name);
    await removeFile(folder, "SKILL.md");
    for (const path of installed.files) await removeFile(folder, path);
    return "removed";
  };

  const others = async (sent: ReadonlySet<string>): Promise<ReportedSkill[]> => {
    const seen = new Set<string>();
    return (await discoverSkills({ homeDir: opts.userHome }, memo)).flatMap((s) => {
      const key = s.name.toLowerCase();
      if (sent.has(key) || seen.has(key)) return [];
      seen.add(key);
      return [{ name: s.name, description: s.description, root: s.root }];
    });
  };

  const syncNow = async ({
    skills,
    harnesses,
    overwrite,
  }: Parameters<SkillSyncService["sync"]>[0]): Promise<SkillsSyncResult> => {
    const installs = load();
    const forced = new Set(overwrite.map((n) => n.toLowerCase()));
    const results: SkillSyncHarnessResult[] = [];
    for (const harness of SkillSyncHarness.options) {
      const listed = harnesses.includes(harness);
      const record = { ...installs[harness] };
      const result: SkillSyncHarnessResult = {
        harness,
        path: skillsDir(harness),
        installed: [],
        differs: [],
        removed: [],
        kept: [],
      };
      const wanted = listed ? skills : [];
      const names = new Set(wanted.map((s) => s.name));
      // Taken away before anything is placed: on a Mac's or Windows' disk `Deploy/` and `deploy/` are one folder, so
      // a skill renamed by case alone would otherwise be placed and then deleted as the old name.
      for (const [name, installed] of Object.entries(record)) {
        if (names.has(name)) continue;
        const outcome = await takeAway(harness, name, installed);
        if (outcome !== "gone") result[outcome].push(name);
        // Either way the board gives it up: one kept is the user's now.
        delete record[name];
      }
      for (const skill of wanted) {
        try {
          const outcome = await place(harness, skill, record, forced.has(skill.name.toLowerCase()));
          result[outcome].push(skill.name);
        } catch (error) {
          console.warn(`[skills] couldn't install ${skill.name} for ${harness}: ${(error as Error).message}`);
          result.differs.push(skill.name);
        }
      }
      installs[harness] = record;
      if (listed || result.removed.length > 0 || result.kept.length > 0) results.push(result);
    }
    save(installs);
    return {
      harnesses: results,
      others: await others(new Set(skills.map((s) => s.name.toLowerCase()))),
    };
  };

  const installNow = async ({ skills, harnesses }: Parameters<SkillSyncService["install"]>[0]): Promise<void> => {
    const installs = load();
    for (const harness of harnesses) {
      const record = { ...installs[harness] };
      for (const skill of skills) {
        try {
          if ((await place(harness, skill, record, false)) === "differs") {
            console.warn(`[skills] ${skill.name} for ${harness} was changed on this machine, so it is used as it is`);
          }
        } catch (error) {
          console.warn(`[skills] couldn't install ${skill.name} for ${harness}: ${(error as Error).message}`);
        }
      }
      installs[harness] = record;
    }
    save(installs);
  };

  return {
    sync: (args) => turns(() => syncNow(args)),
    install: (args) => turns(() => track("skills install", () => installNow(args))),

    async read(name, harness) {
      const body = harness
        ? await readFile(join(folderOf(harness, name), "SKILL.md"), "utf8").catch(() => null)
        : await readInstalledSkill(opts.userHome, name, memo);
      if (body === null || body.length > SKILL_BODY_MAX || !body.trim()) return null;
      return { name, body };
    },
  };
}
