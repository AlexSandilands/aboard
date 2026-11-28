import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// What a project's checklist was made from (docs/features/remote-machines.md#a-projects-checklist): which lockfiles
// it has, its version files and CI workflows, and the toolchain fields of package.json. When it changes, the
// checklist may be out of date; the board says so and never makes it again by itself. Read the same way in the
// board's checkout and in each machine's.

/** Lockfiles by name only: their contents change with every dependency bump, the tool they need doesn't. */
const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "deno.lock",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "requirements.txt",
  "Gemfile.lock",
  "composer.lock",
  "mix.lock",
  "pubspec.lock",
  "flake.lock",
];

/** Files that name a tool's version, by their contents. */
const VERSION_FILES = [
  ".nvmrc",
  ".node-version",
  ".tool-versions",
  ".python-version",
  ".ruby-version",
  ".java-version",
  ".sdkmanrc",
  "rust-toolchain",
  "rust-toolchain.toml",
  "mise.toml",
  ".mise.toml",
  ".gitlab-ci.yml",
];

/** The most CI workflow files read, and the largest: a fingerprint is cheap or it isn't taken. */
const MAX_WORKFLOWS = 50;
const MAX_FILE_BYTES = 256_000;

const readSmall = (path: string): string | null => {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The toolchain fields of package.json: the package manager and engines it names. */
function packageToolchain(folder: string): string | null {
  const text = readSmall(join(folder, "package.json"));
  if (text === null) return null;
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify({
      packageManager: json.packageManager ?? null,
      engines: json.engines ?? null,
      volta: json.volta ?? null,
    });
  } catch {
    return "unreadable";
  }
}

/**
 * go.mod's `go` and `toolchain` lines: the Go version it needs. Not the whole file, whose `require` lines change with
 * every dependency bump.
 */
function goToolchain(folder: string): string | null {
  const text = readSmall(join(folder, "go.mod"));
  if (text === null) return null;
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:go|toolchain)\s/.test(line))
    .join("\n");
}

/** The lines a fingerprint is made of, sorted; exported for tests. */
export function stackLines(folder: string): string[] {
  const lines: string[] = [];
  for (const name of LOCKFILES) if (existsSync(join(folder, name))) lines.push(`lock ${name}`);
  for (const name of VERSION_FILES) {
    const text = readSmall(join(folder, name));
    if (text !== null) lines.push(`version ${name} ${hash(text)}`);
  }
  const toolchain = packageToolchain(folder);
  if (toolchain !== null) lines.push(`package ${hash(toolchain)}`);
  const go = goToolchain(folder);
  if (go !== null) lines.push(`go ${hash(go)}`);
  const workflows = join(folder, ".github", "workflows");
  let names: string[] = [];
  try {
    names = readdirSync(workflows).filter((n) => /\.ya?ml$/i.test(n));
  } catch {
    // No workflows.
  }
  for (const name of names.sort().slice(0, MAX_WORKFLOWS)) {
    const text = readSmall(join(workflows, name));
    if (text !== null) lines.push(`ci ${name} ${hash(text)}`);
  }
  return lines.sort();
}

/** A short hash of the stack in a checkout; null when the folder isn't there. */
export function stackFingerprint(folder: string): string | null {
  try {
    if (!statSync(folder).isDirectory()) return null;
  } catch {
    return null;
  }
  return hash(stackLines(folder).join("\n")).slice(0, 16);
}
