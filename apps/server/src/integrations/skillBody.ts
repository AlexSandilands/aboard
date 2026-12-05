import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

// A skill file's text, for a prompt that carries the skill rather than pointing the agent at it.

/** Longest skill the agent is given, so a stray file can't fill its prompt. */
export const SKILL_MAX_CHARS = 20_000;
/** Largest file read at all; a skill is a short text file. */
const SKILL_MAX_BYTES = 200_000;

/**
 * A skill's instructions, without its front matter. It goes into the prompt, so an agent needn't read a file outside its folder (one with no tools can't). Only a
 * `SKILL.md` is read (the setting names a path, and the file's text goes to a model and into a stored digest).
 */
export function readSkillBody(path: string): string {
  if (basename(path).toLowerCase() !== "skill.md") throw new Error(`${path} isn't a SKILL.md`);
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > SKILL_MAX_BYTES) throw new Error(`${path} isn't a readable skill file`);
  const text = readFileSync(path, "utf8");
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
  if (!body) throw new Error(`The skill at ${path} is empty`);
  return body.length > SKILL_MAX_CHARS ? `${body.slice(0, SKILL_MAX_CHARS)}\n[cut]` : body;
}
