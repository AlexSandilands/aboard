/**
 * Fails when a text that has to be kept in two places differs between them. Part of `pnpm check`. The board's own skills
 * have a generator with a check of its own (scripts/embed-board-skill.ts).
 */
import { readFileSync } from "node:fs";
import { BRAND } from "../packages/contracts/src/brand.ts";
import { INSIDERS_PKGNAME } from "../packages/contracts/src/insiders.ts";
import { builtinSkills } from "../packages/contracts/src/boardSkills.ts";
import { AUTOMATION_SDK_SCOPE, AUTOMATION_SDK_SNIPPETS } from "../packages/contracts/src/sail/automationSdk.ts";
import { LOGO_SVG } from "../packages/contracts/src/standalonePage.ts";
import pkg from "../package.json" with { type: "json" };

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const problems: string[] = [];

// Cortex gives agents these skills from packages/contracts. The repository ships them as files too.
for (const kind of ["plan", "review"]) {
  const path = `skills/${BRAND.id}-${kind}/SKILL.md`;
  const builtin = builtinSkills().find(({ name }) => name === `${BRAND.id}-${kind}`);
  if (read(path) !== builtin?.file()) problems.push(`${path} differs from the built-in skill in packages/contracts`);
}

// The skill for writing automations teaches what the board's script editor shows: the values a script is given, and the
// snippets to copy.
const automations = `skills/${BRAND.id}-automations/SKILL.md`;
const taught = read(automations);
for (const { prompt, env, stdin } of AUTOMATION_SDK_SCOPE) {
  for (const name of [prompt, env, stdin])
    if (name && !taught.includes(name)) problems.push(`${automations} lacks \`${name}\`, which a script is given`);
}
for (const [language, snippets] of Object.entries(AUTOMATION_SDK_SNIPPETS)) {
  for (const { title, code } of snippets)
    if (!taught.includes(code)) problems.push(`${automations} lacks the editor's ${language} snippet "${title}"`);
}

const favicon = "apps/web/public/favicons/a-card.svg";
if (read(favicon).trim() !== LOGO_SVG) problems.push(`${favicon} differs from LOGO_SVG in packages/contracts`);

// Arch users download the installer by itself, so it can't read package.json as the rest of the code does.
const script = read("packaging/install-arch.sh");
const github = pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
const raw = github.replace("github.com", "raw.githubusercontent.com");
for (const line of [
  `\nrepo=${pkg.name}\n`,
  `\ngithub=${github}\n`,
  `\nkey_url=${raw}/main/packaging/pacman-signing-key.asc\n`,
  "--insiders) package=$repo-insiders ;;",
  `curl -fsSLO ${github}/releases/download/pacman/install-arch.sh`,
]) {
  if (!script.includes(line))
    problems.push(`packaging/install-arch.sh lacks \`${line.trim()}\`, which package.json asks for`);
}
if (INSIDERS_PKGNAME !== `${pkg.name}-insiders`) {
  problems.push(`packages/contracts/src/insiders.ts names ${INSIDERS_PKGNAME}, and the installer ${pkg.name}-insiders`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exitCode = 1;
}
